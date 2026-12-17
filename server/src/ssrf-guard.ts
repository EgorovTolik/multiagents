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
 * - loopback (localhost/127.0.0.1/::1) — РАЗРЕШЁН (eac-mac-ai живёт на localhost:44221),
 *   в т.ч. v4-mapped формы ::ffff:127.x (hex и dotted — декодируются перед проверкой);
 * - заблокированы: private (10/8, 172.16/12, 192.168/16), link-local (169.254/16 —
 *   включая metadata 169.254.169.254), fc00::/7, fe80::/10, 0/8, multicast/reserved;
 *   публичные unicast-адреса — разрешены; хвосты ::ffff:<tail> нормализуются (Wave S2
 *   R2): leading-zero padding отбрасывается, неканоничные формы — блокируются;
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
 * - ::/96 (iter4 A/S1): v6-литералы с «::»-префиксом (кроме ::1) блокируются —
 *   к ним относятся ::a9fe:a9fe, :: и прочие сжатые формы. Ограничение NAT64
 *   (64:ff9b::/32): префикс НЕ начинается с «::», поэтому NAT64-адреса вида
 *   64:ff9b::a9fe:a9fe в ::/96-блок не попадают и обрабатываются общей v6-веткой
 *   (публичный unicast → allowed). Если policy когда-нибудь потребует резать и NAT64
 *   (например, для инкапсуляции metadata внутри 64:ff9b::/32) — нужен отдельный
 *   диапазон-чек по head-группе 0x64ff9b; сейчас осознанно out of scope.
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
 * Декодирование ::ffff:<tail> (v4-mapped IPv6) в dotted-quad — единая точка для
 * block-ветки и loopback-проверки (Wave S2 R2/R3).
 *
 * Формы хвоста после `::ffff:` (1–4 hex-группы, регистр любой):
 * - ровно 2 группы → канонические 4 байта: ::ffff:a9fe:a9fe = 169.254.169.254;
 * - ведущие нулевые группы — padding нормализации, отбрасываются:
 *   ::ffff:0:a9fe:a9fe ≡ ::ffff:0:0:a9fe:a9fe ≡ ::ffff:a9fe:a9fe (live-зонд обхода закрыт);
 * - 1 группа → только младшие 16 бит: ::ffff:X = 0.0.0.X (естественно блокируется 0/8);
 *   tail > 0xff — неканоничная форма (iter4 #1, fail-closed);
 * - любая иная длина остатка (::ffff:1:a9fe:a9fe и т.п., лишние байты) →
 *   неканоничная/suspicious форма: вызывающая сторона обязана fail-closed (блокировать).
 * WHATWG URL нормализует [::ffff:169.254.169.254] → [::ffff:a9fe:a9fe], поэтому
 * dotted-regex её не ловит; скобки опустимы (hostname вида [::ffff:X:X]).
 */
type MappedDecode =
  | { kind: "none" }
  | { kind: "suspicious" }
  | { kind: "v4"; ip: string };

function decodeMappedIPv4(rawIp: string): MappedDecode {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, "");
  // Dotted-хвост: ::ffff:a.b.c.d
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip);
  if (dotted) {
    return parseIPv4(dotted[1]) ? { kind: "v4", ip: dotted[1] } : { kind: "suspicious" };
  }
  // Hex-хвост: 1–4 группы по 1–4 hex-цифры.
  const m = /^::ffff:([0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)$/.exec(ip);
  if (!m) return { kind: "none" };
  const groups = m[1].split(":").map((g) => parseInt(g, 16));
  let i = 0;
  while (i < groups.length && groups[i] === 0) i += 1; // отбрасываем leading-zero padding
  const rest = groups.slice(i);
  if (rest.length === 2) {
    const [g1, g2] = rest;
    return {
      kind: "v4",
      ip: `${(g1 >> 8) & 0xff}.${g1 & 0xff}.${(g2 >> 8) & 0xff}.${g2 & 0xff}`,
    };
  }
  if (rest.length === 1) {
    // ::ffff:X — только младшие 16 бит → v4 0.0.0.X (заблокируется диапазоном 0/8).
    // iter4 #1: tail > 0xff — неканоничная форма («0.0.0.43518» = невалидный октет,
    // раньше давал fail-open в URL-пути validateProviderUrl) → suspicious.
    if (rest[0] > 0xff) return { kind: "suspicious" };
    return { kind: "v4", ip: `0.0.0.${rest[0]}` };
  }
  // Лишние/неканоничные байты — fail-closed.
  return { kind: "suspicious" };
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
  // Wave S2 R2/R3: хвост ::ffff:<tail> ЛЮБОЙ каноничной длины декодируется в
  // dotted-quad и проходит единый путь: loopback (127/8) разрешён, иначе блок-лист.
  // ДескоДИРОВАННЫЙ v4 — та же семантика для hex- и dotted-mapped форм (dotted-regex
  // раньше не покрывала ::ffff:0:a9fe:a9fe — live-обход закрыт; hex-mapped 127.x
  // раньше ложно попадал в «blocked» — исправлено).
  const dec = decodeMappedIPv4(ip);
  if (dec.kind === "suspicious") return true; // неканоничная форма → fail-closed
  if (dec.kind === "v4") {
    const v4 = parseIPv4(dec.ip);
    if (!v4) return true; // недостижимо при валидном decode — подстраховка
    if (v4[0] === 127) return false; // mapped loopback — политика D2 (loopback allow)
    return blockedIPv4Range(v4);
  }

  // Обычный v4-литерал — прежний путь блок-листа.
  const directV4 = parseIPv4(ip);
  if (directV4) return blockedIPv4Range(directV4);

  // IPv6
  const norm = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopbackIp(norm)) return false; // ::1 — loopback, не «blocked»
  // iter4 A/S1: всё остальное с «::»-префиксом (::/96: ::a9fe:a9fe, :: и т.п.) — блокируем.
  // Mapped-формы ::ffff:<tail> декодируются выше и до этой ветки не доходят (семантика
  // не задета); NAT64 64:ff9b::/32 начинается не с «::» — см. шапку «ОГРАНИЧЕНИЯ».
  if (norm.startsWith("::")) return true;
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
    // Wave S2 R2/R3: ::ffff:<tail> декодируется ДО проверок; isLoopbackIp вызывается
    // на ДЕСКОДИРОВАННОМ v4 — hex-mapped ::ffff:7f00:1 (127.0.0.1) законный loopback,
    // а не «private» (политика D2: loopback allow). Неканоничные формы — fail-closed.
    const dec = decodeMappedIPv4(ip);
    if (dec.kind === "suspicious") {
      return { ok: false, reason: `SSRF: адрес провайдера ${ip} — неканоничная форма ::ffff: (fail-closed)` };
    }
    // iter4 #1 (defense-in-depth): декодированный v4 обязан быть валидным dotted-quad.
    // Раньше одногрупповой tail > 0xff порождал «0.0.0.<N>» с невалидным октетом →
    // isLoopbackIp/isBlockedIp оба падали в «прочие v6» → ALLOWED (live fail-open).
    if (dec.kind === "v4" && parseIPv4(dec.ip) === null) {
      return { ok: false, reason: `SSRF: адрес провайдера ${ip} — невалидный декодированный v4 (fail-closed)` };
    }
    const checkIp = dec.kind === "v4" ? dec.ip : ip;
    if (isLoopbackIp(checkIp)) return { ok: true, url: rawUrl.trim() };
    if (isBlockedIp(checkIp)) {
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