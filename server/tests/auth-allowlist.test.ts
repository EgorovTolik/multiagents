/**
 * WP-R1b: auth.allowedOrigins — закрытие DNS-rebinding.
 *
 * Дыра: origin, равный `http(s)://<Host>`, считался легитимным → rebinding-страница
 * (attacker.com → 127.0.0.1) шлёт Origin: http://attacker.com при Host: attacker.com:3000 —
 * совпадение есть, проверка проходила; в токен-режиме bootstrap ещё и отдавал боевой токен
 * loopback-клиенту (rebinding-запрос приходит с remoteAddress=127.0.0.1).
 * Непустой allowlist → строгая проверка Origin/Host + санитизация reason-line.
 */
import { describe, it, expect } from "vitest";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import {
  resolveAllowedOrigins,
  isOriginInAllowlist,
  sanitizeReasonPart,
  evaluateWsUpgrade,
  createAuthMiddleware,
  createBootstrapHandler,
  type AuthMode,
} from "../src/auth";

const TOKEN = "allowlist-test-token-xyz";

// ─── resolveAllowedOrigins ───────────────────────────────────────────────────

describe("resolveAllowedOrigins — конфиг + env matrix (Wave S2: origins + strictLoopback)", () => {
  it("секция auth.allowedOrigins (массив строк) → нормализованные origins", () => {
    const res = resolveAllowedOrigins({ auth: { allowedOrigins: ["http://localhost:5173", "https://app.example.com"] } });
    expect(res.origins).toEqual(["http://localhost:5173", "https://app.example.com"]);
    expect(res.strictLoopback).toBe(false);
  });

  it("корневой allowedOrigins — массив или comma-separated строка", () => {
    expect(resolveAllowedOrigins({ allowedOrigins: ["http://a.test:1", "http://b.test:2"] }).origins).toEqual([
      "http://a.test:1",
      "http://b.test:2",
    ]);
    expect(resolveAllowedOrigins({ allowedOrigins: "http://a.test:1, http://b.test:2" }).origins).toEqual([
      "http://a.test:1",
      "http://b.test:2",
    ]);
  });

  it("env MULTIAGENTS_ALLOWED_ORIGINS (comma-separated) — consulted при незаданном конфиге", () => {
    expect(resolveAllowedOrigins({}, "http://localhost:5173,https://x.test").origins).toEqual([
      "http://localhost:5173",
      "https://x.test",
    ]);
    // Конфиг приоритетнее env: env игнорируется, если из конфига что-то распарсилось.
    expect(
      resolveAllowedOrigins({ allowedOrigins: ["http://from-config.test"] }, "http://from-env.test").origins,
    ).toEqual(["http://from-config.test"]);
  });

  it("ничего не задано → [] + эвристика (strictLoopback=false, trade-off #30)", () => {
    expect(resolveAllowedOrigins({})).toEqual({ origins: [], strictLoopback: false });
    expect(resolveAllowedOrigins({ auth: {} }, "  ")).toEqual({ origins: [], strictLoopback: false });
    // Пустой env (blank) — не источник.
    expect(resolveAllowedOrigins({}, "")).toEqual({ origins: [], strictLoopback: false });
  });

  it("битые/non-http(s)-entry пропускаются; дедупликация после нормализации", () => {
    const res = resolveAllowedOrigins({
      allowedOrigins: [
        "http://localhost:5173/", // trailing slash → нормализуется
        "HTTP://LOCALHOST:5173", // регистр → тот же origin, дедуп
        "ws://evil.test", // не http(s) → пропуск + warn
        "not a url", // пропуск + warn
        "",
      ],
    });
    expect(res.origins).toEqual(["http://localhost:5173"]);
    expect(res.strictLoopback).toBe(false);
  });
});

describe("isOriginInAllowlist — строгое равенство (нормализованное)", () => {
  const list = ["http://localhost:5173"];
  it("listed origin проходит; чужой / Host-эвристика rebinding'а — нет", () => {
    expect(isOriginInAllowlist(list, "http://localhost:5173")).toBe(true);
    expect(isOriginInAllowlist(list, "http://localhost:3000")).toBe(false);
    // Ключевой кейс дыры: origin == http(s)://Host подделанного rebinding-хоста.
    expect(isOriginInAllowlist(list, "http://attacker.com:3000")).toBe(false);
    expect(isOriginInAllowlist(list, "mishmash")).toBe(false);
  });
});

// ─── evaluateWsUpgrade с allowlist ──────────────────────────────────────────

describe("evaluateWsUpgrade — allowlist непустой (WS)", () => {
  const base = { host: "attacker.com:3000", url: "/ws" };
  const withList: AuthMode = { required: false, token: null, allowedOrigins: ["http://localhost:5173"] };
  const withListAndToken: AuthMode = { required: true, token: TOKEN, allowedOrigins: ["http://localhost:5173"] };

  it("DNS-rebinding: origin==Host-эвристика больше НЕ спасает (была дыра)", () => {
    // rebinding-страница: Host=attacker.com:3000, Origin=http://attacker.com:3000 → совпадение по эвристике.
    expect(evaluateWsUpgrade({ ...base, origin: "http://attacker.com:3000" }, { required: false, token: null }).ok).toBe(true); // без allowlist — прежнее поведение (регресс-бейзлайн)
    const d = evaluateWsUpgrade({ ...base, origin: "http://attacker.com:3000" }, withList);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.status).toBe(403);
  });

  it("listed origin проходит; прочие отклоняются", () => {
    expect(evaluateWsUpgrade({ ...base, origin: "http://localhost:5173" }, withList).ok).toBe(true);
    expect(evaluateWsUpgrade({ ...base, origin: "http://evil.com" }, withList).ok).toBe(false);
    expect(evaluateWsUpgrade({ ...base, origin: "http://localhost:5174" }, withList).ok).toBe(false);
  });

  it("origin-less запрос (curl/native) — прежняя логика; токен по-прежнему обязателен в токен-режиме", () => {
    expect(evaluateWsUpgrade(base, withList).ok).toBe(true);
    const noTok = evaluateWsUpgrade(base, withListAndToken);
    expect(noTok.ok).toBe(false);
    if (!noTok.ok) expect(noTok.status).toBe(401);
    const okTok = evaluateWsUpgrade(
      { ...base, url: `/ws?token=${encodeURIComponent(TOKEN)}`, origin: "http://localhost:5173" },
      withListAndToken,
    );
    expect(okTok.ok).toBe(true);
  });

  it("пустой allowlist → эвристика (регрессия)", () => {
    const off = { required: false, token: null };
    expect(evaluateWsUpgrade({ host: "localhost:3000", url: "/ws", origin: "http://localhost:3000" }, off).ok).toBe(true);
    expect(evaluateWsUpgrade({ ...base, url: "/ws", origin: "http://localhost:5173" }, off).ok).toBe(true);
  });
});

// ─── Санитизация reason-line ────────────────────────────────────────────────

describe("sanitizeReasonPart / reason в reject-решении", () => {
  it("CR/LF и управляющие символы вычищены; обрезка до ~64 символов", () => {
    expect(sanitizeReasonPart("a\r\nX-Evil: 1")).toBe("aX-Evil: 1");
    expect(sanitizeReasonPart("\u0000\u001f ok \u007f")).toBe(" ok ");
    expect(sanitizeReasonPart("x".repeat(200))).toHaveLength(64);
  });

  it("длинный/грязный Origin в reject-причине — чистый reason", () => {
    const dirty = `http://${"a".repeat(200)}\r\nInjected: 1`;
    const d = evaluateWsUpgrade(
      { host: "localhost:3000", url: "/ws", origin: dirty },
      { required: false, token: null, allowedOrigins: ["http://localhost:5173"] },
    );
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.reason).not.toContain("\r");
      expect(d.reason).not.toContain("\n");
      // Origin-часть ограничена 64; Причина целиком (с обрамлением) остаётся компактной.
      expect(d.reason.length).toBeLessThanOrEqual(96);
    }
  });
});

// ─── REST middleware + bootstrap с allowlist (интеграционно) ────────────────

describe("REST middleware / bootstrap с allowedOrigins", () => {
  function startApp(mode: AuthMode): Promise<{ server: Server; baseUrl: string; port: number }> {
    const app = express();
    app.use(createAuthMiddleware(mode));
    app.get("/api/thing", (_req, res) => res.json({ ok: true }));
    app.get("/api/auth/bootstrap", createBootstrapHandler(mode));
    const server = http.createServer(app);
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port;
        resolve({ server, baseUrl: `http://127.0.0.1:${port}`, port });
      });
    });
  }

  /** Запрос с явным Host-заголовком (fetch запрещает переопределять Host — сырой http). */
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

  it("middleware: listed origin → 200; чужой (в т.ч. ==Host — rebinding) → 403", async () => {
    const mode: AuthMode = { required: false, token: null, allowedOrigins: ["http://localhost:5173"] };
    const h = await startApp(mode);
    try {
      const listed = await fetch(`${h.baseUrl}/api/thing`, { headers: { Origin: "http://localhost:5173" } });
      expect(listed.status).toBe(200);
      // Rebinding-пара: Host 127.0.0.1:<port>, Origin=http://127.0.0.1:<port> — по старой
      // эвристике origin==http(s)://Host прошёл бы; со строгим списком — 403.
      const rebound = await rawRequest(h.port, "/api/thing", { Host: `127.0.0.1:${h.port}`, Origin: `http://127.0.0.1:${h.port}` });
      expect(rebound.status).toBe(403);
      // Origin-less (curl) — прежняя логика проходит.
      const noOrigin = await fetch(`${h.baseUrl}/api/thing`);
      expect(noOrigin.status).toBe(200);
    } finally {
      h.server.close();
    }
  });

  it("bootstrap: чужой Host без токена (403), даже с loopback remoteAddress", async () => {
    const mode: AuthMode = { required: true, token: TOKEN, allowedOrigins: ["http://localhost:5173"] };
    const h = await startApp(mode);
    try {
      // Rebinding через адресную строку/нативный запрос: Origin нет, Host подделан.
      const rebound = await rawRequest(h.port, "/api/auth/bootstrap", { Host: `attacker.com:${h.port}` });
      expect(rebound.status).toBe(403);
      expect(rebound.body).not.toContain(TOKEN);
      // Legit-Host из allowlist → токен выдаётся (remoteAddress=127.0.0.1).
      const legit = await rawRequest(h.port, "/api/auth/bootstrap", { Host: "localhost:5173" });
      expect(legit.status).toBe(200);
      expect(legit.body).toContain(TOKEN);
    } finally {
      h.server.close();
    }
  });

  it("bootstrap: vite-proxy-сценарий — Host чужой, но Origin из allowlist → токен", async () => {
    const mode: AuthMode = { required: true, token: TOKEN, allowedOrigins: ["http://localhost:5173"] };
    const h = await startApp(mode);
    try {
      // Прокси проставил changeOrigin (Host != origin страницы), но Origin дошёл.
      const proxied = await rawRequest(h.port, "/api/auth/bootstrap", {
        Host: `127.0.0.1:${h.port}`,
        Origin: "http://localhost:5173",
      });
      expect(proxied.status).toBe(200);
      expect(proxied.body).toContain(TOKEN);
    } finally {
      h.server.close();
    }
  });

  it("пустой allowlist → прежнее поведение bootstrap (loopback remote получает токен)", async () => {
    const h = await startApp({ required: true, token: TOKEN, allowedOrigins: [] });
    try {
      const res = await fetch(`${h.baseUrl}/api/auth/bootstrap`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ token: TOKEN });
    } finally {
      h.server.close();
    }
  });
});