import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RecoveryEngine, ORCHESTRATOR_ID, CHAIN_ROUTER_ID } from "../src/recovery";
import { RecoveryManager } from "../src/recovery-manager";
import { RecoveryConfigService, type SystemConfigSnapshot } from "../src/recovery-config";
import { AgentSessionManager } from "../src/session-manager";
import type { Handoff } from "../src/context-store";

describe("RecoveryEngine", () => {
  let engine: RecoveryEngine;

  beforeEach(() => {
    // WP-5/H6: движок читает лимит из единого конфиг-сервиса.
    engine = new RecoveryEngine(new RecoveryConfigService({ maxRecoveries: 3 }));
  });

  describe("detectIncompleteTask", () => {
    test("возвращает контекст, если task-файл есть, а result — нет", () => {
      const ctxDir = "/tmp/test-recovery";
      const tasksDir = path.join(ctxDir, "tasks");
      fs.mkdirSync(tasksDir, { recursive: true });

      // Записать task-файл
      fs.writeFileSync(path.join(tasksDir, "task-001.md"), "# Задание: написать код\n\nОписание задачи...");

      // Результата нет — задача незавершена
      const result = engine.detectIncompleteTask(ctxDir, "coder", undefined);
      expect(result).not.toBeNull();
      expect(result?.context).toContain("task-001.md");
      expect(result?.taskTitle).toBe("написать код");

      // Очистка
      fs.rmSync(ctxDir, { recursive: true });
    });

    test("возвращает null, если result-файл уже существует", () => {
      const ctxDir = "/tmp/test-recovery2";
      const tasksDir = path.join(ctxDir, "tasks");
      const resultsDir = path.join(ctxDir, "results");
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });

      // Записать task-файл и result-файл
      fs.writeFileSync(path.join(tasksDir, "task-001.md"), "# Задание: написать код\n\nОписание");
      fs.writeFileSync(path.join(resultsDir, "result-001.md"), "# Результат\nКод написан.");

      // Результат есть — задача завершена
      const result = engine.detectIncompleteTask(ctxDir, "coder", undefined);
      expect(result).toBeNull();

      // Очистка
      fs.rmSync(ctxDir, { recursive: true });
    });

    test("возвращает null, если задач нет", () => {
      const ctxDir = "/tmp/test-recovery3";
      fs.mkdirSync(path.join(ctxDir, "tasks"), { recursive: true });

      const result = engine.detectIncompleteTask(ctxDir, "coder", undefined);
      expect(result).toBeNull();

      // Очистка
      fs.rmSync(ctxDir, { recursive: true });
    });

    test("проверяет последний task-файл (самый большой номер)", () => {
      const ctxDir = "/tmp/test-recovery4";
      const tasksDir = path.join(ctxDir, "tasks");
      const resultsDir = path.join(ctxDir, "results");
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });

      // task-001 завершена (есть result)
      fs.writeFileSync(path.join(tasksDir, "task-001.md"), "# Задание: шаг 1\n...");
      fs.writeFileSync(path.join(resultsDir, "result-001.md"), "# Результат шага 1");

      // task-002 не завершена (нет result)
      fs.writeFileSync(path.join(tasksDir, "task-002.md"), "# Задание: шаг 2\n...");

      const result = engine.detectIncompleteTask(ctxDir, "coder", undefined);
      expect(result).not.toBeNull();
      expect(result?.context).toContain("task-002.md");
      expect(result?.taskTitle).toBe("шаг 2");

      // Очистка
      fs.rmSync(ctxDir, { recursive: true });
    });
  });

  describe("buildRecoveryPrompt", () => {
    test("генерирует промпт для режима восстановления оркестратора", () => {
      const task: Handoff = {
        from: "lead-dev",
        to: "coder",
        reason: "Нужен код",
        context: "Реализовать фичу X",
        ts: Date.now(),
      };

      const prompt = engine.buildRecoveryPrompt("coder", task, "Я закончил");
      expect(prompt).toContain("ЦЕПОЧКА ПРЕРВАЛАСЬ");
      expect(prompt).toContain("Агент coder завершил ход");
      expect(prompt).toContain("РЕЖИМ ВОССТАНОВЛЕНИЯ");
      expect(prompt).toContain("Реализовать фичу X");
      expect(prompt).toContain("Я закончил");
    });

    test("работает с undefined task и lastMsg", () => {
      const prompt = engine.buildRecoveryPrompt("coder", undefined, undefined);
      expect(prompt).toContain("ЦЕПОЧКА ПРЕРВАЛАСЬ");
      expect(prompt).toContain("(нет)");
    });
  });

  describe("buildRouterPrompt", () => {
    test("генерирует промпт для chain-router с историей и файлами", () => {
      const ctx = {
        id: "ctx-1",
        createdAt: Date.now(),
        handoffs: [
          { from: "user", to: "lead-dev", reason: "Фича X", context: "...", ts: 1 },
          { from: "lead-dev", to: "coder", reason: "Код", context: "...", ts: 2 },
        ],
        lastTaskFile: "task-002.md",
      };

      const getCtxDir = () => "/tmp/test-router";
      fs.mkdirSync(path.join("/tmp/test-router", "tasks"), { recursive: true });
      fs.writeFileSync(path.join("/tmp/test-router", "tasks", "task-001.md"), "# Задание 1");
      fs.writeFileSync(path.join("/tmp/test-router", "tasks", "task-002.md"), "# Задание 2");

      const task: Handoff = {
        from: "lead-dev",
        to: "coder",
        reason: "Код фичи X",
        context: "Реализовать API",
        ts: Date.now(),
      };

      const prompt = engine.buildRouterPrompt(ctx, "coder", task, "Закончил частично", getCtxDir);
      expect(prompt).toContain("ЦЕПОЧКА ПРЕРВАЛАСЬ");
      expect(prompt).toContain("История маршрутизации");
      expect(prompt).toContain("user → lead-dev");
      expect(prompt).toContain("lead-dev → coder");
      expect(prompt).toContain("Файлы контекста");
      expect(prompt).toContain("task-001.md");
      expect(prompt).toContain("Код фичи X");

      // Очистка
      fs.rmSync("/tmp/test-router", { recursive: true });
    });
  });

  describe("buildRouterFallbackPrompt", () => {
    test("генерирует fallback-промпт, если chain-router не принял решение", () => {
      const task: Handoff = {
        from: "lead-dev",
        to: "coder",
        reason: "Код",
        context: "...",
        ts: Date.now(),
      };

      const prompt = engine.buildRouterFallbackPrompt(task, "Не могу решить");
      expect(prompt).toContain("ЦЕПОЧКА ПРЕРВАЛАСЬ");
      expect(prompt).toContain("chain-router");
      expect(prompt).toContain("РЕЖИМ ВОССТАНОВЛЕНИЯ");
    });
  });

  describe("buildAutoRecoveryPrompt", () => {
    test("генерирует промпт для автоматического восстановления задачи", () => {
      const task: Handoff = {
        from: "lead-dev",
        to: "coder",
        reason: "Написать код",
        context: "Функция foo()",
        ts: Date.now(),
      };

      const incomplete = {
        context: "/path/to/task-001.md",
        taskTitle: "Реализовать функцию foo()",
      };

      const prompt = engine.buildAutoRecoveryPrompt("coder", task, "Начал писать...", incomplete);
      expect(prompt).toContain("АВТОМАТИЧЕСКОЕ ВОССТАНОВЛЕНИЕ");
      expect(prompt).toContain("задача НЕ завершена");
      expect(prompt).toContain("Реализовать функцию foo()");
      expect(prompt).toContain("Функция foo()");
      expect(prompt).toContain("route_to_agent");
    });
  });

  describe("isRecoveryLimitReached", () => {
    test("возвращает false, если лимит не достигнут", () => {
      expect(engine.isRecoveryLimitReached(0)).toBe(false);
      expect(engine.isRecoveryLimitReached(1)).toBe(false);
      expect(engine.isRecoveryLimitReached(2)).toBe(false);
    });

    test("возвращает true, когда лимит достигнут", () => {
      expect(engine.isRecoveryLimitReached(3)).toBe(true);
      expect(engine.isRecoveryLimitReached(5)).toBe(true);
    });
  });

  describe("getLimit / единый конфиг (WP-5/H6)", () => {
    test("getLimit читает live из RecoveryConfigService", () => {
      const cfg = new RecoveryConfigService({ maxRecoveries: 2 });
      const eng = new RecoveryEngine(cfg);
      expect(eng.getLimit()).toBe(2);
      // Смена лимита через конфиг-сервис (путь updateSystemConfig) видна движку
      // без пересоздания экземпляра и без отдельного setMaxRecoveries.
      cfg.apply({ ...snapshot({ maxRecoveries: 5 }) });
      expect(eng.getLimit()).toBe(5);
      expect(eng.isRecoveryLimitReached(4)).toBe(false);
      expect(eng.isRecoveryLimitReached(5)).toBe(true);
    });
  });

  describe("constants", () => {
    test("ORCHESTRATOR_ID и CHAIN_ROUTER_ID определены", () => {
      expect(ORCHESTRATOR_ID).toBe("orchestrator");
      expect(CHAIN_ROUTER_ID).toBe("chain-router");
    });
  });
});

// ——— Вспомогательное для WP-5 тестов ———

function snapshot(over: Partial<SystemConfigSnapshot> = {}): SystemConfigSnapshot {
  return {
    maxHandoffs: 200,
    maxRecoveries: 2,
    stallTimeoutMs: 60_000,
    maxUploadSizeMb: 50,
    recoveryMode: "router_agent",
    ...over,
  };
}

interface ManagerDeps {
  manager: RecoveryManager;
  config: RecoveryConfigService;
  activeByCtx: Map<string, string>;
  events: any[];
  abort: ReturnType<typeof vi.fn>;
  appendMessage: ReturnType<typeof vi.fn>;
}

/** Собрать RecoveryManager на заглушках (приватные поля — только через as-каст в тестах). */
function makeManagerDeps(cfg: RecoveryConfigService): ManagerDeps {
  const events: any[] = [];
  const abort = vi.fn(async () => undefined);
  const appendMessage = vi.fn();
  const registryStub = { get: (id: string) => (id === CHAIN_ROUTER_ID ? ({ name: "Router" } as any) : undefined) } as any;
  const storeStub = { appendMessage, readMessages: () => [] } as any;
  const smStub = { getSessionByCtxAndAgent: () => ({ abort }) } as any;
  const activeByCtx = new Map<string, string>();
  const engine = new RecoveryEngine(cfg);
  const manager = new RecoveryManager(registryStub, storeStub, smStub, engine, activeByCtx, cfg, (m) => events.push(m), (id) => `/tmp/recovery-ctx-${id}`);
  return { manager, config: cfg, activeByCtx, events, abort, appendMessage };
}

// ——— WP-5/H4: watchdog baseline ———

describe("RecoveryManager watchdog (WP-5/H4)", () => {
  let deps: ManagerDeps;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    deps = makeManagerDeps(new RecoveryConfigService(snapshot({ stallTimeoutMs: 60_000 })));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("старта рана: давняя метка не abort'ит свеженачатую сессию", () => {
    const { manager, activeByCtx, abort, events } = deps;
    activeByCtx.set("c1", "bot");
    // Метка от previous рана той же активности — 10 тайм-аутов назад
    (manager as any).lastEventByCtx.set("c1", Date.now() - 600_000);
    // runner при run_start перезаписывает baseline
    manager.recordActivity("c1");
    manager.checkStalledSessions();
    expect(abort).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
  });

  test("зависание до первого события детектируется (baseline от первого наблюдения)", () => {
    const { manager, activeByCtx, abort, events } = deps;
    activeByCtx.set("c1", "bot");
    // Записи нет вовсе — раньше stall не детектировался вообще
    manager.checkStalledSessions();
    expect(abort).not.toHaveBeenCalled();
    expect((manager as any).lastEventByCtx.has("c1")).toBe(true);

    vi.advanceTimersByTime(30_000);
    manager.checkStalledSessions();
    expect(abort).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000); // суммарно > stallTimeoutMs от baseline
    manager.checkStalledSessions();
    expect(abort).toHaveBeenCalledTimes(1);
    const err = events.find((e) => e.type === "error");
    expect(err?.message).toContain("завис");

    // После abort метка обновлена — повторного abort на следующем тике нет
    manager.checkStalledSessions();
    expect(abort).toHaveBeenCalledTimes(1);
  });

  test("активность в пределах тайм-аута не прерывается", () => {
    const { manager, activeByCtx, abort } = deps;
    activeByCtx.set("c1", "bot");
    manager.recordActivity("c1");
    vi.advanceTimersByTime(59_000);
    manager.recordActivity("c1");
    vi.advanceTimersByTime(30_000);
    manager.checkStalledSessions();
    expect(abort).not.toHaveBeenCalled();
  });

  test("clearActivity удаляет запись контекста (очистка после рана)", () => {
    const { manager } = deps;
    manager.recordActivity("c1");
    expect((manager as any).lastEventByCtx.has("c1")).toBe(true);
    manager.clearActivity("c1");
    expect((manager as any).lastEventByCtx.has("c1")).toBe(false);
  });

  // ——— WP-C/M3: отклонение watchdog-abort не должно становиться unhandled rejection ———

  test("watchdog: отклонение session.abort логируется, без unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (r: unknown) => { rejections.push(r); };
    process.on("unhandledRejection", onRejection);
    try {
      const { manager, activeByCtx, config } = deps;
      const abortRej = vi.fn(async () => { throw new Error("abort boom"); });
      const smStub = { getSessionByCtxAndAgent: () => ({ abort: abortRej }) } as any;
      const mgr = new RecoveryManager(
        { get: () => undefined } as any,
        { appendMessage: vi.fn(), readMessages: () => [] } as any,
        smStub,
        new RecoveryEngine(config),
        activeByCtx,
        config,
        () => {},
        (id) => `/tmp/recovery-ctx-${id}`,
      );
      activeByCtx.set("c9", "bot");
      (mgr as any).lastEventByCtx.set("c9", Date.now() - 600_000);
      mgr.checkStalledSessions();
      expect(abortRej).toHaveBeenCalledTimes(1);
      // Отклонение промиса оседает на .catch в watchdog — процесса не роняет.
      // (fake timers включены — микрозадачи флашим через advanceTimersByTimeAsync)
      await vi.advanceTimersByTimeAsync(0);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});

// ——— WP-5/H6: лимит восстановлений из единого конфига ———

describe("RecoveryManager maxRecoveries из единого конфига (WP-5/H6)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeCtxMeta(over: Record<string, unknown> = {}) {
    return {
      id: "c1", createdAt: Date.now(), handoffs: [],
      inChain: true, recoveryCount: 0, awaitingUser: false, aborted: false,
      ...over,
    } as any;
  }

  test("лимит достигнут: recovery_completed success=false, handoff не вызван", async () => {
    const deps = makeManagerDeps(new RecoveryConfigService(snapshot({ maxRecoveries: 2 })));
    const doHandoff = vi.fn();
    const handled = await deps.manager.handleChainBreak(
      "c1", makeCtxMeta({ recoveryCount: 2 }), "bot", undefined, doHandoff as any,
    );
    expect(handled).toBe(true);
    expect(doHandoff).not.toHaveBeenCalled();
    expect(deps.appendMessage).toHaveBeenCalledTimes(1);
    const ev = deps.events.find((e) => e.type === "recovery_completed");
    expect(ev?.success).toBe(false);
    expect(ev?.reason).toContain("Лимит");
  });

  test("config.apply() — обновлённый лимит работает сразу (путь updateSystemConfig)", async () => {
    const cfg = new RecoveryConfigService(snapshot({ maxRecoveries: 2 }));
    const deps = makeManagerDeps(cfg);
    // Лимит 2: при recoveries=1 восстановление ещё разрешено
    let ctx = makeCtxMeta({ recoveryCount: 1 });
    let doHandoff = vi.fn();
    await deps.manager.handleChainBreak("c1", ctx, "bot", undefined, doHandoff as any);
    expect(doHandoff).toHaveBeenCalledTimes(1);
    expect(ctx.recoveryCount).toBe(2);

    // Смена конфига через тот же путь, что и runner.updateSystemConfig()
    cfg.apply(snapshot({ maxRecoveries: 5 }));
    const started = deps.events.filter((e) => e.type === "recovery_started");
    expect(started[0]?.maxAttempts).toBe(2);

    ctx = makeCtxMeta({ recoveryCount: 3 });
    doHandoff = vi.fn();
    await deps.manager.handleChainBreak("c1", ctx, "bot", undefined, doHandoff as any);
    expect(doHandoff).toHaveBeenCalledTimes(1); // раньше был бы стоп по лимиту 2
    const evs = deps.events.filter((e) => e.type === "recovery_started");
    expect(evs[evs.length - 1]?.maxAttempts).toBe(5);
  });
});

// ——— WP-5/H5: очистка состояния AgentSessionManager ———

describe("AgentSessionManager очистка состояния (WP-5/H5)", () => {
  function makeSM(): AgentSessionManager {
    return new AgentSessionManager(
      null as any, () => "/tmp/unused", null,
      (() => undefined) as any, (async () => {}) as any,
      null as any, null, null, null, () => {},
    );
  }

  function fillState(sm: AgentSessionManager, ctxId: string, agentId: string) {
    sm.setPendingText(ctxId, agentId, `text-${ctxId}`);
    sm.setPendingThinking(ctxId, agentId, `think-${ctxId}`);
    sm.incrementMsgId(ctxId, agentId);
    sm.setCurrentHandoffId(ctxId, agentId, 7);
  }

  test("closeContext удаляет pending-стрим, msgId и handoff.id своего контекста", async () => {
    const sm = makeSM();
    fillState(sm, "a", "bot");
    fillState(sm, "a2", "bot"); // похожий префикс — не должен задеться
    await sm.closeContext("a");
    expect(sm.getPendingText("a", "bot")).toBeUndefined();
    expect(sm.getPendingThinking("a", "bot")).toBeUndefined();
    expect(sm.getMsgId("a", "bot")).toBe(0);
    expect(sm.getCurrentHandoffId("a", "bot")).toBeUndefined();
    // Другой контекст цел
    expect(sm.getPendingText("a2", "bot")).toBe("text-a2");
    expect(sm.getMsgId("a2", "bot")).toBe(1);
  });

  test("deleteSession очищает состояние агента, счётчик msgId начинается заново", () => {
    const sm = makeSM();
    fillState(sm, "a", "bot");
    sm.deleteSession("a", "bot");
    expect(sm.getPendingText("a", "bot")).toBeUndefined();
    expect(sm.getCurrentHandoffId("a", "bot")).toBeUndefined();
    expect(sm.incrementMsgId("a", "bot")).toBe(1);
  });

  test("closeAll очищает всё состояние всех контекстов", async () => {
    const sm = makeSM();
    fillState(sm, "a", "bot");
    fillState(sm, "b", "orchestrator");
    await sm.closeAll();
    for (const [ctxId, agentId] of [["a", "bot"], ["b", "orchestrator"]] as const) {
      expect(sm.getPendingText(ctxId, agentId)).toBeUndefined();
      expect(sm.getPendingThinking(ctxId, agentId)).toBeUndefined();
      expect(sm.getMsgId(ctxId, agentId)).toBe(0);
      expect(sm.getCurrentHandoffId(ctxId, agentId)).toBeUndefined();
    }
  });
});
