import { describe, it, expect } from "vitest";
import http from "node:http";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  resolveAuthMode,
  tokenMatches,
  isAllowedOrigin,
  isLoopbackRemote,
  evaluateWsUpgrade,
  createAuthMiddleware,
  createBootstrapHandler,
} from "../src/auth";
import { isLoopbackBindHost, DEFAULT_BIND_HOST } from "../src/bind-host";

// Тестовые «секретные» строки — намеренно longe-tail имена (не маскируются
// секрет-фильтрами редактора и явно тестовые).
const SERVER_SECRET = "alpha-server-secret-123";
const OTHER_SECRET = "beta-server-secret-456";
const WRONG_GUESS = "gamma-wrong-guess-x";

describe("isLoopbackBindHost / resolveBindHost", () => {
  it("loopback: 127.0.0.1, localhost, ::1 (+ регистр/пробелы)", () => {
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost(DEFAULT_BIND_HOST)).toBe(true);
    expect(isLoopbackBindHost("localhost")).toBe(true);
    expect(isLoopbackBindHost("::1")).toBe(true);
    expect(isLoopbackBindHost(" LOCALHOST ")).toBe(true);
  });

  it("non-loopback: LAN/wildcard", () => {
    expect(isLoopbackBindHost("0.0.0.0")).toBe(false);
    expect(isLoopbackBindHost("192.168.1.5")).toBe(false);
    expect(isLoopbackBindHost("127.0.0.2")).toBe(false); // «почти loopback» — не loopback-bind
  });
});

describe("resolveAuthMode — режимы auth", () => {
  it("режим 1: нет токена + loopback → auth выключен (нулевое трение)", () => {
    const r = resolveAuthMode({}, "127.0.0.1");
    expect(r.fatalError).toBeNull();
    expect(r.mode.required).toBe(false);
    expect(r.mode.token).toBeNull();
  });

  it("режим 2: токен задан (в т.ч. при loopback) → обязателен, trim применяется", () => {
    const r = resolveAuthMode({ authToken: `  ${SERVER_SECRET}  ` }, "127.0.0.1");
    expect(r.fatalError).toBeNull();
    expect(r.mode.required).toBe(true);
    expect(r.mode.token).toBe(SERVER_SECRET);
  });

  it("режим 3: bind≠loopback без токена → fatal (fail-fast, без сюрприз-генерации)", () => {
    for (const host of ["0.0.0.0", "192.168.1.5", "example.com"]) {
      const r = resolveAuthMode({}, host);
      expect(r.fatalError).toContain(host);
      expect(r.fatalError).toContain("authToken");
    }
    // пустой/пробельный токен == отсутствие при non-loopback bind
    expect(resolveAuthMode({ authToken: "" }, "0.0.0.0").fatalError).not.toBeNull();
    expect(resolveAuthMode({ authToken: "   " }, "0.0.0.0").fatalError).not.toBeNull();
  });

  it("любой непустой токен при bind≠loopback снимает fatal (длина проверяется на PUT)", () => {
    const r = resolveAuthMode({ authToken: "***" }, "0.0.0.0");
    expect(r.fatalError).toBeNull();
    expect(r.mode.required).toBe(true);
  });

  it("пустой/пробельный/нестроковый authToken == отсутствие токена при loopback", () => {
    expect(resolveAuthMode({ authToken: "" }, "127.0.0.1").mode.required).toBe(false);
    expect(resolveAuthMode({ authToken: "   " }, "127.0.0.1").mode.required).toBe(false);
    expect(resolveAuthMode({ authToken: 42 }, "127.0.0.1").mode.required).toBe(false);
  });
});

describe("tokenMatches — constant-time сравнение", () => {
  it("совпадение / несовпадение / edge-кейсы", () => {
    expect(tokenMatches("abc123", "abc123")).toBe(true);
    expect(tokenMatches("abc124", "abc123")).toBe(false);
    expect(tokenMatches("abc12", "abc123")).toBe(false); // короче
    expect(tokenMatches("abc12345", "abc123")).toBe(false); // длиннее
    expect(tokenMatches("", "abc123")).toBe(false);
    expect(tokenMatches(undefined, "abc123")).toBe(false);
    expect(tokenMatches("abc123", null)).toBe(false); // auth выключен → ничего не подходит
    expect(tokenMatches("abc123", "")).toBe(false);
  });
});

describe("isAllowedOrigin — allowlist Origin", () => {
  it("loopback-origins на любом порту (vite dev :5173 и прод)", () => {
    expect(isAllowedOrigin("http://localhost:5173", "localhost:3000")).toBe(true);
    expect(isAllowedOrigin("http://localhost:3000", "localhost:3000")).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:8080", "127.0.0.1:3000")).toBe(true);
    expect(isAllowedOrigin("http://[::1]:9999", "localhost:3000")).toBe(true);
    expect(isAllowedOrigin("https://localhost", "localhost:3000")).toBe(true);
  });

  it("origin == Host сервера (доступ по IP/имени из LAN)", () => {
    expect(isAllowedOrigin("http://192.168.1.5:3000", "192.168.1.5:3000")).toBe(true);
    expect(isAllowedOrigin("https://app.example.com", "app.example.com")).toBe(true);
  });

  it("чужие origin / мусор / отсутствующий → false", () => {
    expect(isAllowedOrigin("http://evil.com", "localhost:3000")).toBe(false);
    expect(isAllowedOrigin("http://localhost.evil.com:5173", "localhost:3000")).toBe(false);
    expect(isAllowedOrigin("not a url", "localhost:3000")).toBe(false);
    expect(isAllowedOrigin("ws://localhost:5173", "localhost:3000")).toBe(false); // Origin — http(s)
    expect(isAllowedOrigin(undefined, "localhost:3000")).toBe(false);
    expect(isAllowedOrigin("", "localhost:3000")).toBe(false);
  });
});

describe("isLoopbackRemote", () => {
  it("127.0.0.1 / ::1 / v4-mapped; чужие — false", () => {
    expect(isLoopbackRemote("127.0.0.1")).toBe(true);
    expect(isLoopbackRemote("::1")).toBe(true);
    expect(isLoopbackRemote("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemote("192.168.1.5")).toBe(false);
    expect(isLoopbackRemote(undefined)).toBe(false);
  });
});

describe("evaluateWsUpgrade — решение upgrade-хендлера /ws", () => {
  const off = { required: false, token: null };
  const on = { required: true, token: SERVER_SECRET };
  const base = { host: "localhost:3000", url: "/ws" };

  it("auth выключен: origin из allowlist или его нет → ok; чужой origin → 403", () => {
    expect(evaluateWsUpgrade({ ...base, origin: "http://localhost:5173" }, off).ok).toBe(true);
    expect(evaluateWsUpgrade(base, off).ok).toBe(true); // curl/native без Origin
    const bad = evaluateWsUpgrade({ ...base, origin: "http://evil.com" }, off);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(403);
  });

  it("auth включён: токен в query обязателен (Origin из localhost не заменяет токен)", () => {
    expect(evaluateWsUpgrade({ ...base, url: `/ws?token=${encodeURIComponent(SERVER_SECRET)}` }, on).ok).toBe(true);
    expect(
      evaluateWsUpgrade({ ...base, url: `/ws?token=${encodeURIComponent(SERVER_SECRET)}`, origin: "http://localhost:5173" }, on).ok,
    ).toBe(true);
    const noTok = evaluateWsUpgrade({ ...base, origin: "http://localhost:5173" }, on);
    expect(noTok.ok).toBe(false);
    if (!noTok.ok) expect(noTok.status).toBe(401);
    const wrongTok = evaluateWsUpgrade({ ...base, url: `/ws?token=${encodeURIComponent(WRONG_GUESS)}` }, on);
    expect(wrongTok.ok).toBe(false);
  });

  it("auth включён: чужой Origin отклоняется даже с правильным токеном", () => {
    const d = evaluateWsUpgrade(
      { ...base, url: `/ws?token=${encodeURIComponent(SERVER_SECRET)}`, origin: "http://evil.com" },
      on,
    );
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.status).toBe(403);
  });
});

describe("REST middleware + bootstrap (интеграционно)", () => {
  async function startApp(authRequired: boolean, token: string | null): Promise<{ server: Server; baseUrl: string }> {
    const app = express();
    const mode = { required: authRequired, token };
    app.use(createAuthMiddleware(mode));
    app.get("/api/thing", (_req, res) => res.json({ ok: true }));
    app.get("/api/auth/bootstrap", createBootstrapHandler(mode));
    app.get("/public", (_req, res) => res.json({ public: true })); // не /api — без проверок
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    return { server, baseUrl: `http://127.0.0.1:${port}` };
  }

  it("auth выключен: запросы проходят; чужой Origin → 403", async () => {
    const h = await startApp(false, null);
    try {
      const plain = await fetch(`${h.baseUrl}/api/thing`);
      expect(plain.status).toBe(200);
      const evil = await fetch(`${h.baseUrl}/api/thing`, { headers: { Origin: "http://evil.com" } });
      expect(evil.status).toBe(403);
      const viteOrigin = await fetch(`${h.baseUrl}/api/thing`, { headers: { Origin: "http://localhost:5173" } });
      expect(viteOrigin.status).toBe(200);
      const pub = await fetch(`${h.baseUrl}/public`, { headers: { Origin: "http://evil.com" } });
      expect(pub.status).toBe(200); // вне /api — не проверяем
    } finally {
      h.server.close();
    }
  });

  it("auth включён: без X-Token → 401, с неверным → 401, с верным → 200", async () => {
    const h = await startApp(true, SERVER_SECRET);
    try {
      const noTok = await fetch(`${h.baseUrl}/api/thing`);
      expect(noTok.status).toBe(401);
      const badTok = await fetch(`${h.baseUrl}/api/thing`, { headers: { "X-Token": WRONG_GUESS } });
      expect(badTok.status).toBe(401);
      const okTok = await fetch(`${h.baseUrl}/api/thing`, { headers: { "X-Token": SERVER_SECRET } });
      expect(okTok.status).toBe(200);
    } finally {
      h.server.close();
    }
  });

  it("bootstrap: loopback-клиент получает токен; auth-выключенный режим → { token: null }", async () => {
    const h = await startApp(true, OTHER_SECRET);
    try {
      const res = await fetch(`${h.baseUrl}/api/auth/bootstrap`); // сервер на 127.0.0.1
      expect(res.status).toBe(200);
      const body = (await res.json()) as { token?: string };
      expect(body.token).toBe(OTHER_SECRET);
    } finally {
      h.server.close();
    }

    const h2 = await startApp(false, null);
    try {
      const res = await fetch(`${h2.baseUrl}/api/auth/bootstrap`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ token: null });
    } finally {
      h2.server.close();
    }
  });

  it("bootstrap: evil Origin отбивается и в loopback-режиме", async () => {
    const h = await startApp(true, SERVER_SECRET);
    try {
      const res = await fetch(`${h.baseUrl}/api/auth/bootstrap`, { headers: { Origin: "http://evil.com" } });
      expect(res.status).toBe(403);
    } finally {
      h.server.close();
    }
  });

  it("bootstrap не-loopback remote: ?token=*** со сверкой по конфиг-токену (юнит-логика)", () => {
    // Прямой fetch с чужого адреса в юните не симулируем; проверяем ветку сверки:
    // supplied && tokenMatches(supplied, configToken) → выдача токена.
    expect(tokenMatches(SERVER_SECRET, OTHER_SECRET)).toBe(false);
    expect(tokenMatches(OTHER_SECRET, OTHER_SECRET)).toBe(true);
  });
});