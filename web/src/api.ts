import { useCallback, useEffect, useRef, useState } from "react";

/** Ссылка на файл задания или результата. */
export interface FileRef {
  path: string;
  type: "task" | "result";
  title: string;
  timestamp: number;
}

export interface Handoff {
  from: string;
  to: string;
  reason: string;
  context?: string;     // опциональный дополнительный контекст (legacy)
  fileRef?: FileRef;    // ссылка на файл задания/результата
  id?: number;          // уникальный идентификатор handoff (ctx.taskCounter)
  ts: number;
}

export interface Message {
  role: "user" | "assistant" | "system";
  agentId?: string;
  msgId?: number;
  text: string;
  /** Рассуждения модели (thinking) — раскрывающийся блок в UI. */
  thinking?: string;
  ts: number;
  id?: string;
  /** Флаг стриминга: true если сообщение ещё приходит (оканчивается на …). */
  streaming?: boolean;
  /** Сообщение завершено (получено assistant_end). */
  completed?: boolean;
}

export interface ContextMeta {
  id: string;
  name: string;
  createdAt: number;
  activeAgentId: string;
  handoffs: Handoff[];
  lastMessageAt?: number;
  /** Навыки, применённые к этому чату. */
  skills?: string[];
  /** Количество восстановлений цепочки в этом контексте. */
  recoveryCount?: number;
  /** ID активного плана для этого контекста. */
  activePlanId?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  description: string;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  /** Агент может применить навык к себе сам (инструмент use_skill). */
  autoApply?: boolean;
}

export type ServerMsg =
  | { type: "agents"; agents: AgentInfo[] }
  | { type: "skills"; skills: SkillInfo[] }
  | { type: "skills_applied"; ctxId: string; skills: string[] }
  | { type: "contexts"; contexts: ContextMeta[] }
  | { type: "context_created"; context: ContextMeta }
  | { type: "context_loaded"; context: ContextMeta | undefined; messages: Message[] }
  | { type: "message"; ctxId: string; message: Message }
  | { type: "delta"; ctxId: string; agentId: string; msgId: number; text: string }
  | { type: "thinking_delta"; ctxId: string; agentId: string; msgId: number; text: string }
  | { type: "message_start"; ctxId: string; agentId: string; msgId: number }
  | {
      type: "assistant_end";
      ctxId: string;
      agentId: string;
      msgId: number;
      text: string;
      thinking?: string;
    }
  | { type: "run_start"; ctxId: string; agentId: string }
  | { type: "run_end"; ctxId: string; agentId: string }
  | { type: "handoff"; ctxId: string; handoff: Handoff }
  | { type: "handoff_pending"; ctxId: string; handoff: Handoff }
  | { type: "handoff_cancelled"; ctxId: string }
  | { type: "ask_user"; ctxId: string; agentId: string; question: string }
  | { type: "run_state"; actives: { ctxId: string; agentId: string }[] }
  | { type: "chain_waiting"; ctxId: string; agentId: string }
  | { type: "queued"; ctxId: string; count: number }
  | { type: "context_deleted"; ctxId: string }
  | { type: "message_received"; ctxId: string }
  | { type: "context_renamed"; ctxId: string; name: string }
  | { type: "history_truncated"; ctxId: string }
  | {
      type: "archive_status";
      ctxId: string;
      state: "queued" | "preparing" | "ready" | "error";
      url?: string;
      error?: string;
    }
  | { type: "training_session_reopened" }
  // Recovery events (real-time chain recovery notifications)
  | {
      type: "recovery_started";
      ctxId: string;
      brokenAgent: string;
      attempt: number;
      maxAttempts: number;
    }
  | {
      type: "recovery_decision";
      ctxId: string;
      decision: string;
      targetAgent?: string;
      reason?: string;
    }
  | { type: "recovery_completed"; ctxId: string; success: boolean; count: number; reason?: string }
  | { type: "agent_notification"; ctxId: string; message: string; sticky?: boolean }
  // Plan management events
  | { type: "plan_created"; ctxId: string; planId: string }
  | { type: "plan_updated"; ctxId: string; planId: string }
  // #21: синхронизация с server/src/ws-types.ts (WsMsgPlanDeleted): сервер шлёт
  // планId удалённого плана — клиент может уточнить, какой именно план удалён.
  | { type: "plan_deleted"; ctxId: string; planId?: string }
  | { type: "error"; message: string };

// === Plan Management Types ===

export interface PlanStep {
  id: string;
  task: string;
  file?: string;
  taskFiles?: Array<{ file: string; timestamp: number }>;
  resultsFiles?: Array<{ file: string; timestamp: number }>;
  planFile?: string;
  status: "pending" | "in_progress" | "done" | "blocked";
  steps?: PlanStep[];
  plan?: Plan; // Embedded subplan (loaded from planFile)
}

export interface Plan {
  id: string;
  title: string;
  description?: string;
  createdBy: string;
  createdAt: number;
  status: "planning" | "approved" | "executing" | "completed" | "archived";
  steps: PlanStep[];
}

export interface PlanProgress {
  done: number;
  total: number;
  percent: number;
  /** QA-fixes#4: фактический статус плана (PlanEditorModal показывал честно — бейдж хардкодил «executing»). */
  status: Plan["status"];
}

export type ConnStatus = "connected" | "connecting" | "disconnected";

/**
 * Относительный WS-URL через текущий host (WP-11): в dev — Vite-proxy `/ws` → :3000,
 * на прод-сервере — тот же :3000. Сервер принимает upgrade только на pathname `/ws`.
 * WP-B/C1: если сервер требует токен (authToken в его config.json), подставляем `?token=***
 * (вызывается после initAuthToken(), иначе токен ещё неизвестен).
 *
 * ⚠️ Exposure `?token=*** в WS-url (отчётность rerun #35 / N9, отложена из R1b сюда):
 * shared-token оказывается в URL соединения — а это access-логи сервера/реверс-прокси,
 * история браузера, потенциально Referer при переходах со страницы с ws-ресурсами.
 * Смягчения: страница на hash-роутинге, ?token= из адресной строки вычищается
 * adoptUrlToken() (replaceState) сразу при старте; для non-loopback bind рекомендуется
 * auth.allowedOrigins + TLS и ротация токена. Подробнее — README, раздел «Безопасность».
 */
export function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const token = currentAuthToken();
  const qs = token ? `?token=${encodeURIComponent(token)}` : "";
  return `${proto}://${location.host}/ws${qs}`;
}

// ─── Auth token (WP-B/C1) ──────────────────────────────────────────────
//
// Сервер (src/auth.ts) отдаёт shared-token через GET /api/auth/bootstrap — только
// loopback-клиенту, поэтому чужая webpage прочесть его не может. Режим «auth выключен»
// (дефолт: локальная разработка) → bootstrap вернёт { token: null }, клиент идёт как раньше.

let cachedToken: string | null = null; // null = ещё не получали или токена нет
let authInit: Promise<void> | null = null;
/** WP-R2c/D3: токен уже подхвачен из ?token= URL страницы. */
let urlTokenAdopted = false;
/**
 * WP-R7/D-S3: adopted-токен из ?token= живёт ОТДЕЛЬНО от cachedToken.
 * Инвалидация кэша (ротация auth / параллельный 401) НЕ затирает его — иначе
 * non-loopback LAN-клиент (bootstrap для него отдаёт token=null) терял бы
 * единственный рабочий токен НАВСЕГДА до ручного reload с новым ?token=.
 */
let adoptedUrlToken: string | null = null;

/** Idempotent+cached получение токена с сервера (bootstrap). Ошибки сети не фатальны. */
export function initAuthToken(): Promise<string | null> {
  if (!authInit) {
    authInit = (async () => {
      try {
        const r = await fetch("/api/auth/bootstrap", { cache: "no-store" });
        if (!r.ok) return; // auth-режим unknown → идём без токена
        const d = (await r.json()) as { token?: unknown };
        cachedToken = typeof d.token === "string" && d.token.length > 0 ? d.token : null;
      } catch {
        /* сервер недоступен / прокси отдал ошибку — идём без токена */
      }
    })();
  }
  return authInit.then(() => cachedToken);
}

/**
 * Текущий токен синхронно (после резолва initAuthToken).
 * WP-R7/D-S3, семантика «cached fresh > adopted fallback»: если bootstrap вернул
 * токен (свежая ротация/включение auth) — приоритет у него; иначе (LAN-клиент при
 * non-loopback bind получает от bootstrap token=null) — фолбэк на adopted URL-токен.
 */
export function currentAuthToken(): string | null {
  return cachedToken || adoptedUrlToken || null;
}

/**
 * WP-R2c: инвалидация кэша токена — он протух, если сервер включил/ротировал auth
 * после загрузки вкладки. Следующий initAuthToken() выполнит bootstrap заново,
 * wsUrl()/fetchWithToken() синхронно подхватят новый токен.
 * WP-R7/D-S3: adoptedUrlToken НЕ сбрасывается — он переживает ротации и остаётся
 * фолбэком для LAN-клиента (см. currentAuthToken()).
 */
export function invalidateAuthToken(): void {
  cachedToken = null;
  authInit = null;
}

/**
 * WP-R2c/D3 (LAN-сценарий): adoption `?token=*** из URL страницы при старте.
 * Non-loopback клиент не получает токен от bootstrap (Host ∉ allowlist) — единственный
 * способ авторизоваться. После adoption токен вычистить из адресной строки через
 * history.replaceState (hash и прочие query-параметры сохраняются); НЕ логируется.
 * WP-R7/D-S3: токен кладётся в adoptedUrlToken (НЕ в cachedToken) — bootstrap больше
 * не нужно помечать resolved: если сервер вернёт свой токен, тот получит приоритет
 * («cached fresh > adopted»); если вернёт null (LAN) — currentAuthToken() откатится
 * на adopted-токен. Инвалидации кэш adopted не трогает.
 */
export function adoptUrlToken(): void {
  if (urlTokenAdopted) return;
  urlTokenAdopted = true;
  let u: URL;
  try {
    u = new URL(window.location.href);
  } catch {
    return;
  }
  const t = u.searchParams.get("token");
  if (!t) return;
  u.searchParams.delete("token");
  window.history.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
  adoptedUrlToken = t;
}

/** Синхронные auth-заголовки для прямых fetch() в компонентах (для WP-G). */
export function authHeader(): Record<string, string> {
  const t = currentAuthToken();
  return t ? { "X-Token": t } : {};
}

/** fetch с подстановкой актуального X-Token (синхронно из кэша). */
async function fetchWithToken(url: string, init?: RequestInit): Promise<Response> {
  const t = currentAuthToken();
  if (!t) return fetch(url, init);
  const headers = new Headers(init?.headers);
  headers.set("X-Token", t);
  return fetch(url, { ...init, headers });
}

/**
 * fetch с авто-bootstrap токена и заголовком X-Token — использовать ВМЕСТО голого
 * fetch() для всех REST-вызовов /api/* (иначе при включённом auth будет 401).
 *
 * WP-R2c: 401-инвалидация. Кэшированный токен протухает при ротации/включении auth
 * на сервере — раньше вкладка клинилась до reload. Теперь при 401: сброс кэша →
 * повторный bootstrap → повтор запроса РОВНО ОДИН раз (retry-ветка не рекурсивна —
 * бесконечного цикла re-auth нет; второй 401 уходит вызывающему как есть). Все
 * текущие вызовы шлют строковые тела — повторный send безопасен.
 */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  await initAuthToken();
  const res = await fetchWithToken(url, init);
  if (res.status === 401) {
    // WP-R8: токен ЗАХВАТЫВАЕТСЯ ДО await re-bootstrap — пока идёт параллельный
    // запрос со своим invalidateAuthToken(), кэш мог обнулиться, и чтение
    // currentAuthToken() уже на шаге retry дало бы null вместо резолвнувшегося
    // токена. Retry использует явное значение «fresh ?? captured».
    const captured = currentAuthToken();
    invalidateAuthToken();
    const fresh = await initAuthToken();
    // Та же семантика, что в currentAuthToken(): «cached fresh > adopted fallback»
    // (captured уже включает adopted-фолбэк).
    const retryToken = fresh || captured;
    if (!retryToken) return fetch(url, init);
    const headers = new Headers(init?.headers);
    headers.set("X-Token", retryToken);
    return fetch(url, { ...init, headers });
  }
  return res;
}

/** Лимит offline-outbox: старше — отбрасываем с warn (см. useServer.send). */
const OUTBOX_MAX = 50;

/** Экспоненциальный backoff реконнекта: 1s→2s→4s→…→макс 30s, сброс при успешном onopen. */
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

/** Задержка следующего реконнекта для попытки №attempt (0-based). Чистая функция — под тесты. */
export function nextReconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
}

// ─── JSON fetch helpers (WP-13 блок 4) ──────────────────────────────────────

/** Типизированная ошибка HTTP-ответа: статус + URL + фрагмент тела. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly body?: string
  ) {
    super(`HTTP ${status} ${url}${body ? `: ${body.slice(0, 200)}` : ""}`);
    this.name = "ApiError";
  }
}

/** fetch с проверкой r.ok и парсингом JSON — базовый строитель для getJSON/postJSON.
 *  Через apiFetch: X-Token подставляется автоматически (WP-B). */
export async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await apiFetch(url, init);
  const text = await r.text();
  if (!r.ok) throw new ApiError(r.status, url, text);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(r.status, url, "ответ не является JSON");
  }
}

/** GET + JSON с проверкой ok. */
export function getJSON<T>(url: string): Promise<T> {
  return fetchJSON<T>(url);
}

/** POST (+ опциональное JSON-тело) + JSON с проверкой ok. */
export function postJSON<T>(url: string, body?: unknown): Promise<T> {
  return fetchJSON<T>(url, {
    method: "POST",
    ...(body !== undefined
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
}

/**
 * Человекочитаемое сообщение об ошибке API из ErrorObject `{code,message,details?}`.
 * Принимает исключение (ApiError с сохранённым телом) или Response (читает тело сам —
 * ВЫЗЫВАТЬ ровно один раз на !ok). Фолбэк — сообщение исключения / HTTP-статус.
 */
export function describeError(e: unknown): string {
  if (e instanceof ApiError && e.body) {
    try {
      const d = JSON.parse(e.body) as { message?: unknown };
      if (typeof d.message === "string" && d.message.length > 0) return d.message;
    } catch {
      /* тело не-JSON — ниже фолбэк */
    }
  }
  return e instanceof Error ? e.message : String(e);
}

/** Сообщение об ошибке из Response c телом ErrorObject (тело читается здесь один раз). */
export async function errorFromResponse(res: Response): Promise<string> {
  try {
    const d = (await res.json()) as { message?: unknown };
    if (typeof d?.message === "string" && d.message.length > 0) return d.message;
  } catch {
    /* тело не-JSON */
  }
  return `HTTP ${res.status}`;
}

/**
 * Результат send() (iter4 #4/W1): outcomes разделены явно.
 * - delivered=true                — ws открыт, message отправлен сейчас;
 * - delivered=false, evictedOlder=false — чисто закешировано в outbox, уйдёт при
 *   реконнекте (flush'ом); «потеря current» здесь невозможна по drop-oldest;
 * - delivered=false, evictedOlder=true  — закешировано, НО из переполненного
 *   outbox вытеснено самое СТАРОЕ сообщение (текущее всё равно в очереди).
 */
export interface SendResult {
  delivered: boolean;
  evictedOlder: boolean;
}

export interface ClientApi {
  /** Отправка сообщения (online — сразу; offline — в outbox). См. SendResult. */
  send: (msg: unknown) => SendResult;
  status: ConnStatus;
  /** Подписка на входящие сообщения общего сокета (для второй «сессии» без своего WS — WP-11). */
  subscribe: (listener: (msg: ServerMsg) => void) => () => void;
}

/**
 * Подключение к серверному WS. `onReconnect` вызывается после каждого успешного
 * (в т.ч. повторного) onopen — для ресинхронизации состояния (load_context и т.п.).
 */
export function useServer(
  onMessage: (msg: ServerMsg) => void,
  onReconnect?: () => void
): ClientApi {
  const wsRef = useRef<WebSocket | null>(null);
  const handlerRef = useRef(onMessage);
  handlerRef.current = onMessage;
  const reconnectRef = useRef(onReconnect);
  reconnectRef.current = onReconnect;
  const outboxRef = useRef<unknown[]>([]);
  const listenersRef = useRef(new Set<(msg: ServerMsg) => void>());
  const [status, setStatus] = useState<ConnStatus>("connecting");

  // Стабильные ссылки — потребители (хуки) могут ставить их в deps эффектов.
  // iter4 #4/W1: возвращаем SendResult вместо булев falloff'а — старый `false`
  // означал «что-то дропнуто», но текущее message ВСЕГДА оставалось в outbox и
  // скорее всего доставится; потребитель не различал «lost current» vs «evicted old».
  const send = useCallback((msg: unknown): SendResult => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return { delivered: true, evictedOlder: false };
    }
    // Offline-outbox (WP-11): сообщение не теряется молча — встаёт в очередь
    // и flush'ится по порядку после onopen. Лимит — старше отбрасываем с warn.
    const outbox = outboxRef.current;
    let evictedOlder = false;
    if (outbox.length >= OUTBOX_MAX) {
      const dropped = outbox.shift();
      evictedOlder = true;
      console.warn(
        `[ws] Outbox переполнен (${OUTBOX_MAX}): отброшено самое старое сообщение «${
          (dropped as { type?: string })?.type ?? "?"
        }»`
      );
    }
    outbox.push(msg);
    return { delivered: false, evictedOlder };
  }, []);

  const subscribe = useCallback((listener: (msg: ServerMsg) => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0; // счётчик подряд идущих неудачных реконнектов для backoff
    // iter4 #3 (эволюция WP-R9): streak-based rebootstrap. Старая эвристика
    // требовала !everConnected — т.е. первый-ever провал; ротация токена
    // сервером ПОСЛЕ первого успешного коннекта оставляла stale cachedToken
    // навсегда (reconect'ы с ним, everConnected глушит rebootstrap). Теперь:
    // счётчик close-before-open подряд внутри эпизода; сброс на каждом onopen,
    // инкремент на close сокета, который не открывался. Сервер просто лежал →
    // первая попытка ретрая обычно проходит (streak сбрасывается, bootstrap-
    // шума как в R9 нет); ротация токена → вторая неудачная попытка ПОДРЯД
    // триггерит invalidateAuthToken()+fresh bootstrap ОДИН раз за эпизод.
    let closeBeforeOpenStreak = 0;
    let episodeReauthDone = false;
    // WP-B: до первого connect получаем auth-токен (bootstrap); реконнекты уже
    // используют кэшированный токен синхронно в wsUrl().

    function flushOutbox(ws: WebSocket) {
      const outbox = outboxRef.current;
      if (outbox.length === 0) return;
      // WP-G/M6: отправляем ПОПОЛЁМНО и убираем из очереди только высланное.
      // Раньше splice(0,len) забирал всё целиком, а break при readyState≠OPEN
      // молча терял хвост — теперь остаток остаётся в outbox до следующего flush.
      let sent = 0;
      while (sent < outbox.length && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(outbox[sent]));
        sent += 1;
      }
      if (sent > 0) outbox.splice(0, sent);
    }

    function connect() {
      if (closed) return;
      setStatus("connecting");
      const ws = new WebSocket(wsUrl());
      wsRef.current = ws;
      // Открывался ли сокет этого эпизода хоть раз — close-before-open в счётчике
      // iter4 #3 (streak close-before-open → один rebootstrap за эпизод).
      let everOpened = false;
      ws.onopen = () => {
        everOpened = true;
        // iter4 #3 (итер. #5 #1): успешный коннект обнуляет streak close-before-open
        // И взводит rebootstrap-право заново — иначе вторая ротация токена за сессию
        // клинила бы WS-реконнект до ручного reload (episodeReauthDone остался true).
        closeBeforeOpenStreak = 0;
        episodeReauthDone = false;
        if (!closed) setStatus("connected");
        attempt = 0; // успешный коннект — сброс backoff
        flushOutbox(ws);
        try {
          reconnectRef.current?.();
        } catch (e) {
          console.error("[ws] onReconnect error:", e);
        }
      };
      ws.onclose = () => {
        if (!closed) setStatus("disconnected");
        // Экспоненциальный backoff: 1s→2s→4s→…→30s.
        if (!closed) {
          // iter4 #3: учитываем close-before-open в streak; две неудачные попытки
          // подряд при непустом токене → один rebootstrap за эпизод. Первая
          // неудача ничего не делает: если сервер просто лежал/рестартовался,
          // ретрай обычно проходит и streak сбрасывается onopen'ом.
          if (!everOpened) closeBeforeOpenStreak += 1;
          if (
            closeBeforeOpenStreak >= 2 &&
            !episodeReauthDone &&
            currentAuthToken()
          ) {
            invalidateAuthToken();
            episodeReauthDone = true;
          }
          const delay = nextReconnectDelayMs(attempt);
          attempt += 1;
          // Перед каждой попыткой реконнекта резолвим initAuthToken(): при
          // инвалидации это свежий bootstrap, иначе — мгновенный resolve из кэша.
          timer = setTimeout(() => {
            void initAuthToken().then(() => {
              if (!closed) connect();
            });
          }, delay);
        }
      };
      ws.onerror = () => {
        /* onclose сработает после */
      };
      ws.onmessage = (ev) => {
        let msg: ServerMsg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        try {
          handlerRef.current(msg);
        } catch (e) {
          console.error("[ws] handler error:", e);
        }
        // Подписчики второго слоя (напр. useFlowManagerApi) — изолированно друг от друга.
        for (const listener of listenersRef.current) {
          try {
            listener(msg);
          } catch (e) {
            console.error("[ws] subscriber error:", e);
          }
        }
      };
    }

    void initAuthToken().then(() => {
      if (!closed) connect();
    });
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      wsRef.current?.close();
    };
  }, []);

  return { send, subscribe, status };
}

/** Запрос размеров директорий контекстов в байтах: { [ctxId]: number } */
export async function fetchContextSizes(): Promise<Record<string, number>> {
  try {
    const r = await apiFetch("/api/context-sizes");
    if (!r.ok) return {};
    return (await r.json()) as Record<string, number>;
  } catch {
    return {};
  }
}

// ─── Training sessions API ──────────────────────────────────────────────────────

export interface TrainingSession {
  id: string;
  agentId: string;
  name?: string;
  title?: string;
  createdAt: number;
  updatedAt?: number;
  status?: "active" | "completed";
  completed?: boolean;
}

/** Создать обучающую сессию для агента */
export async function createTrainingSession(agentId: string): Promise<TrainingSession> {
  const r = await apiFetch(`/api/training/sessions/${encodeURIComponent(agentId)}`, {
    method: "POST",
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  return r.json();
}

/** Список обучающих сессий агента */
export async function listTrainingSessions(agentId: string): Promise<TrainingSession[]> {
  const r = await apiFetch(`/api/training/agents/${encodeURIComponent(agentId)}/sessions`);
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  return r.json();
}

/** Завершить обучающую сессию (пометить как completed, не удаляя историю) */
export async function completeTrainingSession(sessionId: string): Promise<void> {
  const r = await apiFetch(`/api/training/sessions/${encodeURIComponent(sessionId)}/complete`, {
    method: "POST",
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
}

/** Переименовать обучающую сессию */
export async function renameTrainingSession(sessionId: string, name: string): Promise<void> {
  const r = await apiFetch(`/api/training/sessions/${encodeURIComponent(sessionId)}/rename`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
}

/** Удалить обучающую сессию */
export async function deleteTrainingSession(sessionId: string): Promise<void> {
  const r = await apiFetch(`/api/training/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
}

// WP-G/L3: мёртвый дубль agentColor/AGENT_COLORS удалён — живой экземпляр в utils/format.ts.
