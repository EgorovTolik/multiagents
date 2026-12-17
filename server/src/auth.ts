/**
 * WP-B/C1: аутентификация WS/REST + Origin-check.
 *
 * TRUST-МОДЕЛЬ (документация решения):
 * - Сервер запускает pi-агентов с тулами bash/write с правами пользователя → /ws и /api —
 *   powerful control surface. Дефолтный bind на loopback спасает от LAN, но ЛЮБАЯ webpage
 *   в браузере пользователя может открыть ws://localhost:3000/ws (WebSocket не подчиняется
 *   CORS) и отправить message → выполнение произвольных команд. Отсюда две линии защиты:
 *   (a) Origin-allowlist на upgrade и REST, (b) shared-token для клиентов, чей Origin
 *   легитимен, но токен должен остаться только у «своего» UI.
 * - РЕЖИМЫ (resolveAuthMode):
 *   1. authToken НЕ задан И bind == loopback (127.0.0.1/localhost/::1) → auth ВЫКЛЮЧЕН,
 *      работает только Origin-check (нулевое трение для локальной разработки).
 *   2. authToken задан → токен обязателен везде: WS `?token=*** X-Token` (REST).
 *      Origin-check сохраняется как дополнительная линия.
 *   3. токена НЕТ и bind ≠ loopback → FATAL при старте (fail-fast). Выбран fail-fast, а не
 *      принудительная генерация: детерминированный конфиг предсказуемее сюрприз-записи
 *      в config.json; сообщение укажет пользователю добавить authToken.
 * - ORIGIN-ALLOWLIST: origin, совпадающий с Host-заголовком сервера (доступ по IP:port из
 *   LAN), + http(s)-origin с hostname localhost / 127.0.0.1 / ::1 на ЛЮБОМ порту
 *   (vite dev :5173 через прокси). Origin отсутствует (curl/скрипты/native) — допустим;
 *   в режиме с токеном его заменяет токен.
 * - ALLOWLIST-КОНФИГ (WP-R1b, защита от DNS-rebinding): `auth.allowedOrigins` в config.json
 *   (или env `MULTIAGENTS_ALLOWED_ORIGINS`, comma-separated — fallback, если в конфиге пусто).
 *   Пустой/отсутствующий список = эвристика выше (обратная совместимость). Непустой список:
 *   Origin обязан строго входить в allowlist (Host-эвристика «origin == http(s)://Host»
 *   отключается — rebinding-страница шлёт ровно такую пару Origin/Host); bootstrap отдаёт
 *   токен только если Host или Origin запроса ∈ allowlist. Origin-less запросы (curl) проходят
 *   как раньше — их прикрывает токен.
 * - BOOTSTRAP (GET /api/auth/bootstrap): отдаёт токен только loopback-клиенту
 *   (remoteAddress 127.0.0.1/::1 [+ Origin из allowlist]). Чужая webpage прочесть ответ
 *   не сможет: cross-origin fetch без CORS-заголовков даёт нечитаемый response.
 *   Для не-loopback устройств (bind ≠ loopback) поддерживается ручной bootstrap:
 *   `GET /api/auth/bootstrap?token=*** токен сверяется с config.json.
 * - СРАВНЕНИЕ ТОКЕНОВ — constant-time (timingSafeEqual).
 *
 * ОГРАНИЧЕНИЯ: локальный процесс-злоумышленник на той же машине вне модели угроз этого
 * слоя (DNS-rebinding закрыт allowedOrigins-allowlist'ом, WP-R1b); CSRF-поверхность REST
 * закрыта Origin-check + нет CORS-заголовков + обязательный application/json на мутациях.
 */

import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { isLoopbackBindHost } from "./bind-host";
import { validationError } from "./error-types";

// ─── Режим auth ──────────────────────────────────────────────────────────────

export interface AuthMode {
  /** true → все /api/* и /ws требуют токен (X-Token / ?token=*** */
  required: boolean;
  /** Токен из config.json; null в режиме «auth выключен». */
  token: string | null;
  /**
   * WP-R1b: нормализованные origin'ы allowlist (пустой/отсутствующий = loopback-
   * эвристика isAllowedOrigin). Непустой → строгая проверка Origin/Host против списка
   * (см. resolveAllowedOrigins). От DNS-rebinding: эвристика «origin == http(s)://Host»
   * фальсифицируема (attacker.com резолвится в 127.0.0.1), поэтому вытесняется списком.
   */
  allowedOrigins?: string[];
}

export interface AuthResolution {
  mode: AuthMode;
  /** Непустая строка → сервер не стартует (режим 3: bind≠loopback без токена). */
  fatalError: string | null;
}

/** Разрешает режим auth из config.json (`authToken`) и хоста привязки. */
export function resolveAuthMode(
  config: { authToken?: unknown },
  bindHost: string,
): AuthResolution {
  const raw = typeof config.authToken === "string" ? config.authToken.trim() : "";
  if (raw.length > 0) {
    return { mode: { required: true, token: raw }, fatalError: null };
  }
  if (isLoopbackBindHost(bindHost)) {
    // Режим 1: локальная разработка — Origin-check без токена.
    return { mode: { required: false, token: null }, fatalError: null };
  }
  // Режим 3: non-loopback bind без токена — fail-fast (см. шапку модуля).
  return {
    mode: { required: false, token: null },
    fatalError:
      `Сервер слушает не-loopback адрес «${bindHost}» без authToken в config.json. ` +
      `Установите "authToken": "<длинная случайная строка>" в config.json ` +
      `или явно привяжитесь к "127.0.0.1"/"localhost".`,
  };
}

// ─── Токен: constant-time сравнение ──────────────────────────────────────────

/** Constant-time сравнение строк; разные длины — mismatch без тайминг-утечки содержимого. */
export function tokenMatches(candidate: string | undefined | null, expected: string | null): boolean {
  if (!expected) return false;
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ─── Конфиг allowedOrigins (WP-R1b) ─────────────────────────────────────────

/**
 * Парсит одиночный entry в нормализованный origin (`http://host:port`, без trailing
 * slash, lowercase scheme+host — формат URL.origin). Non-http(s)/битый → null
 * (entry молча пропускается: битая строка в allowlist не должна ронять auth).
 */
function parseOriginEntry(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.origin;
}

/**
 * Разрешает allowlist origin'ов из config.json и env.
 * Источники (приоритет): `auth.allowedOrigins` (объект-секция) → корневой
 * `allowedOrigins` → env `MULTIAGENTS_ALLOWED_ORIGINS` (comma-separated, только если
 * из конфига ничего не распарсилось — «env fallback» по образцу LOG_LEVEL/logger.ts).
 * Принимает массив строк или comma-separated строку; дедупликация после нормализации.
 */
export function resolveAllowedOrigins(
  config: { allowedOrigins?: unknown; auth?: unknown },
  envRaw?: string | undefined,
): string[] {
  const nested = (config.auth as { allowedOrigins?: unknown } | undefined)?.allowedOrigins;
  const source = nested !== undefined ? nested : config.allowedOrigins;
  const rawParts: string[] = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (typeof item === "string") rawParts.push(item);
    }
  } else if (typeof source === "string") {
    rawParts.push(source);
  } else if (typeof envRaw === "string" && envRaw.trim().length > 0) {
    rawParts.push(envRaw);
  } else {
    return [];
  }
  const out: string[] = [];
  for (const part of rawParts) {
    // Entry может сам быть comma-separated строкой — разрезаем и нормализуем каждый.
    for (const token of part.split(",")) {
      const normalized = parseOriginEntry(token);
      if (normalized && !out.includes(normalized)) out.push(normalized);
    }
  }
  return out;
}

// ─── Origin-allowlist ────────────────────────────────────────────────────────

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

function normalizeHostname(h: string): string {
  return h.toLowerCase().replace(/^\[|\]$/g, "");
}

/** Строгое членство origin в allowlist (оба сравнимых значения нормализуются). */
export function isOriginInAllowlist(allowlist: readonly string[], origin: string): boolean {
  const candidate = parseOriginEntry(origin);
  if (candidate === null) return false;
  return allowlist.some((entry) => parseOriginEntry(entry) === candidate);
}

/**
 * Host-заголовок ∈ allowlist (для bootstrap): host превращается в кандидаты
 * `http(s)://<Host>` и сверяется строго. Иначе rebinding с подменённым Host
 * (attacker.com:3000 → 127.0.0.1) получил бы боевой токен от loopback-remote.
 */
function isHostInAllowlist(allowlist: readonly string[], hostHeader: string | undefined): boolean {
  if (typeof hostHeader !== "string" || hostHeader.length === 0) return false;
  for (const s of ["http", "https"]) {
    if (isOriginInAllowlist(allowlist, `${s}://${hostHeader}`)) return true;
  }
  return false;
}

/**
 * Проверка Origin заголовка по allowlist:
 * - origin совпадает с `http(s)://<Host сервера>` (доступ по IP/имени из LAN);
 * - hostname — loopback (localhost/127.0.0.1/::1) на любом порту (vite dev :5173);
 * - схемы origin: http/https (Origin в upgrade всегда http(s), не ws).
 */
export function isAllowedOrigin(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (typeof origin !== "string" || origin.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const scheme = parsed.protocol;
  if (scheme !== "http:" && scheme !== "https:") return false;

  if (LOOPBACK_HOSTNAMES.has(normalizeHostname(parsed.hostname))) return true;

  if (typeof hostHeader === "string" && hostHeader.length > 0) {
    // Host может быть "example.com:3000"; сравниваем origin с http(s)://host.
    for (const s of ["http", "https"]) {
      if (origin === `${s}://${hostHeader}`) return true;
    }
  }
  return false;
}

/** Loopback-клиент по remoteAddress сокета (::ffff:127.0.0.1 и ::1 учитываются). */
export function isLoopbackRemote(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== "string") return false;
  const addr = remoteAddress.startsWith("::ffff:")
    ? remoteAddress.slice("::ffff:".length)
    : remoteAddress;
  return addr === "127.0.0.1" || addr === "::1";
}

// ─── WS upgrade: решение о приёме/отклонении ────────────────────────────────

export interface WsUpgradeRequest {
  origin?: string;
  host?: string;
  /** Полный url запроса upgrade (с query — токен в `?token=*** */
  url: string;
}

export type WsUpgradeDecision = { ok: true } | { ok: false; status: number; reason: string };

/**
 * Санитизация пользовательской строки перед интерполяцией в HTTP reason-line
 * (status line пишется в сокет вручную — CRLF/управляющие символы не желательны;
 * Node сам режет CRLF, но полагаемся на собственную чистку). Обрезка до maxLen.
 */
export function sanitizeReasonPart(raw: string, maxLen = 64): string {
  // Без control-regex (eslint no-control-regex): явная фильтрация code points
  // C0 (0x00–0x1f) и DEL (0x7f) + обрезка длины.
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp !== 0x7f) out += ch;
    if (out.length >= maxLen) break;
  }
  return out.slice(0, maxLen);
}

/**
 * Чистая функция решения для upgrade-хендлера /ws:
 * - allowlist непустой → Origin строго из него (Host-эвристика отключена — защита
 *   от DNS-rebinding: пара origin==http(s)://Host фальсифицируется rebinding-страницей);
 * - allowlist пуст → Host-эвристика + loopback-hostnames (прежнее поведение);
 * - режим с токеном: `?token=*** должен совпадать, иначе отклонить
 *   (Origin из localhost-страницы злоумышленника без токена — отклоняется);
 * - режим без токена: Origin отсутствует (curl/native) — разрешено.
 */
export function evaluateWsUpgrade(req: WsUpgradeRequest, authMode: AuthMode): WsUpgradeDecision {
  const hasOrigin = typeof req.origin === "string" && req.origin.length > 0;
  const allowed = authMode.allowedOrigins ?? [];
  const originOk = hasOrigin
    ? allowed.length > 0
      ? isOriginInAllowlist(allowed, req.origin as string)
      : isAllowedOrigin(req.origin, req.host)
    : null;

  let token: string | null = null;
  try {
    const u = new URL(req.url, "http://localhost");
    token = u.searchParams.get("token");
  } catch {
    /* битый url — токен не извлечён */
  }

  if (hasOrigin && !originOk) {
    // Origin — пользовательская строка; вычищаем управляющие символы и режем (WP-R1b).
    return { ok: false, status: 403, reason: `Origin «${sanitizeReasonPart(req.origin as string)}» не в allowlist` };
  }
  if (authMode.required) {
    if (!tokenMatches(token, authMode.token)) {
      return { ok: false, status: 401, reason: "WS: требуется токен (?token=***" };
    }
  }
  return { ok: true };
}

// ─── REST middleware + bootstrap ─────────────────────────────────────────────

/** Путь bootstrap — единственное /api-исключение из X-Token проверки. */
export const BOOTSTRAP_PATH = "/api/auth/bootstrap";

/**
 * Middleware для всех /api/*: Origin-check (если Origin есть) + X-Token в режиме auth.
 * Монтируется ДО остальных роутеров. Bootstrap исключён из токена (свой loopback-check).
 */
export function createAuthMiddleware(authMode: AuthMode) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.path.startsWith("/api")) {
      next();
      return;
    }
    const origin = req.headers.origin;
    // WP-R1b: непустой allowlist → строгая проверка; иначе прежняя Host-эвристика.
    // Origin-less запросы (curl/скрипты) проходят по текущей логике — их прикрывает токен.
    const allowed = authMode.allowedOrigins ?? [];
    const originOk =
      allowed.length > 0
        ? typeof origin === "string" && isOriginInAllowlist(allowed, origin)
        : isAllowedOrigin(origin, req.headers.host);
    if (typeof origin === "string" && origin.length > 0 && !originOk) {
      res.status(403).json(validationError(`Origin «${origin.slice(0, 120)}» не в allowlist`));
      return;
    }
    if (authMode.required && req.path !== BOOTSTRAP_PATH) {
      const header = req.headers["x-token"];
      const token = Array.isArray(header) ? header[0] : header;
      if (!tokenMatches(token, authMode.token)) {
        res.status(401).json(validationError("Требуется заголовок X-Token"));
        return;
      }
    }
    next();
  };
}

/**
 * GET /api/auth/bootstrap — выдача токена web-клиенту.
 * Отвечает только loopback-клиентам (remoteAddress) при допустимом Origin.
 * Не-loopback remote: только ручной bootstrap `?token=*** совпал с config.json.
 *
 * WP-R1b (DNS-rebinding): при непустом allowedOrigins токен отдаётся только если
 * Host или Origin запроса ∈ allowlist. Rebinding-запрос приходит с remoteAddress=
 * 127.0.0.1 и подделанным Host (attacker.com:3000) — без проверки Host он получил
 * бы боевой токен; чужой Host/Origin → 403 без токена.
 */
export function createBootstrapHandler(authMode: AuthMode) {
  return (req: Request, res: Response): void => {
    const origin = req.headers.origin;
    const allowed = authMode.allowedOrigins ?? [];
    if (allowed.length > 0) {
      // Строгий allowlist: Host или Origin обязан быть в списке (Host — primary-защита
      // от rebinding'а без Origin-заголовка; Origin покрывает vite-proxy-сценарий,
      // где прокси проставляет changeOrigin и Host отличается от origin страницы).
      const originOk = typeof origin === "string" && isOriginInAllowlist(allowed, origin);
      const hostOk = isHostInAllowlist(allowed, req.headers.host);
      if (!originOk && !hostOk) {
        res.status(403).json(validationError("Bootstrap: Host/Origin запроса не из allowedOrigins"));
        return;
      }
    } else if (typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin, req.headers.host)) {
      res.status(403).json(validationError("Origin не в allowlist"));
      return;
    }
    if (isLoopbackRemote(req.socket.remoteAddress)) {
      // Режим «auth выключен» → токен не нужен, клиент идёт без него.
      res.json({ token: authMode.token });
      return;
    }
    // Не-loopback: Handshake по заранее переданному токену (query),constant-time сверка.
    const supplied = typeof req.query.token === "string" ? req.query.token : "";
    if (supplied && tokenMatches(supplied, authMode.token)) {
      res.json({ token: authMode.token });
      return;
    }
    res.status(401).json(validationError("Bootstrap доступен только loopback-клиенту или по ?token="));
  };
}