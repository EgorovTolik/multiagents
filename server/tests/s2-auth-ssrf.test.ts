/**
 * Wave S2 «auth fail-closed + SSRF-парсинг» — тесты итерации #3.
 *
 * Покрытие:
 * - R2/RFC 6052: нормализация хвоста ::ffff:<tail> любой каноничной длины
 *   (live-обход [::ffff:0:a9fe:a9fe] закрыт), неканоничные формы → fail-closed;
 * - R3/#7: hex-mapped loopback (::ffff:7f00:1 → 127.0.0.1) РАЗРЕШЁН (политика D2);
 * - #1/#2/R4/D-S2: resolveAllowedOrigins матрица источников (битый/[]/env/валидный)
 *   + строгий loopback-only режим у consumers (evaluateWsUpgrade / middleware / bootstrap);
 * - R5: express.json после auth — unauthenticated POST не парсится (401 раньше лимита);
 * - R6: reason-строки без плейсхолдеров; #32 — санитизация origin в WS reason-line;
 * - iter4 #1: одногрупповой ::ffff:<tail> > 0xff — fail-closed (live fail-open закрыт,
 *   проверено НА УРОВНЕ validateProviderUrl, не только isBlockedIp);
 * - iter4 A/S1: политика ::/96 — v6-литералы с «::»-префиксом (кроме ::1) блокируются;
 * - iter4 #14: auth.allowedOrigins: null — «задан но битый» → strictLoopback.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { isBlockedIp, validateProviderUrl } from "../src/ssrf-guard";
import {
  resolveAllowedOrigins,
  evaluateWsUpgrade,
  createAuthMiddleware,
  createBootstrapHandler,
  sanitizeReasonPart,
  type AuthMode,
} from "../src/auth";

const TOKEN = "***";

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── R2/R3: SSRF-форма-таблица ::ffff:<tail> ────────────────────────────────

describe("SSRF hex-mapped формы (Wave S2 R2/R3)", () => {
  const blockedCases: Array<[string, string]> = [
    ["::ffff:a9fe:a9fe", "канонический metadata 169.254.169.254 (прежнее закрытие)"],
    ["[::ffff:a9fe:a9fe]", "в скобках (вид из hostname URL)"],
    ["::ffff:0:a9fe:a9fe", "leading-zero padding (live-обход зонда — должен быть закрыт)"],
    ["[::ffff:0:a9fe:a9fe]", "то же в скобках"],
    ["::ffff:0:0:a9fe:a9fe", "двойной padding → тот же v4"],
    ["::ffff:1:a9fe:a9fe", "лишний ненулевой байт → неканоничная форма (fail-closed)"],
    ["::ffff:0a00:0001", "hex-mapped 10.0.0.1 (прежнее закрытие)"],
    ["::ffff:c0a8:0101", "hex-mapped 192.168.1.1 (прежнее закрытие)"],
    ["::FFFF:A9FE:A9FE", "верхний регистр"],
    ["::ffff:a9fe", "одна группа → 0.0.0.a9fe (блок 0/8)"],
    ["::ffff:0:0:0:0", "весь хвост нулевой → неканонично"],
    ["::ffff:999.1.1.1", "dotted с битым октетом → suspicious"],
  ];
  for (const [ip, label] of blockedCases) {
    it(`${ip} → BLOCKED (${label})`, () => {
      expect(isBlockedIp(ip)).toBe(true);
    });
  }

  const allowedCases: Array<[string, string]> = [
    ["::ffff:7f00:1", "hex-mapped loopback 127.0.0.1 — политика D2 (R3/#7)"],
    ["::ffff:7f00:0001", "то же с нулевым ведущим нулём группы"],
    ["::ffff:127.0.0.1", "dotted mapped loopback (R3: декодированный v4 проходит isLoopbackIp)"],
    ["::ffff:7f05:0505", "hex-mapped 127.5.5.5 (loopback /8 целиком)"],
    ["::ffff:0808:0808", "hex-mapped публичный 8.8.8.8 (прежняя регрессия)"],
    ["::ffff:0:0808:0808", "public через padding-форму"],
    ["::ffff:5db8:d822", "hex-mapped публичный 93.184.216.34"],
  ];
  for (const [ip, label] of allowedCases) {
    it(`${ip} → allowed (${label})`, () => {
      expect(isBlockedIp(ip)).toBe(false);
    });
  }
});

describe("validateProviderUrl — live-формы зондов + регрессии (Wave S2)", () => {
  it("http://[::ffff:0:a9fe:a9fe]/ — live-обход закрыт (был ok:true)", async () => {
    const v = await validateProviderUrl("http://[::ffff:0:a9fe:a9fe]/");
    expect(v.ok).toBe(false);
  });

  it("http://[::ffff:7f00:1]/ — mapped loopback РАЗРЕШЁН (был ложный отказ «private»)", async () => {
    const v = await validateProviderUrl("http://[::ffff:7f00:1]/");
    expect(v.ok).toBe(true);
    const dotted = await validateProviderUrl("http://[::ffff:127.0.0.1]/v1");
    expect(dotted.ok).toBe(true);
  });

  it("неканоничная форма → fail-closed отказ", async () => {
    const v = await validateProviderUrl("http://[::ffff:1:a9fe:a9fe]/");
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("SSRF");
  });

  it("прежние закрытые формы не сломаны: a9fe:a9fe, dotted metadata, 10.x", async () => {
    for (const url of [
      "http://[::ffff:a9fe:a9fe]/latest/meta-data",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:0a00:0001]:8080",
      "http://169.254.169.254/",
      "http://192.168.1.1:8080",
    ]) {
      const v = await validateProviderUrl(url);
      expect(v.ok, url).toBe(false);
      expect(v.reason, url).toContain("SSRF");
    }
  });

  it("TEST-NET-форма вне объёма: ::ffff:c000:201 (public по блок-листу) → ок", async () => {
    // 192.0.2.1 — documentation range, в блк-лист не входит; фиксируем текущую политику.
    expect((await validateProviderUrl("http://[::ffff:c000:201]/")).ok).toBe(true);
  });

  it("регрессия mixed DNS / loopback-only домен (re-review D2)", async () => {
    const mixed = async () => [
      { address: "93.184.216.34" },
      { address: "192.168.1.10" },
    ];
    expect((await validateProviderUrl("http://prov.example.com", { lookup: mixed })).ok).toBe(false);
    const localOnly = async () => [{ address: "127.0.0.1" }];
    expect((await validateProviderUrl("http://mybox.local:44221/v1", { lookup: localOnly })).ok).toBe(true);
    // mapped-loopback из DNS — тоже allowed (единый путь декодирования)
    const mappedLoop = async () => [{ address: "::ffff:127.0.0.1" }];
    expect((await validateProviderUrl("http://dual.test", { lookup: mappedLoop })).ok).toBe(true);
  });
});

// ─── iter4 #1: live fail-open [::ffff:X] с tail > 0xff (уровень URL!) ───────

describe("iter4 #1 — decodeMappedIPv4 tail > 0xff (fail-closed на уровне validateProviderUrl)", () => {
  // До фикса: «0.0.0.<43518>» = невалидный октет → isLoopbackIp/isBlockedIp оба
  // падали в «прочие v6» → ALLOWED. Direct isBlockedIp подстраховкой спасал лишь
  // на прямом вызове — URL-путь её обходил; закрыто suspicious-декодом + defense-in-depth.
  it("http://[::ffff:a9fe]/v1/models → BLOCKED (был ok:true, live fail-open)", async () => {
    const v = await validateProviderUrl("http://[::ffff:a9fe]/v1/models", { timeoutMs: 300 });
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("SSRF");
  });

  it("http://[::ffff:ffff]/ и http://[::ffff:100]/ → BLOCKED", async () => {
    for (const url of ["http://[::ffff:ffff]/", "http://[::ffff:100]/"]) {
      const v = await validateProviderUrl(url, { timeoutMs: 300 });
      expect(v.ok, url).toBe(false);
    }
  });

  it("регрессии: mapped-loopback разрешён, private/blocked по-прежнему блокируются", async () => {
    const loop = await validateProviderUrl("http://[::ffff:7f00:1]/", { timeoutMs: 300 });
    expect(loop.ok).toBe(true); // 127.0.0.1 — политика D2
    for (const url of [
      "http://[::ffff:0:a9fe:a9fe]/",
      "http://[::ffff:c0a8:1]/", // 192.168.0.1 — private
    ]) {
      const v = await validateProviderUrl(url, { timeoutMs: 300 });
      expect(v.ok, url).toBe(false);
    }
    // Легитимный одногрупповой tail ≤ 0xff (0.0.0.X) — прежний путь 0/8-блока не сломан.
    const small = await validateProviderUrl("http://[::ffff:ff]/", { timeoutMs: 300 });
    expect(small.ok).toBe(false); // 0.0.0.255 → blocked 0/8
  });
});

// ─── iter4 A/S1: политика ::/96 ──────────────────────────────────────────────

describe("iter4 A/S1 — ::/96 (v6-литералы с «::»-префиксом, кроме ::1)", () => {
  it("::a9fe:a9fe → BLOCKED (bare ::/96; был ALLOWED)", () => {
    expect(isBlockedIp("::a9fe:a9fe")).toBe(true);
  });

  it(":: (unspecified) и ::2 — блокируются; ::1 / 0:0:0:0:0:0:0:1 — разрешены", () => {
    expect(isBlockedIp("::")).toBe(true);
    expect(isBlockedIp("::2")).toBe(true);
    expect(isBlockedIp("::1")).toBe(false); // loopback — политика D2
    expect(isBlockedIp("0:0:0:0:0:0:0:1")).toBe(false);
  });

  it("DNS-путь: резолв в ::a9fe:a9fe → host отклонён (тот же isBlockedIp)", async () => {
    const evilLookup = async () => [{ address: "::a9fe:a9fe" }];
    const v = await validateProviderUrl("http://ssrf.local/", { lookup: evilLookup, timeoutMs: 300 });
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("SSRF");
  });

  it("регрессия mapped-форм без изменений: ::ffff:a9fe:a9e/::ffff:7f00:1/публичные", () => {
    // Семантика декодера НЕ задета ::/96-веткой (mapped обрабатывается РАНЬШЕ).
    expect(isBlockedIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isBlockedIp("::ffff:7f00:1")).toBe(false); // loopback allow
    expect(isBlockedIp("::ffff:5db8:d822")).toBe(false); // public 93.184.216.34
    // NAT64 64:ff9b::/32 не начинается с «::» — вне ::/96-блока (см. шапку guard'а).
    expect(isBlockedIp("64:ff9b::a9fe:a9fe")).toBe(false);
  });
});

// ─── #1/#2/R4: resolveAllowedOrigins матрица источников (D-S2) ──────────────

describe("resolveAllowedOrigins — fail-closed матрица (Wave S2)", () => {
  it("все entries битые → warn + strictLoopback (не тихий откат на эвристику)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = resolveAllowedOrigins({ allowedOrigins: ["localhost:5173", "not a url"] });
    expect(res.origins).toEqual([]);
    expect(res.strictLoopback).toBe(true);
    // loud warn про 0 распарсенных; host:port-запись без схемы — warn-пропуск (эвристик нет)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("fail-closed loopback-only"));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("localhost:5173"));
  });

  it("явный [] → env consulted (расхождение с doc-comment исправлено)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const withEnv = resolveAllowedOrigins({ allowedOrigins: [] }, "http://from-env.test");
    expect(withEnv.origins).toEqual(["http://from-env.test"]);
    expect(withEnv.strictLoopback).toBe(false);
    // [] + пустой env → источник задан, но 0 распарсено → strict
    const noEnv = resolveAllowedOrigins({ allowedOrigins: [] });
    expect(noEnv).toEqual({ origins: [], strictLoopback: true });
    expect(console.warn).toHaveBeenCalled();
  });

  it("битый env при пустом конфиге → warn + strict", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = resolveAllowedOrigins({}, "not an url, also-bad");
    expect(res.origins).toEqual([]);
    expect(res.strictLoopback).toBe(true);
  });

  it("невалидный тип источника (число) → битый источник → strict", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveAllowedOrigins({ allowedOrigins: 42 })).toEqual({ origins: [], strictLoopback: true });
  });

  it("auth-секция перекрывает корневую даже будучи пустой (первый заданный источник)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = resolveAllowedOrigins({ auth: { allowedOrigins: [] }, allowedOrigins: ["http://root.test"] });
    expect(res.strictLoopback).toBe(true); // root не participates — секция «задана»
  });

  it("валидный массив → как раньше: origins, strict=false; env игнорируется", () => {
    const res = resolveAllowedOrigins(
      { auth: { allowedOrigins: ["http://localhost:5173"] } },
      "http://ignored-env.test",
    );
    expect(res.origins).toEqual(["http://localhost:5173"]);
    expect(res.strictLoopback).toBe(false);
  });

  it("iter4 #14: auth.allowedOrigins: null — «задан но битый» → strictLoopback (root не участвует)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // nested !== undefined → секция auth.* считается ЗАДАННОЙ: root-источник перекрывается,
    // env пуст → 0 распарсено → fail-closed.
    const res = resolveAllowedOrigins({ auth: { allowedOrigins: null }, allowedOrigins: ["http://root.test"] });
    expect(res.origins).toEqual([]);
    expect(res.strictLoopback).toBe(true);
  });

  it("ничего задано → эвристика (strict=false), без warn", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveAllowedOrigins({})).toEqual({ origins: [], strictLoopback: false });
    expect(spy).not.toHaveBeenCalled();
  });
});

// ─── Consumers в strict-loopback режиме (D-S2) ──────────────────────────────

describe("strictLoopback у consumers", () => {
  const strict: AuthMode = { required: false, token: null, strictLoopback: true };

  it("evaluateWsUpgrade: loopback origin ок; чужой (включая rebinding-пару origin==Host) — 403", () => {
    expect(evaluateWsUpgrade({ host: "localhost:3000", url: "/ws", origin: "http://localhost:5173" }, strict).ok).toBe(true);
    expect(evaluateWsUpgrade({ host: "localhost:3000", url: "/ws", origin: "http://127.0.0.1:9999" }, strict).ok).toBe(true);
    // Ключевой кейс: Host-эвристика отключена — origin==http(s)://Host больше не спасает.
    const rebound = evaluateWsUpgrade({ host: "attacker.com:3000", url: "/ws", origin: "http://attacker.com:3000" }, strict);
    expect(rebound.ok).toBe(false);
    if (!rebound.ok) expect(rebound.status).toBe(403);
    // Origin-less (curl/native) — по-прежнему проходит.
    expect(evaluateWsUpgrade({ host: "attacker.com:3000", url: "/ws" }, strict).ok).toBe(true);
  });

  function startApp(mode: AuthMode): Promise<{ server: Server; port: number }> {
    const app = express();
    app.use(createAuthMiddleware(mode));
    app.get("/api/thing", (_req, res) => res.json({ ok: true }));
    app.get("/api/auth/bootstrap", createBootstrapHandler(mode));
    const server = http.createServer(app);
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve({ server, port: (server.address() as AddressInfo).port });
      });
    });
  }

  function rawRequest(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("middleware: loopback origin → 200; чужой и rebinding-пара → 403; origin-less → 200", async () => {
    const h = await startApp(strict);
    try {
      const okReq = await fetch(`http://127.0.0.1:${h.port}/api/thing`, { headers: { Origin: "http://localhost:5173" } });
      expect(okReq.status).toBe(200);
      const evil = await fetch(`http://127.0.0.1:${h.port}/api/thing`, { headers: { Origin: "http://evil.com" } });
      expect(evil.status).toBe(403);
      // Rebinding-пара: Host==Origin==127.0.0.1:port — эвристика origin==Host отключена?
      // Origin loopback-hostname разрешён strict-режимом явным списком loopback — но
      // страница атакующего шлёт СВОЙ origin (attacker.com), что уже отклонено выше.
      const rebound = await rawRequest(h.port, "/api/thing", {
        Host: `attacker.com:${h.port}`,
        Origin: `http://attacker.com:${h.port}`,
      });
      expect(rebound.status).toBe(403);
      const noOrigin = await fetch(`http://127.0.0.1:${h.port}/api/thing`);
      expect(noOrigin.status).toBe(200);
    } finally {
      h.server.close();
    }
  });

  it("bootstrap: подделанный Host → 403; loopback Host → токен", async () => {
    const mode: AuthMode = { required: true, token: TOKEN, strictLoopback: true };
    const h = await startApp(mode);
    try {
      const forged = await rawRequest(h.port, "/api/auth/bootstrap", { Host: `attacker.com:${h.port}` });
      expect(forged.status).toBe(403);
      expect(forged.body).not.toContain(TOKEN);
      const legit = await rawRequest(h.port, "/api/auth/bootstrap", { Host: `localhost:${h.port}` });
      expect(legit.status).toBe(200);
      expect(legit.body).toContain(TOKEN);
    } finally {
      h.server.close();
    }
  });
});

// ─── R5: express.json ПОСЛЕ auth ────────────────────────────────────────────

describe("R5 — порядок body-parser/auth (unauthenticated не парсится)", () => {
  it("POST с body больше лимита без токена → 401 (auth раньше parser'а)", async () => {
    const mode: AuthMode = { required: true, token: TOKEN };
    const app = express();
    // Зеркальный порядок из index.ts: auth → json(limit) → роутер.
    app.use(createAuthMiddleware(mode));
    app.use(express.json({ limit: "10kb" }));
    app.put("/api/thing", (req, res) => res.json({ len: JSON.stringify(req.body).length }));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      // 20KB мусорного JSON-тела: если parser отработал бы первым — 413 (или 400).
      const big = "x".repeat(20 * 1024);
      const unauth = await fetch(`http://127.0.0.1:${port}/api/thing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: `{"a":"${big}"}`,
      });
      expect(unauth.status).toBe(401);
      // Аутентифицированный запрос с большим валидным телом парсится как раньше.
      const authed = await fetch(`http://127.0.0.1:${port}/api/thing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Token": TOKEN },
        body: `{"a":"${"y".repeat(5 * 1024)}"}`,
      });
      expect(authed.status).toBe(200);
      const parsed = (await authed.json()) as { len: number };
      expect(parsed.len).toBeGreaterThan(5 * 1024);
    } finally {
      server.close();
    }
  });
});

// ─── R6 nits: reason-строки + #32 санитизация ───────────────────────────────

describe("R6 — reason-строки без плейсхолдеров; #32 — санитизация origin", () => {
  it("reason «требуется токен» — читаемая формулировка, без ***", () => {
    const d = evaluateWsUpgrade({ host: "localhost:3000", url: "/ws" }, { required: true, token: TOKEN });
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.reason).not.toContain("***");
      expect(d.reason).toContain("token");
    }
  });

  it("#32: грязный Origin в reject-причине — чистый reason (WS)", () => {
    const dirty = `http://${"a".repeat(200)}\r\nInjected: 1`;
    const d = evaluateWsUpgrade(
      { host: "attacker.com:3000", url: "/ws", origin: dirty },
      { required: false, token: null, strictLoopback: true },
    );
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.reason).not.toContain("\r");
      expect(d.reason).not.toContain("\n");
      expect(d.reason).toBe(`Origin «${sanitizeReasonPart(dirty)}» не в allowlist`);
    }
  });
});