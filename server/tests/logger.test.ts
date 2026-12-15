import { describe, test, expect, vi, afterEach } from "vitest";
import { createLogger, truncateForLog } from "../src/logger";

/** WP-16/A1: минимальный логгер — уровни, LOG_LEVEL, усечение аргументов. */

describe("truncateForLog", () => {
  test("обрезает длинные значения и схлопывает пробелы", () => {
    const long = "x".repeat(500);
    const out = truncateForLog(long);
    expect(out.length).toBeLessThan(300);
    expect(out).toContain("…");
    expect(truncateForLog("a\n\tb   c")).toBe("a b c");
  });

  test("structured-аргументы усечаются, хвост не проходит целиком", () => {
    const args = { apiKey: "***", payload: "p".repeat(400) };
    const out = truncateForLog(args);
    // Строка обрезается на ~200 символах — длинный payload целиком не уходит в лог
    expect(out.length).toBeLessThan(300);
    expect(out).toContain("…");
    expect(out.startsWith('{"apiKey":')).toBe(true);
    expect(out.includes("p".repeat(300))).toBe(false);
  });
});

describe("createLogger / LOG_LEVEL", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LOG_LEVEL;
  });

  test("default (без LOG_LEVEL): info виден, debug скрыт", () => {
    delete process.env.LOG_LEVEL;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const logger = createLogger("test-mod");
    logger.info("привет", { a: 1 });
    logger.debug("подробности");
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toBe("[test-mod] привет {\"a\":1}");
    expect(debugSpy).not.toHaveBeenCalled();
  });

  test("LOG_LEVEL=debug включает debug-уровень", () => {
    process.env.LOG_LEVEL = "debug";
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const logger = createLogger("m");
    logger.debug("видно");
    expect(debugSpy).toHaveBeenCalledTimes(1);
  });

  test("LOG_LEVEL=warn скрывает info, но пропускает warn/error", () => {
    process.env.LOG_LEVEL = "warn";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logger = createLogger("m");
    logger.info("скрыто");
    logger.warn("видимо");
    logger.error("ошибка", new Error("boom"));
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain("[m] ошибка");
  });
});