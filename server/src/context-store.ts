import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Допустимый формат ID контекста: 8 hex-символов.
 * Реальные id генерируются как crypto.randomUUID().slice(0, 8) в create().
 * Первая линия защиты от path traversal (вторая — containment-проверка
 * в resolveInside: итоговый путь должен лежать строго внутри хранилища).
 */
export const CTX_ID_PATTERN = /^[0-9a-f]{8}$/;

/** Проверка ctxId по формату: только строка из 8 hex-символов. */
export function isValidCtxId(value: unknown): value is string {
  return typeof value === "string" && CTX_ID_PATTERN.test(value);
}

/**
 * Ошибка некорректного ctxId (`..`, `/`, абсолютный путь, не-hex и т.п.).
 * code совпадает с классификацией error-types (VALIDATION_ERROR),
 * чтобы toErrorObject() в WS-хендлерах прокинул код на клиент.
 */
export class InvalidCtxIdError extends Error {
  readonly code = "VALIDATION_ERROR";
  constructor(ctxId: unknown) {
    super(`Некорректный ID контекста: ${String(ctxId).slice(0, 64)}`);
    this.name = "InvalidCtxIdError";
  }
}

/** Ссылка на файл задания или результата. */
export interface FileRef {
  path: string;         // абсолютный путь к файлу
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
  id?: number;          // уникальный идентификатор handoff (ctx.taskCounter) для формирования имён файлов
  ts: number;
}

/** Запись об одном событии восстановления цепочки. */
export interface RecoveryEntry {
  /** Время события (unix ms). */
  timestamp: number;
  /** ID агента, который не смог обработать задачу (проблемная модель/агент). */
  brokenAgent: string;
  /** Решение роутера — кто заменил сломанного агента. */
  routerDecision?: string;
  /** Результат восстановления. */
  result: "success" | "fallback" | "limit_reached";
}

export interface Message {
  role: "user" | "assistant" | "system";
  agentId?: string;
  text: string;
  /** Рассуждения модели (thinking-блоки) — для отображения, в сессию pi не попадают. */
  thinking?: string;
  ts: number;
  /** Отметка частичного сообщения во время стриминга ответа. */
  streaming?: boolean;
}

export type ContextType = "work" | "training" | "mistakes";

export interface ContextMeta {
  id: string;
  name: string;
  createdAt: number;
  activeAgentId: string;
  /** ID агента, для которого создана эта обучающая сессия. */
  trainingAgentId?: string;
  handoffs: Handoff[];
  /** Передача, запланированная route_to_agent, но ещё не выполненная (текущий ход не завершён). */
  pendingHandoff?: Handoff;
  /**
   * Текущий ход был запущен handoff'ом (агент «в цепочке»), а не прямым
   * сообщением пользователя. Если агент в цепочке завершит ход без передачи —
   * цепочка прервалась → автопроверка оркестратором.
   */
  inChain?: boolean;
  /** Сколько автоматических восстановлений уже было в текущей цепочке. */
  recoveryCount?: number;
  /** История событий восстановления для этого контекста. */
  recoveryLog?: RecoveryEntry[];
  /**
   * Агент вызвал ask_user и ждёт ответа пользователя на свой вопрос.
   * Ответ пользователя уходит этому агенту (не оркестратору),
   * а обрыв цепочки НЕ считается прерыванием (восстановление не срабатывает).
   */
  awaitingUser?: { agentId: string; question: string };
  /** Время последнего сообщения (для авто-выбора контекста при загрузке). */
  lastMessageAt?: number;
  /** Счётчик задач для именования файлов task-XXX/result-XXX */
  taskCounter?: number;
  /** Пользователь нажал «Остановить» — не запускать recovery после abort. */
  aborted?: boolean;
  /** Сессия обучения завершена (не удалена, но помечена как completed). */
  completed?: boolean;
  /** Время последнего обновления метаданных. */
  updatedAt?: Date;
  /** ID анализируемой задачи (для сессий работы над ошибками). */
  flowMistakesOfCtxId?: string;
  /** Навыки (skills/), применённые к этому чату. */
  skills?: string[];
  /** Какие навыки уже переданы какому агенту (agentId → id навыков). */
  deliveredSkills?: Record<string, string[]>;
  /** ID активного плана для этого контекста. */
  activePlanId?: string;
}

/**
 * Контексты задач: contexts/<id>/ — рабочий каталог для обычных чатов,
 * training/<id>/ — обучающие сессии. context.json — метаданные,
 * messages.jsonl — лог чата.
 */
/** Запись кэша метаданных контекста: parsed meta + сверочные поля stat(). */
interface MetaCacheEntry {
  meta: ContextMeta;
  mtimeMs: number;
  size: number;
}

export class ContextStore {
  private trainingRoot: string;
  private mistakesRoot: string;
  /**
   * WP-17/M8: кэш context.json по пути файла.
   *
   * Стратегия — stat-валидация (mtimeMs + size), а не чистая инвалидация:
   * get() при попадании делает только statSync (дешевле read+parse), а если
   * файл изменён МИМО store (внешний мутатор, ручная правка, тест) —
   * stat это детектит и кэш перечитается. Явная инвалидация в save()/delete()
   * — быстрый путь для собственного write, чтобы не полагаться на
   * гранулярность mtime ФС.
   *
   * ВАЖНО: get() возвращает сам объект кэша (shared reference). Все
   * потребители либо read-only (сериализуют в JSON-ответ), либо работают по
   * схеме get → мутация → save; shared-ref не ломает ни ту, ни другую схему
   * (мутация до save сразу видна, save обновляет кэш).
   */
  private metaCache = new Map<string, MetaCacheEntry>();

  constructor(
    private root: string,
    private defaultAgent: string,
  ) {
    fs.mkdirSync(root, { recursive: true });
    this.trainingRoot = path.join(path.dirname(root), "training");
    fs.mkdirSync(this.trainingRoot, { recursive: true });
    this.mistakesRoot = path.join(path.dirname(root), "flow-mistakes");
    fs.mkdirSync(this.mistakesRoot, { recursive: true });
  }

  /**
   * Публичный helper защиты путей: разрешает ctxId в директорию рабочего
   * хранилища (contexts/<ctxId>). Валидирует формат id и проверяет,
   * что итоговый путь лежит строго внутри root. Бросает InvalidCtxIdError.
   * Все публичные методы ContextStore, строящие путь из ctxId, идут через
   * dir()/trainingDir()/mistakesDir(), которые используют resolveInside().
   */
  resolveCtxDir(ctxId: string): string {
    return this.resolveInside(this.root, ctxId);
  }

  /** Формат-чек + containment-проверка относительно base-хранилища. */
  private resolveInside(base: string, ctxId: string): string {
    if (!isValidCtxId(ctxId)) throw new InvalidCtxIdError(ctxId);
    const baseDir = path.resolve(base);
    const resolved = path.resolve(baseDir, ctxId);
    if (resolved === baseDir || !resolved.startsWith(baseDir + path.sep)) {
      throw new InvalidCtxIdError(ctxId);
    }
    return resolved;
  }

  dir(ctxId: string) {
    return this.resolveCtxDir(ctxId);
  }

  trainingDir(ctxId: string) {
    return this.resolveInside(this.trainingRoot, ctxId);
  }

  mistakesDir(ctxId: string) {
    return this.resolveInside(this.mistakesRoot, ctxId);
  }

  create(name: string, type: ContextType = "work"): ContextMeta {
    const id = this.allocateCtxId();
    const meta: ContextMeta = {
      id,
      name: name.trim() || "Новая задача",
      createdAt: Date.now(),
      activeAgentId: this.defaultAgent,
      handoffs: [],
    };
    if (type === "training") {
      const dir = this.trainingDir(id);
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(dir, "tasks"), { recursive: true });
      fs.mkdirSync(path.join(dir, "results"), { recursive: true });
    } else if (type === "mistakes") {
      const dir = this.mistakesDir(id);
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(dir, "tasks"), { recursive: true });
      fs.mkdirSync(path.join(dir, "results"), { recursive: true });
    } else {
      const dir = this.dir(id);
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(dir, "tasks"), { recursive: true });
      fs.mkdirSync(path.join(dir, "results"), { recursive: true });
    }
    this.save(meta, type);
    return meta;
  }

  /**
   * Выделить свободный id контекста (WP-C/L5): crypto.randomUUID().slice(0,8) —
   * всего 32 бита, при коллизии каталога create() молча перезаписал бы чужой
   * контекст. Логика: пока каталог id занят в любом из трёх хранилищ,
   * генерируем новый.
   */
  private allocateCtxId(): string {
    let id = crypto.randomUUID().slice(0, 8);
    while (this.isCtxIdTaken(id)) {
      id = crypto.randomUUID().slice(0, 8);
    }
    return id;
  }

  /** Занят ли id: существует каталог контекста в обычном/training/mistakes хранилище. */
  private isCtxIdTaken(id: string): boolean {
    try {
      return (
        fs.existsSync(this.dir(id)) ||
        fs.existsSync(this.trainingDir(id)) ||
        fs.existsSync(this.mistakesDir(id))
      );
    } catch {
      // id только что сгенерирован (hex8) — бросок невозможен, но не ломаем create().
      return false;
    }
  }

  /** Создать сессию работы над ошибками для анализируемого контекста. */
  createMistakesSession(analyzedCtxId: string, analyzedName: string): ContextMeta {
    const meta = this.create(`Работа над ошибками: ${analyzedName}`, "mistakes");
    meta.activeAgentId = "flow-manager";
    meta.flowMistakesOfCtxId = analyzedCtxId;
    this.save(meta, "mistakes");
    return meta;
  }

  /** Найти существующую сессию работы над ошибками для анализируемого контекста. */
  findMistakesSession(analyzedCtxId: string): ContextMeta | null {
    if (!fs.existsSync(this.mistakesRoot)) return null;
    try {
      const dirs = fs.readdirSync(this.mistakesRoot, { withFileTypes: true });
      for (const e of dirs) {
        if (!e.isDirectory() || !isValidCtxId(e.name)) continue;
        try {
          const meta = this.get(e.name);
          if (meta && meta.flowMistakesOfCtxId === analyzedCtxId) {
            return meta;
          }
        } catch (err) {
          console.warn(`[context-store] Failed to read mistakes session ${e.name}:`, err);
        }
      }
    } catch (err) {
      console.warn(`[context-store] Failed to list mistakes sessions:`, err);
    }
    return null;
  }

  list(): ContextMeta[] {
    if (!fs.existsSync(this.root)) return [];
    return fs
      .readdirSync(this.root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidCtxId(e.name))
      .map((e) => this.get(e.name))
      .filter((c): c is ContextMeta => !!c)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  listTraining(): ContextMeta[] {
    if (!fs.existsSync(this.trainingRoot)) return [];
    return fs
      .readdirSync(this.trainingRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidCtxId(e.name))
      .map((e) => this.getTraining(e.name))
      .filter((c): c is ContextMeta => !!c)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * WP-17/M8: чтение context.json через кэш. Быстрый путь — statSync +
   * сравнение (mtimeMs, size); при промахе readFileSync+parse и кэширование.
   * Файл отсутствует → undefined + вычистка записи кэша.
   */
  private readCachedMeta(p: string): ContextMeta | undefined {
    const hit = this.metaCache.get(p);
    if (hit) {
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs === hit.mtimeMs && st.size === hit.size) return hit.meta;
        // Файл изменился (внешний мутатор или совпал тик mtime, но размер другой)
        this.metaCache.delete(p);
      } catch {
        this.metaCache.delete(p);
        return undefined;
      }
    }
    let raw: string;
    try {
      raw = fs.readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
    try {
      const meta = JSON.parse(raw) as ContextMeta;
      try {
        const st = fs.statSync(p);
        this.metaCache.set(p, { meta, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // не удалось снять stat — кэшируем с мусорной меткой: любая
        // последующая stat-проверка её отбракует и кэш перечитается
        this.metaCache.set(p, { meta, mtimeMs: -1, size: -1 });
      }
      return meta;
    } catch {
      return undefined;
    }
  }

  /** Сбросить все записи кэша, связанные с контекстом (по трём корням). */
  private invalidateCachedMeta(ctxId: string): void {
    if (!isValidCtxId(ctxId)) return;
    this.metaCache.delete(path.join(this.root, ctxId, "context.json"));
    this.metaCache.delete(path.join(this.trainingRoot, ctxId, "context.json"));
    this.metaCache.delete(path.join(this.mistakesRoot, ctxId, "context.json"));
  }

  get(id: string): ContextMeta | undefined {
    // Сначала проверяем обычное хранилище
    const p = path.join(this.dir(id), "context.json");
    const meta = this.readCachedMeta(p);
    if (meta) return meta;
    // Затем обучающее
    const tp = path.join(this.trainingDir(id), "context.json");
    const tmeta = this.readCachedMeta(tp);
    if (tmeta) return tmeta;
    // Затем сессии работы над ошибками
    const mp = path.join(this.mistakesDir(id), "context.json");
    return this.readCachedMeta(mp);
  }

  isTrainingContext(id: string): boolean {
    const p = path.join(this.trainingDir(id), "context.json");
    return fs.existsSync(p);
  }

  getTraining(id: string): ContextMeta | undefined {
    return this.readCachedMeta(path.join(this.trainingDir(id), "context.json"));
  }

  save(meta: ContextMeta, type?: ContextType) {
    if (type === undefined) {
      // Auto-detect based on context properties
      if (meta.trainingAgentId) {
        type = "training";
      } else if (meta.flowMistakesOfCtxId) {
        type = "mistakes";
      } else {
        type = "work";
      }
    }
    let dir: string;
    if (type === "training") {
      dir = this.trainingDir(meta.id);
    } else if (type === "mistakes") {
      dir = this.mistakesDir(meta.id);
    } else {
      dir = this.dir(meta.id);
    }
    const p = path.join(dir, "context.json");
    // WP-C: атомарная запись — tmp + rename. Конкурентное чтение никогда не
    // увидит полузаписанный файл; writeFileSync in-place рвал бы
    // context.json при падении процесса посреди записи.
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, p);
    // WP-17/M8: явная инвалидация кэша — следующий get() перечитает файл
    // (не полагаемся на различимость mtime при быстрых последовательных записях).
    this.metaCache.delete(p);
  }

  delete(ctxId: string) {
    fs.rmSync(this.dir(ctxId), { recursive: true, force: true });
    this.invalidateCachedMeta(ctxId);
  }

  deleteTraining(ctxId: string) {
    fs.rmSync(this.trainingDir(ctxId), { recursive: true, force: true });
    this.invalidateCachedMeta(ctxId);
  }

  /** Сбрасывает флаги доставки навыков (навыки будут инжектиться заново). */
  resetDeliveredSkills(meta: ContextMeta): void {
    if (meta.deliveredSkills && Object.keys(meta.deliveredSkills).length > 0) {
      meta.deliveredSkills = {};
    }
  }

  /** Устанавливает ID активного плана для контекста. */
  setActivePlanId(meta: ContextMeta, planId: string): void {
    meta.activePlanId = planId;
  }

  /** Получает ID активного плана для контекста. */
  getActivePlanId(meta: ContextMeta): string | undefined {
    return meta.activePlanId;
  }

  /** Определяет тип контекста по ID и возвращает соответствующую директорию. */
  resolveDir(ctxId: string): { dir: string; type: ContextType } {
    if (this.isTrainingContext(ctxId)) {
      return { dir: this.trainingDir(ctxId), type: "training" };
    }
    // Check for mistakes session
    const mp = path.join(this.mistakesDir(ctxId), "context.json");
    if (fs.existsSync(mp)) {
      return { dir: this.mistakesDir(ctxId), type: "mistakes" };
    }
    return { dir: this.dir(ctxId), type: "work" };
  }

  /** Рекурсивный размер директории контекста в байтах (0, если не существует). */
  dirSize(ctxId: string): number {
    const { dir } = this.resolveDir(ctxId);
    let total = 0;
    const walk = (p: string) => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        const full = path.join(p, e.name);
        try {
          if (e.isDirectory()) walk(full);
          else if (e.isFile()) total += fs.statSync(full).size;
        } catch { /* ignore */ }
      }
    };
    try {
      walk(dir);
    } catch { /* нет директории */ }
    return total;
  }

  /**
   * WP-17/M8: асинхронный аналог dirSize() — рекурсивный обход на
   * fs.promises (readdir withFileTypes + stat), event loop не блокируется
   * (каждый await даёт очереди поработать). Используется в REST-роутерах
   * (/api/context-sizes); синхронный dirSize() оставлен для совместимости.
   */
  async dirSizeAsync(ctxId: string): Promise<number> {
    const { dir } = this.resolveDir(ctxId);
    let total = 0;
    const walk = async (p: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(p, { withFileTypes: true });
      } catch {
        return; // нет директории / права
      }
      for (const e of entries) {
        const full = path.join(p, e.name);
        try {
          if (e.isDirectory()) {
            await walk(full);
          } else if (e.isFile()) {
            const st = await fs.promises.stat(full);
            total += st.size;
          }
        } catch { /* ignore */ }
      }
    };
    await walk(dir);
    return total;
  }

  /**
   * Подменяет абсолютные пути внутри директории контекста на markdown-ссылки
   * на скачивание: /…/contexts/<id>/poem.txt → [poem.txt](/api/files?…)
   * Локальные пути сервера в клиент не уходят.
   */
  maskPaths(ctxId: string, text: string): string {
    const { dir } = this.resolveDir(ctxId);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    // Проход 0: image-ссылки ![alt](<префикс>:/path/in/ctx/dir/file.png), где цель — локальный путь
    // (модель часто вставляет пути из tool results, иногда с префиксом sandbox:).
    // Заменяем ВСЁ содержимое скобок на api_url: если заменить только путь (проход 2),
    // получится вложенная ссылка ![alt](sandbox:[file.png](url)), которую ReactMarkdown ломает.
    const imgRe = new RegExp(
      "(!\\[[^\\]]*\\]\\()([^)]*?" + esc(dir) + path.sep + "([^)\\s]+))(\\))",
      "g",
    );
    text = text.replace(imgRe, (_m, p1: string, _full: string, rel: string, p4: string) => {
      return `${p1}/api/files?ctx=${ctxId}&path=${encodeURIComponent(rel)}${p4}`;
    });

    // Проход 1: пути внутри markdown-ссылок [text](full_path) → [text](api_url)
    const mdLinkRe = new RegExp(
      "(\\[[^\\]]*\\]\\()(" + esc(dir) + path.sep + "([^\\s`\")\\]]+))(\\))",
      "g",
    );
    text = text.replace(mdLinkRe, (_m, prefix: string, _full: string, rel: string, suffix: string) => {
      return `${prefix}/api/files?ctx=${ctxId}&path=${encodeURIComponent(rel)}${suffix}`;
    });

    // Проход 2: standalone-пути (не внутри markdown-ссылок) → [name](api_url)
    const standaloneRe = new RegExp(
      "(?:`)?(" + esc(dir) + path.sep + "([^\\s`\")\\]]+))(?:`)?",
      "g",
    );
    text = text.replace(standaloneRe, (_m, _full: string, rel: string) => {
      const name = path.basename(rel);
      return `[${name}](/api/files?ctx=${ctxId}&path=${encodeURIComponent(rel)})`;
    });

    return text;
  }

  appendMessage(ctxId: string, msg: Message) {
    const { dir, type } = this.resolveDir(ctxId);
    const meta = this.get(ctxId);
    // Delete-race guard (WP-C/M4): delete_context удалил каталог, пока ран/стрим
    // ещё жив — осиротевший messages.jsonl не пересоздаём, сообщение пропускаем.
    if (!meta) return;
    fs.appendFileSync(
      path.join(dir, "messages.jsonl"),
      JSON.stringify(msg) + "\n",
    );
    meta.lastMessageAt = msg.ts;
    this.save(meta, type);
  }

  /** Добавить навыки в контекст. Возвращает обновлённые метаданные. */
  applySkills(ctxId: string, ids: string[]): ContextMeta {
    const meta = this.get(ctxId);
    if (!meta) throw new Error("Контекст не найден: " + ctxId);
    const cur = meta.skills ?? [];
    for (const id of ids) {
      if (id && !cur.includes(id)) cur.push(id);
    }
    meta.skills = cur;
    this.save(meta);
    return meta;
  }

  /** Удалить сообщения начиная с индекса fromIndex (включительно). */
  truncateHistory(ctxId: string, fromIndex: number): Message[] {
    const { dir } = this.resolveDir(ctxId);
    const p = path.join(dir, "messages.jsonl");
    if (!fs.existsSync(p)) return [];
    const lines = fs.readFileSync(p, "utf8").split("\n").filter(Boolean);
    // Убедиться что fromIndex — это число
    const idx = typeof fromIndex === "number" ? fromIndex : Number(fromIndex);
    if (Number.isNaN(idx) || idx < 0) return [];
    // slice(0, idx) keeps indices 0..idx-1, removes idx and above
    // WP-C/M6: битая jsonl-строка не должна ронять truncateHistory в 500 —
    // фильтруем как в readMessages (толерантность к повреждению).
    const remaining = lines
      .slice(0, idx)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    fs.writeFileSync(p, remaining.map((m) => JSON.stringify(m)).join("\n") + (remaining.length ? "\n" : ""), "utf8");
    return remaining;
  }

  readMessages(ctxId: string): Message[] {
    const { dir } = this.resolveDir(ctxId);
    const p = path.join(dir, "messages.jsonl");
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
}
