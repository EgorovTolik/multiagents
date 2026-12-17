/**
 * Валидация входящих WS-сообщений (WP-3 плана рефакторинга).
 *
 * Ручной discriminated-union парсер без внешних зависимостей:
 * каждое клиентское сообщение проверяется по типу до попадания в switch-хендлеры.
 * Невалидное сообщение NEVER бросает исключение — возвращается { ok: false, error },
 * чтобы хендлер мог ответить клиенту { type: "error" } и сохранить соединение живым.
 */

import { isValidCtxId } from "./context-store";
import { base64ByteLength } from "./attachments";
import type { ClientToServerMessage } from "./ws-types";

export type ParseResult =
  | { ok: true; msg: ClientToServerMessage }
  | { ok: false; error: string };

/** Множество известных типов клиентских сообщений (см. ClientToServerMessage в ws-types.ts). */
const KNOWN_TYPES = new Set<string>([
  "list_contexts",
  "create_context",
  "delete_context",
  "load_context",
  "rename_context",
  "truncate_history",
  "message",
  "prepare_archive",
  "abort",
  "cancel_handoff",
  "apply_skills",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Короткое человекочитаемое представление невалидного ctxId для ошибок. */
function describeCtxId(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
  return s.length > 64 ? s.slice(0, 64) + "…" : s;
}

/** Проверка обязательного ctxId: строка валидного формата (8 lowercase hex). */
function checkCtxId(obj: Record<string, unknown>): string | null {
  if (!isValidCtxId(obj.ctxId)) {
    return `Некорректный ctxId: ${describeCtxId(obj.ctxId)}`;
  }
  return null;
}

/** Опциональный ctxId (abort/apply_skills): если присутствует — должен быть валидным. */
function checkOptionalCtxId(obj: Record<string, unknown>): string | null {
  if (obj.ctxId === undefined || obj.ctxId === null) return null;
  return checkCtxId(obj);
}

function checkOptionalString(obj: Record<string, unknown>, field: string): string | null {
  const v = obj[field];
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? null : `Поле «${field}» должно быть строкой`;
}

/** Валидация files из сообщения `message`: массив { filename: string, content: string }.
 *  WP-B/kling#13: лимит числа файлов и размера каждого (после base64-decode) —
 *  иначе один клиент может записать на диск сотни MB синхронно. */
function checkFiles(v: unknown, limits: WsLimits): string | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) return "Поле «files» должно быть массивом";
  if (v.length > limits.maxFiles) {
    return `Слишком много вложений: ${v.length} (максимум ${limits.maxFiles})`;
  }
  for (const f of v as unknown[]) {
    if (!isPlainObject(f)) return "Элемент «files» должен быть объектом";
    const o = f as { filename?: unknown; content?: unknown };
    if (typeof o.filename !== "string" || o.filename.length === 0) {
      return "В элементе «files» отсутствует непустой filename";
    }
    if (typeof o.content !== "string") {
      return "В элементе «files» отсутствует content (строка, base64)";
    }
    const bytes = base64ByteLength(o.content);
    if (bytes > limits.maxFileBytes) {
      return `Вложение «${o.filename.slice(0, 60)}» слишком большое: ${Math.round(bytes / 1024 / 1024)} MB (максимум ${Math.round(limits.maxFileBytes / 1024 / 1024)} MB)`;
    }
  }
  return null;
}

/** Приводит проверенный объект к типизированному клиентскому сообщению. */
function toMessage(obj: Record<string, unknown>): ClientToServerMessage {
  // Все проверки уже пройдены в parseClientMessage — приведение безопасно.
  return obj as unknown as ClientToServerMessage;
}

// === Лимиты содержимого WS-сообщений (WP-B/kling#13) ===

export interface WsLimits {
  /** Максимальная длина msg.text в символах. */
  maxTextChars: number;
  /** Максимальное число элементов files[]. */
  maxFiles: number;
  /** Максимальный размер ОДНОГО вложения в байтах (после base64-decode). */
  maxFileBytes: number;
}

const MB = 1024 * 1024;
/** Дефолтные лимиты: текст ~200K символов, 20 файлов, 50 MB на файл (= default maxUploadSizeMb). */
export const DEFAULT_WS_LIMITS: WsLimits = {
  maxTextChars: 200_000,
  maxFiles: 20,
  maxFileBytes: 50 * MB,
};

/**
 * Лимиты из конфига: размер файла следует за maxUploadSizeMb (тот же источник,
 * что и maxPayload WS-фрейма — computeMaxWsPayloadBytes). Text/file-count — константы.
 */
export function computeWsLimits(maxUploadSizeMb?: number): WsLimits {
  const mb =
    typeof maxUploadSizeMb === "number" && Number.isFinite(maxUploadSizeMb) && maxUploadSizeMb > 0
      ? maxUploadSizeMb
      : DEFAULT_WS_LIMITS.maxFileBytes / MB;
  return { ...DEFAULT_WS_LIMITS, maxFileBytes: Math.round(mb * MB) };
}

/**
 * Разбирает и валидирует одно входящее WS-сообщение (RawData из ws: строка, Buffer
 * или ArrayBuffer текстового кадра). Возвращает типизированное сообщение либо
 * ошибку для ответа клиенту.
 */
export function parseClientMessage(
  raw: string | Buffer | ArrayBuffer | Buffer[],
  limits: WsLimits = DEFAULT_WS_LIMITS,
): ParseResult {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (Buffer.isBuffer(raw)) {
    text = raw.toString("utf8");
  } else if (raw instanceof ArrayBuffer) {
    text = Buffer.from(raw).toString("utf8");
  } else {
    // Бинарный/фрагментированный кадр — не наш формат текстовых JSON-сообщений
    return { ok: false, error: "Некорректный формат WS-кадра" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "Некорректный JSON" };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: "Сообщение должно быть JSON-объектом" };
  }

  const type = parsed.type;
  if (typeof type !== "string" || !KNOWN_TYPES.has(type)) {
    const shown = typeof type === "string" ? type.slice(0, 64) : JSON.stringify(type) ?? String(type);
    return { ok: false, error: `Неизвестный тип сообщения: ${shown}` };
  }

  let err: string | null = null;
  switch (type) {
    case "list_contexts":
      break;
    case "create_context":
      err = checkOptionalString(parsed, "name");
      break;
    case "delete_context":
    case "load_context":
      err = checkCtxId(parsed);
      break;
    case "rename_context":
      err = checkCtxId(parsed) ?? checkOptionalString(parsed, "name");
      break;
    case "truncate_history": {
      err = checkCtxId(parsed);
      if (!err && parsed.fromIndex !== undefined && parsed.fromIndex !== null) {
        const n = Number(parsed.fromIndex);
        if (!Number.isInteger(n) || n < 0) err = "Поле «fromIndex» должно быть целым числом >= 0";
      }
      break;
    }
    case "message": {
      err = checkCtxId(parsed);
      if (!err && typeof parsed.text !== "string") {
        err = "Поле «text» обязательно и должно быть строкой";
      }
      if (!err && typeof parsed.text === "string" && parsed.text.length > limits.maxTextChars) {
        err = `Сообщение слишком длинное: ${parsed.text.length} символов (максимум ${limits.maxTextChars})`;
      }
      if (!err && typeof parsed.text === "string" && parsed.text.trim().length === 0) {
        // Пустой текст допустим только вместе с вложениями.
        const hasFiles = Array.isArray(parsed.files) && parsed.files.length > 0;
        if (!hasFiles) err = "Пустой текст сообщения (без вложений)";
      }
      if (!err) err = checkFiles(parsed.files, limits);
      break;
    }
    case "prepare_archive":
      err = checkCtxId(parsed);
      break;
    case "abort":
      err = checkOptionalCtxId(parsed);
      break;
    case "cancel_handoff":
      err = checkCtxId(parsed);
      break;
    case "apply_skills": {
      err = checkOptionalCtxId(parsed);
      if (!err && parsed.skills !== undefined && parsed.skills !== null) {
        if (!Array.isArray(parsed.skills)) {
          err = "Поле «skills» должно быть массивом строк";
        } else if (!(parsed.skills as unknown[]).every((s) => typeof s === "string")) {
          err = "Поле «skills» должно быть массивом строк";
        }
      }
      break;
    }
  }

  if (err) return { ok: false, error: err };
  return { ok: true, msg: toMessage(parsed) };
}

// === Лимит размера WS-фрейма (maxPayload) ===

/**
 * Запас на кодирование: вложения приходят через WS как base64 в поле files
 * (+~37% к размеру), плюс служебные поля JSON. Коэффициент 1.5 с запасом.
 */
const WS_PAYLOAD_ENCODING_MARGIN = 1.5;
/** Резерв на служебные поля/текст сообщения — 1 MB. */
const WS_PAYLOAD_OVERHEAD_MB = 1;

/**
 * Максимальный размер одного WS-фрейма в байтах.
 * Связан с конфигом `maxUploadSizeMb` (config.json, default 50): лимитирует размер
 * вложений; WS-payload = текст + base64-вложения, поэтому берём коэффициент запаса.
 * Превышение → ws сам закрывает соединение с кодом 1009 (message_too_big).
 */
export function computeMaxWsPayloadBytes(maxUploadSizeMb?: number): number {
  const mb =
    typeof maxUploadSizeMb === "number" && Number.isFinite(maxUploadSizeMb) && maxUploadSizeMb > 0
      ? maxUploadSizeMb
      : 50;
  return Math.round((mb * WS_PAYLOAD_ENCODING_MARGIN + WS_PAYLOAD_OVERHEAD_MB) * 1024 * 1024);
}