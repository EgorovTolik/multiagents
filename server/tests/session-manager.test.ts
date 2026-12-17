import { describe, test, expect, vi, afterEach } from "vitest";
import { AgentSessionManager } from "../src/session-manager";

/**
 * WP-C/M5: in-flight promise-кэш getSession — два параллельных вызова для
 * одного ключа создают ОДНУ сессию. SDK-создание вынесено в приватный
 * createSession, который в тестах подменяется (тестовый шов as-кастом).
 */

interface FakeSession {
  dispose: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
}

function makeFakeSession(): FakeSession {
  return { dispose: vi.fn(), subscribe: vi.fn() };
}

function makeSM(getModelRuntime?: () => unknown): AgentSessionManager {
  return new AgentSessionManager(
    { get: () => undefined, readMessages: () => [] } as any,          // ctxStore
    (ctxId) => `/tmp/ctx/${ctxId}`,                                    // getCtxDir
    (getModelRuntime ?? (() => null)) as any,                          // getModelRuntime
    () => undefined,                                                   // resolveModel
    vi.fn(async () => false),                                          // ensureModelRegistered
    (() => []) as any,                                                 // buildTools
    { get: () => undefined } as any,                                   // registry
    { buildSystemPrompt: () => "" } as any,                            // promptBuilder
    {} as any,                                                         // skillInjector
    () => {},                                                          // onSessionEvent
  );
}

describe("AgentSessionManager.getSession — in-flight promise-кэш (WP-C/M5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("два параллельных вызова для одного ключа создают одну сессию", async () => {
    const sm = makeSM();
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const session = makeFakeSession() as any;

    const createSpy = vi.spyOn(sm as any, "createSession").mockImplementation(async () => {
      await gate;
      // Реальный createSession регистрирует сессию в реестре — эмулируем
      (sm as any).sessions.set("c1/bot", session);
      return session;
    });

    const p1 = sm.getSession("c1", "bot", {} as any, () => {}, "/tmp/shared", "/tmp/agents", 3, async () => []);
    const p2 = sm.getSession("c1", "bot", {} as any, () => {}, "/tmp/shared", "/tmp/agents", 3, async () => []);

    // Оба висят на одном создании
    expect(createSpy).toHaveBeenCalledTimes(1);
    releaseCreate!();

    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1).toBe(session);
    expect(s2).toBe(session);
    // Повторный вызов после создания берёт сессию из кэша, не пересоздавая
    const s3 = await sm.getSession("c1", "bot", {} as any, () => {}, "/tmp/shared", "/tmp/agents", 3, async () => []);
    expect(s3).toBe(session);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  test("in-flight запись чистится после создания; разные ключи — разные сессии", async () => {
    const sm = makeSM();
    const sa = makeFakeSession() as any;
    const sb = makeFakeSession() as any;
    let delayMs = 0;
    const createSpy = vi.spyOn(sm as any, "createSession").mockImplementation(async (_ctxId: string) => {
      await new Promise((r) => setTimeout(r, delayMs));
      return _ctxId === "c1" ? sa : sb;
    });

    const [p1, p2] = await Promise.all([
      sm.getSession("c1", "bot", {} as any, () => {}, "/tmp/shared", "/tmp/agents", 3, async () => []),
      sm.getSession("c2", "bot", {} as any, () => {}, "/tmp/shared", "/tmp/agents", 3, async () => []),
    ]);
    expect(p1).toBe(sa);
    expect(p2).toBe(sb);
    expect(createSpy).toHaveBeenCalledTimes(2);
    // In-flight кэш опустошён (утечки промисов нет)
    expect((sm as any).inflightCreations.size).toBe(0);
  });

  test("modelRuntime — геттер, а не значение на момент конструктора (WP-C/H2)", () => {
    let runtime: unknown = null;
    const sm = makeSM(() => runtime);
    // До init() ран передал бы null значением — геттер же вернёт актуальное состояние
    expect((sm as any).getModelRuntime()).toBe(null);
    const later = { marker: "runtime" };
    runtime = later;
    expect((sm as any).getModelRuntime()).toBe(later);
  });
});