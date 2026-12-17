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
 * - BOOTSTRAP (GET /api/auth/bootstrap): отдаёт токен только loopback-клиенту
 *   (remoteAddress 127.0.0.1/::1 [+ Origin из allowlist]). Чужая webpage прочесть ответ
 *   не сможет: cross-origin fetch без CORS-заголовков даёт нечитаемый response.
 *   Для не-loopback устройств (bind ≠ loopback) поддерживается ручной bootstrap:
 *   `GET /api/auth/bootstrap?token=*** токен сверяется с config.json.
 * - СРАВНЕНИЕ ТОКЕНОВ — constant-time (timingSafeEqual).
 *
 * ОГРАНИЧЕНИЯ: локальный процесс-злоумышленник на той же машине и DNS-rebinding
 * (см. ssrf-guard.ts) вне модели угроз этого слоя; CSRF-поверхность REST закрыта
 * Origin-check + нет CORS-заголовков + обязательный application/json на мутациях.
 */

import crypto from "node:crypto";
// eslint-disable-next-line

import type { Request, Response, NextFunction } from "express";
import { isLoopbackBindHost } from "./bind-host";
import { validationError } from "./error-types";

// ─── Режим auth ──────────────────────────────────────────────────────────────

export interface AuthMode {
  /** true → все /api/* и /ws требуют токен (X-Token / ?token=*** */
  required: boolean;
  /** Токен из config.json; null в режиме «auth выключен». */
  token: string | null;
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

// ─── Origin-allowlist ────────────────────────────────────────────────────────

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

function normalizeHostname(h: string): string {
  return h.toLowerCase().replace(/^\[|\]$/g, "");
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
 * Чистая функция решения для upgrade-хендлера /ws:
 * - Origin присутствует и не в allowlist → отклонить (обе линии защиты);
 * - режим с токеном: `?token=*** должен совпадать, иначе отклонить
 *   (Origin из localhost-страницы злоумышленника без токена — отклоняется);
 * - режим без токена: Origin отсутствует (curl/native) — разрешено.
 */
export function evaluateWsUpgrade(req: WsUpgradeRequest, authMode: AuthMode): WsUpgradeDecision {
  const hasOrigin = typeof req.origin === "string" && req.origin.length > 0;
  const originOk = hasOrigin ? isAllowedOrigin(req.origin, req.host) : null;

  let token: string | null = null;
  try {
    const u = new URL(req.url, "http://localhost");
    token = u.searchParams.get("token");
  } catch {
    /* битый url — токен не извлечён */
  }

  if (hasOrigin && !originOk) {
    return { ok: false, status: 403, reason: `Origin «${req.origin}» не в allowlist` };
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
    if (typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin, req.headers.host)) {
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
 */
export function createBootstrapHandler(authMode: AuthMode) {
  return (req: Request, res: Response): void => {
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin, req.headers.host)) {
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