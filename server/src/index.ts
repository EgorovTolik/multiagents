import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import express from "express";
import { WebSocketServer } from "ws";
import { AgentRegistry } from "./registry";
import { SkillRegistry } from "./skill-registry";
import { ContextStore } from "./context-store";
import { AgentRunner } from "./runner";
import { toErrorObject } from "./error-types";
import { readJson } from "./utils";
import { resolveBindHost } from "./bind-host";
import {
  resolveAuthMode,
  resolveAllowedOrigins,
  createAuthMiddleware,
  createBootstrapHandler,
  evaluateWsUpgrade,
  BOOTSTRAP_PATH,
} from "./auth";
import { detectAttachmentMediaType, base64ByteLength } from "./attachments";
import { createAgentsRouter } from "./api/agents";
import { createContextsRouter } from "./api/contexts";
import { createPlansRouter } from "./api/plans";
import { createTrainingRouter } from "./api/training";
import { createFilesRouter } from "./api/files";
import { createSkillsRouter } from "./api/skills";
import { createToolsRouter } from "./api/tools";
import { createSessionsRouter } from "./api/sessions";
import { createConfigRouter } from "./api/config";
import { createProvidersRouter } from "./api/providers";
import { createMistakesRouter } from "./api/mistakes";
import { ArchiveQueue } from "./archive-queue";
import { parseClientMessage, computeMaxWsPayloadBytes, computeWsLimits } from "./ws-validation";
import type { ServerToClientMessage } from "./ws-types";
import { createLogger, type Logger } from "./logger";

const logger = createLogger("server");

/** WP-R3d (#27-liveness): максимум ожидания disposeContext в delete_context. */
export const DISPOSE_WAIT_TIMEOUT_MS = 5000;

/**
 * WP-R3d (#27-liveness): ждём закрытие сессий контекста не дольше таймаута.
 * Зависший dispose не должен блокировать удаление контекста навсегда — по
 * истечении таймаута логируем и продолжаем (остаточный рант прикрыт стражем
 * ContextStore.appendMessage — см. комментарий у delete_context).
 */
async function withDisposeTimeout(closing: Promise<void>, ctxId: string, log: Logger): Promise<void> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closing,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, DISPOSE_WAIT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (timedOut) {
    log.warn(
      `delete_context ${ctxId}: disposeContext не завершился за ${DISPOSE_WAIT_TIMEOUT_MS}мс — продолжая удаление (страж: ContextStore.appendMessage)`,
    );
    // Отложенный reject закрытия сессий не оставляем без внимания (иначе unhandled rejection).
    void closing.catch((e) => log.warn(`delete_context ${ctxId}: disposeContext reject после таймаута:`, e));
  }
}

interface ServerConfig {
  port?: number;
  host?: string;
  model?: string;
  providers?: Record<string, { url?: string; apiKey?: string }>;
  apiKeys?: Record<string, string>;
  maxUploadSizeMb?: number;
  /** WP-B/C1: shared-token для WS (query-параметр token) и REST (заголовок X-Token); см. src/auth.ts. */
  authToken?: string;
  /** WP-R1b: allowlist origin'ов (защита от DNS-rebinding); секция auth.allowedOrigins либо корневая. */
  allowedOrigins?: unknown;
  /** WP-R1b: секция auth-конфига (allowedOrigins); authToken остаётся корневым. */
  auth?: { allowedOrigins?: unknown };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "..");

const config: ServerConfig = readJson(path.join(root, "config.json"), {});

const PORT = config.port ?? 3000;
// Хост привязки из config.json; по умолчанию только localhost (не доступен из LAN).
const HOST = resolveBindHost(config);

// === Auth WS/REST (WP-B/C1) — режимы и trust-модель: src/auth.ts (шапка модуля). ===
// Режимы: (1) нет токена + loopback-bind → auth выключен (Origin-check); (2) токен задан →
// обязателен везде; (3) bind≠loopback без токена → fail-fast ниже. Смена host/authToken
// в PUT /api/config применится после перезапуска сервера.
const authResolution = resolveAuthMode(config, HOST);
if (authResolution.fatalError) {
  logger.error(`FATAL: ${authResolution.fatalError}`);
  process.exit(1);
}
// WP-R1b (DNS-rebinding) + Wave S2 fail-closed: allowlist origin'ов. Источник — ПЕРВЫЙ
// ЗАДАННЫЙ: config.json (auth.allowedOrigins → корневой allowedOrigins) → env
// MULTIAGENTS_ALLOWED_ORIGINS (env consulted при пустом/битом конфиг-массиве).
// Ничего не задано = прежняя loopback-эвристика; задан-but-битый = строгий
// loopback-only режим (strictLoopback, D-S2) вместо тихого отката на эвристику.
const originsResolution = resolveAllowedOrigins(config, process.env.MULTIAGENTS_ALLOWED_ORIGINS);
const allowedOrigins = originsResolution.origins;
const authMode = { ...authResolution.mode, allowedOrigins, strictLoopback: originsResolution.strictLoopback };
if (allowedOrigins.length > 0) {
  logger.info(
    `Auth allowlist: строгая проверка Origin/Host (${allowedOrigins.join(", ")}) — DNS-rebinding закрыт`,
  );
} else if (originsResolution.strictLoopback) {
  // Loud warn уже сделан внутри resolveAllowedOrigins; здесь — контекст режима.
  logger.info("Auth allowlist: fail-closed loopback-only режим (источник задан, но 0 распарсено)");
}
if (authMode.required) {
  logger.info("Auth WS/REST: включён (authToken из config.json; веб-клиент получает токен через /api/auth/bootstrap)");
}
const AGENTS_DIR = path.join(root, "agents");
const SKILLS_DIR = path.join(root, "skills");
const CONTEXTS_DIR = path.join(root, "contexts");
/** Общее хранилище артефактов — «долговременная память», доступная всем агентам и контекстам. */
const SHARED_DIR = path.join(root, "shared");
const SYSTEM_DIR = path.join(root, "system");
const ARCHIVES_DIR = path.join(root, "archives");
fs.mkdirSync(ARCHIVES_DIR, { recursive: true });

// Записываем API-ключи из config.json в agents/auth.json (pi SDK ищет их там)
// Поддерживает обе структуры: legacy apiKeys и новую providers
function syncAuthKeys(): void {
  const authPath = path.join(AGENTS_DIR, "auth.json");
  const existing: Record<string, unknown> = readJson(authPath, {});

  // Новая структура: providers: { id: { url, apiKey } }
  const providers: Record<string, { url?: string; apiKey?: string }> = config.providers ?? {};
  for (const [provider, cfg] of Object.entries(providers)) {
    if (cfg.apiKey) {
      existing[provider] = { type: "api_key", key: cfg.apiKey };
    }
  }
  // Legacy: apiKeys: { id: "key" }
  const apiKeys: Record<string, string> = config.apiKeys ?? {};
  for (const [provider, key] of Object.entries(apiKeys)) {
    existing[provider] = { type: "api_key", key };
  }

  fs.mkdirSync(AGENTS_DIR, { recursive: true });
  fs.writeFileSync(authPath, JSON.stringify(existing, null, 2), { mode: 0o600 });
}
syncAuthKeys();

const registry = new AgentRegistry(AGENTS_DIR);
const skillRegistry = new SkillRegistry(SKILLS_DIR);
const store = new ContextStore(CONTEXTS_DIR, "orchestrator");

// Pi-сессии живут только в памяти — при старте сервера их нет ни у одного агента,
// а тела навыков в messages.jsonl не сохраняются. Сбрасываем флаги «навык передан»:
// при следующем обращении каждый агент получит навыки своего контекста заново.
for (const c of store.list()) {
  if (c.deliveredSkills && Object.keys(c.deliveredSkills).length > 0) {
    store.resetDeliveredSkills(c);
    store.save(c);
  }
}

// WP-15: broadcast типизирован как ServerToClientMessage — все потребители
// (runner/emit, archive-queue, api-роутеры) получают тот же контракт.
const broadcast = (msg: ServerToClientMessage) => {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
};

// === Очередь подготовки архивов контекстов (FIFO, по одному за раз) ===
// Реализация — в archive-queue.ts (вынесена для тестируемости, WP-3).
const archiveQueue = new ArchiveQueue(broadcast, {
  contextsDir: CONTEXTS_DIR,
  archivesDir: ARCHIVES_DIR,
});

// Очистка архивов старше 24 часов — при старте и раз в час
function cleanupArchives() {
  const now = Date.now();
  for (const f of fs.readdirSync(ARCHIVES_DIR)) {
    const full = path.join(ARCHIVES_DIR, f);
    try {
      if (now - fs.statSync(full).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(full);
    } catch (e) {
      logger.debug(`cleanupArchives: не удалось обработать ${f}`, e);
    }
  }
}
cleanupArchives();
setInterval(cleanupArchives, 3600 * 1000).unref();

const runner = new AgentRunner(
  registry,
  store,
  skillRegistry,
  AGENTS_DIR,
  SYSTEM_DIR,
  SHARED_DIR,
  config.model || undefined,
  broadcast,
  (config.providers ?? {}) as Record<string, { url?: string; apiKey?: string }>,
);

const app = express();

// Correlation ID middleware — добавляет reqId к каждому запросу для трассировки логов
app.use((req, res, next) => {
  const reqId = randomUUID();
  (req as express.Request & { id?: string }).id = reqId;
  logger.debug(`[${reqId}] ${req.method} ${req.url}`);
  
  const startTime = Date.now();
  res.on("finish", () => {
    logger.debug(`[${reqId}] ${res.statusCode} in ${Date.now() - startTime}ms`);
  });
  
  next();
});

// WP-B/C1: Origin-check + X-Token для всех /api/* (bootstrap — своё исключение,
// loopback-only). Монтируется ДО роутеров. R5: body-parser СНАРУЖИ auth — крупные
// чужие body отклоняются auth'ом до парсинга (auth тело не читает: заголовки/query).
app.use(createAuthMiddleware(authMode));
app.use(express.json({ limit: "50mb" })); // JSON body parser (включая большие файлы)
app.get(BOOTSTRAP_PATH, createBootstrapHandler(authMode));

const CONFIG_PATH = path.join(root, "config.json");
/** Кеш моделей провайдеров: { providerId: { models: string[], fetchedAt: number } } */
const modelsCache: Record<string, { models: string[]; fetchedAt: number }> = {};

// Подключение API роутеров
app.use(createAgentsRouter(registry, AGENTS_DIR, broadcast));
app.use(createContextsRouter(store));
app.use(createPlansRouter(runner, broadcast));
app.use(createTrainingRouter(store, runner, registry, broadcast));
app.use(createFilesRouter(store, root, CONTEXTS_DIR, ARCHIVES_DIR));
app.use(createSkillsRouter(skillRegistry, broadcast));
app.use(createToolsRouter(runner));
app.use(createSessionsRouter(runner, CONFIG_PATH, broadcast));
app.use(createConfigRouter(runner, CONFIG_PATH, modelsCache, syncAuthKeys));
app.use(createProvidersRouter(CONFIG_PATH, modelsCache));
app.use(createMistakesRouter(store));

const server = http.createServer(app);
// Лимит размера одного WS-фрейма: payload содержит текст + base64-вложения (files).
// Связан с конфигом maxUploadSizeMb (config.json, default 50 MB) с запасом на base64/JSON.
const MAX_WS_PAYLOAD_BYTES = computeMaxWsPayloadBytes(config.maxUploadSizeMb);
// WP-B/kling#13: лимиты содержимого сообщения (текст/число и размер вложений).
// Считаются один раз при старте; смена maxUploadSizeMb применится после перезапуска.
const wsLimits = computeWsLimits(config.maxUploadSizeMb);
// WS живёт строго на пути /ws (WP-11): клиент ходит относительным путём через Vite-proxy
// (`/api` и `/ws` проксируются на :3000). Режим noServer + явный upgrade-фильтр pathname,
// чтобы HTTP-upgrade по другим путям (например /api) не захватывался ws-сервером.
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

server.on("upgrade", (req, socket, head) => {
  let pathname = "/";
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    /* битый url — ниже отклоним */
  }
  if (pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  // WP-B/C1: Origin-allowlist + токен в query-параметре token — решение в чистой
  // функции evaluateWsUpgrade (src/auth.ts), покрыта юнит-тестами.
  const decision = evaluateWsUpgrade(
    { origin: req.headers.origin, host: req.headers.host, url: req.url ?? "/" },
    authMode,
  );
  if (!decision.ok) {
    logger.warn(`[ws] upgrade отклонён (${decision.status}): ${decision.reason}`);
    socket.write(`HTTP/1.1 ${decision.status} ${decision.reason}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});










// === Обучающие сессии: REST API ===


wss.on("connection", (ws) => {
  const send = (msg: ServerToClientMessage) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  send({ type: "agents", agents: registry.list() });
  send({ type: "skills", skills: skillRegistry.list() });
  // Фильтруем обучающие сессии и сессии работы над ошибками из основного списка (WP-6/L3: один фильтр на оба места)
  const listRegularContexts = () => store.list().filter((c) => !c.trainingAgentId && !c.flowMistakesOfCtxId);
  send({ type: "contexts", contexts: listRegularContexts() });
  send({ type: "run_state", actives: runner.getActives() });

  ws.on("message", async (raw) => {
    // Schema-валидация входящих сообщений (WP-3): мусорный payload → error-ответ,
    // соединение остаётся живым. Невалидный JSON тоже не роняет handler.
    const parsed = parseClientMessage(raw, wsLimits);
    if (!parsed.ok) {
      logger.warn(`[ws] Отклонено сообщение от клиента: ${parsed.error}`);
      send({ type: "error", message: parsed.error });
      return;
    }
    const msg = parsed.msg;
    try {
      switch (msg.type) {
        case "list_contexts": {
          send({ type: "contexts", contexts: listRegularContexts() });
          break;
        }
        case "create_context": {
          const c = store.create(msg.name ?? "Новая задача");
          send({ type: "context_created", context: c });
          break;
        }
        case "delete_context": {
          const ctx = store.get(msg.ctxId);
          if (!ctx) break;
          runner.abort(msg.ctxId);
          // WP-C/M4 (delete-race): дожидаемся закрытия сессий контекста (abort+dispose)
          // ПЕРЕД rmSync каталога — иначе in-flight стрим мог бы пересоздать
          // contexts/<id>/messages.jsonl. Дополнительный страж: appendMessage
          // ContextStore пропускает сообщения удалённых контекстов.
          //
          // WP-R3d (#27-liveness): зависший dispose (напр., сессия не отвечает на close)
          // не должен блокировать удаление навсегда — ждём не дольше
          // DISPOSE_WAIT_TIMEOUT_MS, затем логируем и продолжаем удаление.
          // Принятый остаточный риск (поздний appendMessage от закрытой сессии)
          // уже прикрыт стражем ContextStore: сообщения удалённого контекста
          // пропускаются; хуже пустая запись в лог, чем залипший delete_context.
          await withDisposeTimeout(runner.disposeContext(msg.ctxId), msg.ctxId, logger);
          store.delete(msg.ctxId);
          broadcast({ type: "context_deleted", ctxId: msg.ctxId });
          break;
        }
        case "load_context": {
          const messages = store
            .readMessages(msg.ctxId)
            .map((m) => (m.role === "assistant" ? { ...m, text: store.maskPaths(msg.ctxId, m.text) } : m));
          // Если агент занят стримингом — включаем частичное сообщение
          const stream = runner.getPendingStream(msg.ctxId);
          if (stream) {
            messages.push({
              role: "assistant",
              agentId: stream.agentId,
              text: store.maskPaths(msg.ctxId, stream.text),
              thinking: stream.thinking,
              ts: Date.now(),
              streaming: true,
            });
          }
          send({
            type: "context_loaded",
            context: store.get(msg.ctxId),
            messages,
          });
          break;
        }
        case "rename_context": {
          const ctx = store.get(msg.ctxId);
          if (ctx) {
            ctx.name = (msg.name ?? "").trim() || ctx.name;
            store.save(ctx);
            broadcast({ type: "context_renamed", ctxId: ctx.id, name: ctx.name });
          }
          break;
        }
        case "truncate_history": {
          // fromIndex проверен парсером (целое >= 0), если присутствует
          const idx = Number(msg.fromIndex ?? 0);
          store.truncateHistory(msg.ctxId, idx);
          runner.invalidateContext(msg.ctxId); // сбрасываем кэш сессий — история перечитается из файла
          broadcast({ type: "history_truncated", ctxId: msg.ctxId });
          break;
        }
        case "message": {
          send({ type: "message_received", ctxId: msg.ctxId });
          // Автоименование: если контекст "Новый чат" — генерируем имя в фоне
          const ctx = store.get(msg.ctxId);
          if (ctx && ctx.name === "Новый чат") {
            const name = runner.generateName(msg.ctxId, msg.text);
            if (name) {
              ctx.name = name;
              store.save(ctx);
              broadcast({ type: "context_renamed", ctxId: ctx.id, name });
            }
          }
          // Если это завершённая обучающая сессия — автоматически переоткрываем её
          const trainingCtx = store.getTraining(msg.ctxId);
          if (trainingCtx && trainingCtx.completed) {
            trainingCtx.completed = false;
            store.save(trainingCtx, "training");
            broadcast({ type: "training_session_reopened", sessionId: msg.ctxId });
          }
          // WP-B/H1: реальный mime вложения (magic-bytes + расширение) вместо
          // хардкод-"" — иначе isImage() всегда false и картинки не доходили до модели.
          // WP-B/L6: size считается по реальным байтам после base64-decode,
          // а не по длине строки base64 (+33%).
          await runner.handleMessage(
            msg.ctxId,
            msg.text,
            msg.files?.map((f) => ({
              name: f.filename,
              data: f.content,
              mediaType: detectAttachmentMediaType(f.filename, f.content),
              size: base64ByteLength(f.content),
            }))
          );
          break;
        }
        case "prepare_archive": {
          const added = archiveQueue.enqueue(msg.ctxId);
          if (!added) {
            // Дубль: задание уже в очереди/в работе. Явный error-ответ вместо
            // повторного «queued» (UI показывает сообщение и не трогает статус архива).
            logger.warn(`[ws] prepare_archive: дубль для контекста ${msg.ctxId}`);
            send({ type: "error", message: "Архив уже готовится…", ctxId: msg.ctxId });
          }
          break;
        }
        case "abort":
          runner.abort(msg.ctxId ?? "");
          break;
        case "cancel_handoff":
          runner.cancelHandoff(msg.ctxId);
          break;
        case "apply_skills": {
          const ids = msg.skills ?? [];
          const meta = store.applySkills(msg.ctxId ?? "", ids);
          send({ type: "skills_applied", ctxId: meta.id, skills: meta.skills ?? [] });
          break;
        }
      }
    } catch (e) {
      const err = toErrorObject(e);
      send({ type: "error", message: err.message, error: err });
    }
  });
});

runner.init().then(() => {
  // Хост настраивается через config.json (`host`), по умолчанию 127.0.0.1.
  // Для доступа из LAN явно укажите "host": "0.0.0.0".
  server.listen(PORT, HOST, () => {
    logger.info(`multiagents: http://${HOST}:${PORT}`);
    logger.info(`Агентов в реестре: ${registry.list().map((a) => a.id).join(", ")}`);
  });
});
