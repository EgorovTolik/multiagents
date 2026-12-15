import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "./logger.js";

const logger = createLogger("recovery-config");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

/** Режим восстановления обрыва цепочки. */
export type RecoveryMode = "router_agent" | "orchestrator_check";

/** Снимок recovery-конфигурации (поля config.json). */
export interface SystemConfigSnapshot {
  maxHandoffs: number;
  maxRecoveries: number;
  stallTimeoutMs: number;
  maxUploadSizeMb: number;
  recoveryMode: RecoveryMode;
}

/** Минимальный интерфейс источника лимита восстановлений (для RecoveryEngine). */
export interface RecoveryConfigLike {
  readonly maxRecoveries: number;
}

const DEFAULTS: SystemConfigSnapshot = {
  maxHandoffs: 200,
  maxRecoveries: 2,
  stallTimeoutMs: 3 * 60 * 1000,
  maxUploadSizeMb: 50,
  recoveryMode: "router_agent",
};

/** Нормализация произвольного объекта config.json в снимок (дефолты для отсутствующих полей). */
export function parseSystemConfig(cfg: unknown): SystemConfigSnapshot {
  const c = (cfg ?? {}) as Record<string, unknown>;
  return {
    maxHandoffs: typeof c.maxHandoffs === "number" ? c.maxHandoffs : DEFAULTS.maxHandoffs,
    maxRecoveries: typeof c.maxRecoveries === "number" ? c.maxRecoveries : DEFAULTS.maxRecoveries,
    stallTimeoutMs: typeof c.stallTimeoutMs === "number" ? c.stallTimeoutMs : DEFAULTS.stallTimeoutMs,
    maxUploadSizeMb: typeof c.maxUploadSizeMb === "number" ? c.maxUploadSizeMb : DEFAULTS.maxUploadSizeMb,
    recoveryMode: c.recoveryMode === "orchestrator_check" ? "orchestrator_check" : "router_agent",
  };
}

/** Чтение config.json с диска; при ошибке — дефолты с warn-логом. */
export function loadSystemConfigFile(filePath: string = path.join(PROJECT_ROOT, "config.json")): SystemConfigSnapshot {
  try {
    return parseSystemConfig(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch (e) {
    logger.warn("Не удалось загрузить config.json, использую значения по умолчанию:", e);
    return { ...DEFAULTS };
  }
}

/**
 * Единый источник правды recovery-конфигурации (WP-5/H6): maxHandoffs,
 * maxRecoveries, stallTimeoutMs, recoveryMode читаются движком восстановления,
 * RecoveryManager и runner'ом отсюда — изменения из UI (PUT /api/config →
 * updateSystemConfig) применяются без пересоздания экземпляров и без
 * рассинхрона копий. Раньше RecoveryEngine/RecoveryManager держали собственные
 * мутабельные копии, которые не обновлялись.
 */
export class RecoveryConfigService implements RecoveryConfigLike {
  private cfg: SystemConfigSnapshot;

  constructor(initial?: Partial<SystemConfigSnapshot>) {
    this.cfg = { ...DEFAULTS, ...(initial ?? {}) };
  }

  get maxHandoffs(): number { return this.cfg.maxHandoffs; }
  get maxRecoveries(): number { return this.cfg.maxRecoveries; }
  get stallTimeoutMs(): number { return this.cfg.stallTimeoutMs; }
  get maxUploadSizeMb(): number { return this.cfg.maxUploadSizeMb; }
  get recoveryMode(): RecoveryMode { return this.cfg.recoveryMode; }

  /** Применить новый снимок (после перечитывания config.json). */
  apply(snapshot: SystemConfigSnapshot): void {
    this.cfg = { ...this.cfg, ...snapshot };
  }
}