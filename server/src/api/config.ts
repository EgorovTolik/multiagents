import { Router } from "express";
import fs from "fs";
import type { AgentRunner } from "../runner";
import { toErrorObject } from "../error-types";

interface UpdateConfigBody {
  model?: string;
  port?: number;
  providers?: Record<string, { url?: string; apiKey?: string }>;
  maxHandoffs?: number;
  maxRecoveries?: number;
  stallTimeoutMs?: number;
  maxUploadSizeMb?: number;
  recoveryMode?: string;
}

/**
 * Маркер замаскированного API-ключа. GET /api/config отдаёт ключи только в виде "***",
 * а PUT при получении маркера (или пустого значения) сохраняет существующий ключ из config.json,
 * чтобы фронт (SettingsPage) мог отправить форму обратно, не затёрв реальные ключи.
 */
export const MASKED_API_KEY = "***";

interface ProviderCfg { url?: string; apiKey?: string; [k: string]: unknown }

/** Глубокая копия config с замаскированными apiKey/providers.apiKeys и legacy apiKeys. */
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

export function createConfigRouter(runner: AgentRunner, configPath: string, modelsCache: Record<string, { models: string[]; fetchedAt: number }>, syncAuthKeys: () => void) {
  const router = Router();

  // Получить конфигурацию (API-ключи маскируются — наружу уходит только "***")
  router.get("/api/config", (_req, res) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
      res.json(maskApiKeys(cfg));
    } catch {
      res.json({});
    }
  });

  // Обновить конфигурацию
  router.put("/api/config", (req, res) => {
    try {
      const current = JSON.parse(fs.readFileSync(configPath, "utf8"));
      const body = req.body as unknown as UpdateConfigBody;
      const { model, port, providers, maxHandoffs, maxRecoveries, stallTimeoutMs, maxUploadSizeMb, recoveryMode } = body;

      if (model !== undefined) current.model = model;
      if (port !== undefined) current.port = port;
      if (providers !== undefined) {
        // Merge: masked/пустой apiKey от клиента сохраняет существующий ключ,
        // иначе SettingsPage затёр бы реальные ключи маркером "***".
        const existing = (current.providers ?? {}) as Record<string, ProviderCfg>;
        current.providers = mergeProviders(providers, existing);
        delete current.apiKeys;
      }
      if (maxHandoffs !== undefined) current.maxHandoffs = maxHandoffs;
      if (maxRecoveries !== undefined) current.maxRecoveries = maxRecoveries;
      if (stallTimeoutMs !== undefined) current.stallTimeoutMs = stallTimeoutMs;
      if (maxUploadSizeMb !== undefined) current.maxUploadSizeMb = maxUploadSizeMb;
      if (recoveryMode !== undefined) {
        current.recoveryMode = recoveryMode === "orchestrator_check" ? "orchestrator_check" : "router_agent";
      }

      fs.writeFileSync(configPath, JSON.stringify(current, null, 2));
      runner.updateSystemConfig();
      syncAuthKeys();

      if (providers) {
        for (const key of Object.keys(modelsCache)) delete modelsCache[key];
      }

      res.json({ ok: true });
    } catch (e) {
      const err = toErrorObject(e);
      res.status(500).json(err);
    }
  });

  return router;
}
