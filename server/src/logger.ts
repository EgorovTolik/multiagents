/**
 * Минимальный логгер с уровнями (WP-16): debug/info/warn/error + префикс модуля.
 * Уровень задаётся env LOG_LEVEL (debug|info|warn|error, default info).
 * Без внешних зависимостей; порог читается на каждый вызов, так что LOG_LEVEL
 * можно менять и в рантайме (например, из тестов).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function currentThreshold(): number {
  const raw = (process.env.LOG_LEVEL ?? "").trim().toLowerCase();
  return raw in LEVEL_WEIGHT ? LEVEL_WEIGHT[raw as LogLevel] : LEVEL_WEIGHT.info;
}

const CONSOLE_FN: Record<LogLevel, (data?: unknown) => void> = {
  debug: (d) => console.debug(d),
  info: (d) => console.log(d),
  warn: (d) => console.warn(d),
  error: (d) => console.error(d),
};

function stringifyArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function format(args: unknown[]): string {
  return args.map(stringifyArg).join(" ");
}

/**
 * Усечение длинных значений для логов. Аргументы tool-вызовов могут содержать
 * секреты и персональные данные — логируем их на уровне debug и с усечением
 * (~200 симв.), а не целиком. Переводы строк схлопываются в пробелы.
 */
export function truncateForLog(value: unknown, max = 200): string {
  const s = format([value]).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}… (+${s.length - max} симв.)` : s;
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Создать логгер с фиксированным префиксом модуля, например [runner]. */
export function createLogger(module: string): Logger {
  const log = (level: LogLevel, args: unknown[]) => {
    if (LEVEL_WEIGHT[level] < currentThreshold()) return;
    CONSOLE_FN[level](`[${module}] ${format(args)}`);
  };
  return {
    debug: (...args: unknown[]) => log("debug", args),
    info: (...args: unknown[]) => log("info", args),
    warn: (...args: unknown[]) => log("warn", args),
    error: (...args: unknown[]) => log("error", args),
  };
}