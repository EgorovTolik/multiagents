/**
 * WP-B/kling#5: SSRF-guard для URL-ов провайдеров (config.json providers.*.url).
 *
 * Уязвимость: сервер сам ходит на url провайдера с `Authorization: Bearer <apiKey>`
 * (PUT /api/config → providers.ts fetch /v1/models → pi SDK chat/completions).
 * Злоупотребивший PUT мог указать http://169.254.169.254/... (cloud metadata) или
 * внутренний адрес LAN — и получить ответ/утечку ключа.
 *
 * Политика:
 * - схема только http/https; credentials в url (user:pass@) запрещены;
 * - порт (если указан) — 1..65535;
 * - loopback (localhost/127.0.0.1/::1) — РАЗРЕШЁН (eac-mac-ai живёт на localhost:44221);
 * - заблокированы: private (10/8, 172.16/12, 192.168/16), link-local (169.254/16 —
 *   включая metadata 169.254.169.254), fc00::/7, fe80::/10, 0/8, multicast/reserved;
 *   публичные unicast-адреса — разрешены;
 * - DNS: имя резолвится при валидации; url разрешён, только если ВСЕ resolved-адреса
 *   allowed (allowed = loopback ИЛИ non-blocked), т.е. любой один blocked-
 *   non-loopback адрес отклоняет url — re-review D2 (единое правило).
 *   Нерезолвящееся имя пропускается (provider может появиться позже) — см. ограничение.
 *
 * ОГРАНИЧЕНИЯ (задокументированы осознанно):
 * - DNS-rebinding: проверка при PUT/fetch и реальный connect SDK — два разных
 *   resolver-вызова; домен, который «позеленел» на проверке и переехал на metadata IP,
 *   теоретически пройдёт. Полная защита = pin resolved IP у transport SDK (out of scope).
 * - Guard вызывается И наPUT-валидации И перед каждым fetch списка моделей.
 */

import { promises as dnsPromises } from "node:dns";

export interface SsrfVerdict {
  ok: boolean;
  /** Причина отказа (для 400 JSON), если ok === false. */
  reason?: string;
}

type LookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultLookup: LookupFn = (hostname) => dnsPromises.lookup(hostname, { all: true });

/** v4-октеты из строки "a.b.c.d" либо null. */
function parseIPv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

/**
 * WP-R1a (re-review): форма ::ffff:X:X (две 16-бит hex-группы, регистр любой) раскодируется
 * в dotted-quad. WHATWG URL нормализует [::ffff:169.254.169.254] → [::ffff:a9fe:a9fe],
 * поэтому dotted-regex её не ловит. Возвращает null, если строка не hex-mapped.
 */
function parseHexMappedIPv4(ip: string): [number, number, number, number] | null {
  // допускаем оборачивающие скобки — hostname вида [::ffff:X:X] из URL
  const m = /^\[?::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]?$/i.exec(ip);
  if (!m) return null;
  const g1 = parseInt(m[1], 16);
  const g2 = parseInt(m[2], 16);
  return [(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff];
}

/** Блок-лист диапазонов для v4-адреса (общий для literal и декодированного ::ffff:X:X). */
function blockedIPv4Range(v4: [number, number, number, number]): boolean {
  const [a, b] = v4;
  if (a === 0) return true; // 0/8 (включая 0.0.0.0)
  if (a === 10) return true; // 10/8 private
  if (a === 127) return true; // loopback (отдельно разрешён через isLoopbackIp до вызова)
  if (a === 169 && b === 254) return true; // link-local 169.254/16 (metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 private
  if (a === 192 && b === 168) return true; // 192.168/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a >= 224) return true; // multicast 224/4 + reserved 240/4
  return false; // публичный unicast
}

/** Loopback-проверка по IP (v4 127/8 и v6 ::1). */
export function isLoopbackIp(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return v4[0] === 127;
  const norm = ip.toLowerCase();
  return norm === "::1" || norm === "0:0:0:0:0:0:0:1";
}

/**
 * Заблокирован ли IP для исходящих запросов провайдеров (SSRF).
 * Разрешены только loopback и публичные unicast; всё остальное — блокируем.
 */
export function isBlockedIp(ip: string): boolean {
  // WP-R1a (re-review): две v4-mapped формы — dotted-quad (::ffff:a.b.c.d) и hex-группы
  // (::ffff:X:X, нормализованная WHATWG URL) — обе раскодируются и проверяются как v4.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const hexMapped = mapped ? null : parseHexMappedIPv4(ip.toLowerCase());
  const v4addr = mapped ? mapped[1] : ip;

  const v4 = parseIPv4(v4addr) ?? hexMapped;
  if (v4) {
    return blockedIPv4Range(v4);
  }

  // IPv6
  const norm = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopbackIp(norm)) return false; // ::1 — loopback, не «blocked»
  if (norm === "::") return true; // unspecified
  const firstGroup = norm.split("::")[0].split(":")[0];
  const head = parseInt(firstGroup || "0", 16);
  if (!Number.isNaN(head)) {
    if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((head & 0xfff0) === 0xfec0) return true; // fec0::/12 legacy site-local (RFC 3879)
  }
  // Остальные v6 (публичные 2000::/3 и т.п.) — разрешены.
  return false;
}

/** Loopback-хост в URL без DNS: localhost / 127.* / ::1. */
function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost") return true;
  const v4 = parseIPv4(h);
  if (v4) return v4[0] === 127;
  return isLoopbackIp(h);
}

export interface ProviderUrlValidation extends SsrfVerdict {
  /** Нормализованный url (без правок) при ok === true. */
  url?: string;
}

/**
 * Валидация url провайдера: схема/port/syntax + SSRF-блок-лист (синхронная часть),
 * затем DNS-resolve с проверкой всех адресов. lookup инжектируется в тестах.
 */
export interface SsrfValidateOptions {
  /** Резолвер хостов (инжектируется в тестах). */
  lookup?: LookupFn;
  /**
   * Таймаут DNS-resolve, мс. Истёк/ошибка/NXDOMAIN → url пропускается
   * (провайдер может появиться позже; .local-имена на macOS резолвятся ~5с —
   * без таймаута PUT /api/config висел бы). Дефолт 2500.
   */
  timeoutMs?: number;
}

export async function validateProviderUrl(
  rawUrl: unknown,
  opts: SsrfValidateOptions = {},
): Promise<ProviderUrlValidation> {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    return { ok: false, reason: "url провайдера должен быть непустой строкой" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: `некорректный url: ${rawUrl.slice(0, 100)}` };
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== "http:" && scheme !== "https:") {
    return { ok: false, reason: `схема url провайдера должна быть http/https, получено «${parsed.protocol}»` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials (user:pass) в url провайдера запрещены" };
  }
  // Порт: URL.port пуст, если стандартный/не задан; иначе — строка цифр.
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: `порт провайдера вне диапазона 1–65535: ${parsed.port}` };
    }
  }

  const hostname = parsed.hostname;
  if (!hostname) return { ok: false, reason: "пустой host в url провайдера" };

  // Literal-IP хост
  const v4 = parseIPv4(hostname);
  const v6ish = hostname.includes(":") || hostname.startsWith("[");
  if (v4 || v6ish) {
    const ip = v4 ? hostname : hostname.replace(/^\[|\]$/g, "");
    if (isLoopbackIp(ip)) return { ok: true, url: rawUrl.trim() };
    if (isBlockedIp(ip)) {
      return { ok: false, reason: `SSRF: адрес провайдера ${ip} — private/link-local/reserved` };
    }
    return { ok: true, url: rawUrl.trim() };
  }

  if (isLoopbackHostname(hostname)) return { ok: true, url: rawUrl.trim() };

  // Имя — резолвим (с таймаутом) и проверяем все адреса. Нерезолвящееся имя/таймаут
  // пропускаем (провайдер может появиться позже) — documented limitation.
  const lookup = opts.lookup ?? defaultLookup;
  const timeoutMs = opts.timeoutMs ?? 2500;
  type ResolveOutcome = "skip" | Array<{ address: string }>;
  const outcome: ResolveOutcome = await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve("skip"); }
    }, timeoutMs);
    timer.unref?.();
    lookup(hostname).then(
      (addrs) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(addrs); }
      },
      () => {
        // NXDOMAIN / resolver недоступен — не блокируем (documented limitation).
        if (!settled) { settled = true; clearTimeout(timer); resolve("skip"); }
      },
    );
  });
  // re-review D2: единое правило — url разрешён, только если ВСЕ resolved-адреса
  // allowed (allowed = loopback ИЛИ non-blocked); один blocked-non-loopback адрес отклоняет.
  // (Раньше было every-blocked: host с одним public + одним private проходил.)
  // Loopback--only домен (например *.local → 127.x) — по политике разрешён.
  const anyBlockedNonLoopback =
    outcome !== "skip" &&
    outcome.some((a) => isBlockedIp(a.address) && !isLoopbackIp(a.address));
  if (anyBlockedNonLoopback) {
    return { ok: false, reason: `SSRF: host «${hostname}» резолвится в приватные/link-local адреса` };
  }
  return { ok: true, url: rawUrl.trim() };
}