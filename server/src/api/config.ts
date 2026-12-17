import { Router } from "express";
import fs from "fs";
import type { AgentRunner } from "../runner";
import { validationError } from "../error-types";
import { sendInternalError } from "../api-error";
import { writeJsonAtomic } from "../utils";
import { validateProviderUrl } from "../ssrf-guard";

interface UpdateConfigBody {
  model?: string;
  port?: number;
  providers?: Record<string, { url?: string; apiKey?: string }>;
  maxHandoffs?: number;
  maxRecoveries?: number;
  stallTimeoutMs?: number;
  maxUploadSizeMb?: number;
  recoveryMode?: string;
  /** WP-B: shared-token для WS/REST (см. src/auth.ts). */
  authToken?: string;
}

/**
 * Маркер замаскированного API-ключа. GET /api/config отдаёт ключи только в виде "***",
 * а PUT при получении маркера (или пустого значения) сохраняет существующий ключ из config.json,
 * чтобы фронт (SettingsPage) мог отправить форму обратно, не затёрв реальные ключи.
 */
export const MASKED_API_KEY = "***";

interface ProviderCfg { url?: string; apiKey?: string; [k: string]: unknown }

/** Минимальная длина authToken (защита от "123" в качестве токена). */
const MIN_AUTH_TOKEN_LEN = 8;

/** Глубокая копия config с замаскированными apiKey/providers.apiKeys, legacy apiKeys и authToken (WP-B). */
export function maskApiKeys(cfg: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = { ...cfg };
  if (masked.providers && typeof masked.providers === "object") {
    const providers: Record<string, unknown> = {};
    for (const [id, p] of Object.entries(masked.providers as Record<string, unknown>)) {
      providers[id] = p && typeof p === "object"
        ? { ...(p as Record<string, unknown>), apiKey: (p as ProviderCfg).apiKey ? MASKED_API_KEY : "" }
        : p;
    }
    masked.providers = providers;
  }
  if (masked.apiKeys && typeof masked.apiKeys === "object") {
    const keys: Record<string, string> = {};
    for (const [id, key] of Object.entries(masked.apiKeys as Record<string, unknown>)) {
      keys[id] = key ? MASKED_API_KEY : "";
    }
    masked.apiKeys = keys;
  }
  // WP-B/C1: authToken маскируется так же, как apiKey — наружу только "***".
  if (typeof masked.authToken === "string" && masked.authToken.length > 0) {
    masked.authToken = MASKED_API_KEY;
  }
  return masked;
}

/**
 * Merge incoming providers с существующими: замаскированный ("***") или пустой apiKey
 * означает «оставь текущий ключ», любое другое значение — «замени ключ».
 */
export function mergeProviders(
  incoming: Record<string, ProviderCfg>,
  existing: Record<string, ProviderCfg>,
): Record<string, ProviderCfg> {
  const merged: Record<string, ProviderCfg> = {};
  for (const [id, p] of Object.entries(incoming)) {
    const cur = existing[id];
    const sent = typeof p?.apiKey === "string" ? p.apiKey : "";
    const keepExisting = sent === MASKED_API_KEY || sent === "";
    const apiKey = keepExisting ? cur?.apiKey ?? "" : sent;
    merged[id] = { ...p, apiKey };
  }
  return merged;
}

/** Целое в диапазоне [min, max] либо null. */
function intInRange(v: unknown, min: number, max: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/**
 * WP-B/M5: валидация числовых/enum значений PUT /api/config. Раньше поля писались
 * «как пришло» (:96-99): port:-1, строка там, где число — всё ложилось в config.json.
 * Возвращает карту field → ошибка (пустая = всё ок).
 */
export function validateConfigValues(body: UpdateConfigBody): Record<string, string> {
  const errors: Record<string, string> = {};
  const check = <T>(field: string, value: T, predicate: (v: T) => boolean, message: string) => {
    if (value !== undefined && !predicate(value)) errors[field] = message;
  };
  check("port", body.port, (v) => intInRange(v, 1, 65535) !== null, "port: целое число 1–65535");
  check("maxHandoffs", body.maxHandoffs, (v) => intInRange(v, 0, Number.MAX_SAFE_INTEGER) !== null, "maxHandoffs: целое >= 0");
  check("maxRecoveries", body.maxRecoveries, (v) => intInRange(v, 0, Number.MAX_SAFE_INTEGER) !== null, "maxRecoveries: целое >= 0");
  check("stallTimeoutMs", body.stallTimeoutMs, (v) => typeof v === "number" && Number.isFinite(v) && v > 0, "stallTimeoutMs: число > 0");
  check("maxUploadSizeMb", body.maxUploadSizeMb, (v) => typeof v === "number" && Number.isFinite(v) && v > 0, "maxUploadSizeMb: число > 0");
  check("recoveryMode", body.recoveryMode, (v) => v === "orchestrator_check" || v === "router_agent", 'recoveryMode: "orchestrator_check" | "router_agent"');
  check("model", body.model, (v) => typeof v === "string", "model: строка");
  return errors;
}

export function createConfigRouter(runner: AgentRunner, configPath: string, modelsCache: Record<string, { models: string[]; fetchedAt: number }>, syncAuthKeys: () => void) {
  const router = Router();

  // Получить конфигурацию (API-ключи и authToken маскируются — наружу уходит только "***")
  router.get("/api/config", (_req, res) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
      res.json(maskApiKeys(cfg));
    } catch {
      res.json({});
    }
  });

  // Обновить конфигурацию.
  // WP-B/M5: валидация значений → 400; WP-B/kling#5: SSRF-проверка url провайдеров → 400;
  // WP-B/kling#7: атомарная запись config.json (tmp+rename).
  router.put("/api/config", async (req, res) => {
    let current: Record<string, unknown>;
    try {
      current = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    } catch (e) {
      // WP-R3d (N10): internals (String(e) с путём/errno) — только в лог; клиенту без деталей.
      sendInternalError(res, "config.json повреждён или недоступен для чтения", e, { method: req.method, url: req.originalUrl });
      return;
    }
    const body = req.body as unknown as UpdateConfigBody;

    // 1. Валидация значений (port/maxHandoffs/…/recoveryMode).
    const fieldErrors = validateConfigValues(body);
    if (Object.keys(fieldErrors).length > 0) {
      res.status(400).json(validationError("Некорректные значения конфигурации", fieldErrors));
      return;
    }

    // 2. authToken (WP-B): "***"/absent → оставить текущий; "" → очистить; строка → валидировать.
    if (body.authToken !== undefined && body.authToken !== MASKED_API_KEY) {
      const t = body.authToken.trim();
      if (t.length === 0) {
        delete current.authToken;
      } else if (t.length < MIN_AUTH_TOKEN_LEN) {
        res.status(400).json(validationError(`authToken: минимум ${MIN_AUTH_TOKEN_LEN} символов`));
        return;
      } else {
        current.authToken = t;
      }
    }

    // 3. Providers: merge ключей + SSRF-валидация каждого url.
    //    Unchanged-url skip: если url провайдера не изменился — уже проверен ранее,
    //    повторный DNS-resolve только замедляет PUT (.local-имена на macOS ~5с).
    if (body.providers !== undefined) {
      const existing = (current.providers ?? {}) as Record<string, ProviderCfg>;
      const merged = mergeProviders(body.providers, existing);
      for (const [id, p] of Object.entries(merged)) {
        const url = typeof p?.url === "string" ? p.url.trim() : "";
        if (url === "") continue; // пустой url — как и раньше, инертен
        const prevUrl = typeof existing[id]?.url === "string" ? existing[id]!.url!.trim() : null;
        if (prevUrl !== null && prevUrl === url) continue; // без изменений — не перепроверяем
        const verdict = await validateProviderUrl(url);
        if (!verdict.ok) {
          res.status(400).json(validationError(`Провайдер «${id}»: некорректный url`, { url: url.slice(0, 200), reason: verdict.reason }));
          return;
        }
      }
      current.providers = merged;
      delete current.apiKeys;
    }

    if (body.model !== undefined) current.model = body.model;
    if (body.port !== undefined) current.port = body.port;
    if (body.maxHandoffs !== undefined) current.maxHandoffs = body.maxHandoffs;
    if (body.maxRecoveries !== undefined) current.maxRecoveries = body.maxRecoveries;
    if (body.stallTimeoutMs !== undefined) current.stallTimeoutMs = body.stallTimeoutMs;
    if (body.maxUploadSizeMb !== undefined) current.maxUploadSizeMb = body.maxUploadSizeMb;
    if (body.recoveryMode !== undefined) current.recoveryMode = body.recoveryMode;

    try {
      writeJsonAtomic(configPath, current);
      runner.updateSystemConfig();
      syncAuthKeys();
    } catch (e) {
      // WP-R3d (N10): internals записи — только в лог; клиенту generic-сообщение.
      sendInternalError(res, "Не удалось записать config.json", e, { method: req.method, url: req.originalUrl });
      return;
    }

    if (body.providers) {
      for (const key of Object.keys(modelsCache)) delete modelsCache[key];
    }

    res.json({ ok: true });
  });

  return router;
}