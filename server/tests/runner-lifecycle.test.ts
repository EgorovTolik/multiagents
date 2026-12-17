import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRunner } from "../src/runner";
import { ContextStore, type ContextMeta } from "../src/context-store";
import { AgentRegistry } from "../src/registry";
import { SkillRegistry } from "../src/skill-registry";
import type { ServerToClientMessage } from "../src/ws-types";

/**
 * WP-4: жизненный цикл AgentRunner — изоляция контекстов при invalidate/dispose,
 * guard на delete_context во время run, защита от unhandled rejection и
 * гарантия продвижения очереди в терминальных ветках run().
 *
 * Сессии pi SDK не создаём: session manager подменяется фейками (приватные
 * поля — через as-каст, это тестовый шов, публичный контракт не трогаем).
 */

interface FakeSession {
  abort: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
}

function makeFakeSession(promptImpl?: () => Promise<void> | void): FakeSession {
  return {
    abort: vi.fn(async () => undefined),
    dispose: vi.fn(),
    prompt: vi.fn(async (..._args: unknown[]) => {
      if (promptImpl) await promptImpl();
    }),
    subscribe: vi.fn(),
  };
}

describe("AgentRunner lifecycle (WP-4)", () => {
  let root: string;
  let agentsDir: string;
  let store: ContextStore;
  let registry: AgentRegistry;
  let events: ServerToClientMessage[];
  let emit: (msg: ServerToClientMessage) => void;
  let rejections: unknown[];
  let onRejection: (r: unknown) => void;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  /** Контекст с активным агентом "bot" (agent-каталог создаётся в setup). */
  function makeCtx(name = "чат"): ContextMeta {
    const meta = store.create(name);
    meta.activeAgentId = "bot";
    store.save(meta);
    return meta;
  }

  /** Подменить runner.getSession — run() не трогает pi SDK. */
  function stubGetSession(runner: AgentRunner, factory: (ctxId: string) => FakeSession) {
    const sessions = new Map<string, FakeSession>();
    const fn = vi.fn(async (ctxId: string) => {
      const s = factory(ctxId);
      sessions.set(ctxId, s);
      return s;
    });
    (runner as any).getSession = fn;
    return sessions;
  }

  function buildRunner() {
    const runner = new AgentRunner(
      registry,
      store,
      new SkillRegistry(path.join(root, "skills")),
      agentsDir,
      path.join(root, "system"),   // не существует — loadGlobalRules пропустит
      path.join(root, "shared"),
      undefined,
      emit,
      {},
    );
    return runner;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-lifecycle-"));
    events = [];
    emit = (msg) => { events.push(msg); };
    rejections = [];
    onRejection = (r) => { rejections.push(r); };
    process.on("unhandledRejection", onRejection);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    // Фейковый агент "bot" на диске (registry читает каталоги агентов)
    agentsDir = path.join(root, "agents");
    fs.mkdirSync(path.join(agentsDir, "bot"), { recursive: true });
    fs.writeFileSync(path.join(agentsDir, "bot", "AGENT.md"), "# Bot\nТестовый агент.");
    fs.writeFileSync(path.join(agentsDir, "bot", "config.json"), JSON.stringify({ name: "Bot" }));
    registry = new AgentRegistry(agentsDir);
    store = new ContextStore(path.join(root, "contexts"), "orchestrator");
  });

  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // ——— H1: invalidateContext/disposeContext закрывают сессии ТОЛЬКО своего контекста ———

  describe("контекстная изоляция сессий", () => {
    test("invalidateContext не трогает сессии другого контекста", async () => {
      const runner = buildRunner();
      const sm = (runner as any).sessionManager;
      const c1 = makeCtx("один");
      const c2 = makeCtx("два");

      const s1 = makeFakeSession();
      const s2 = makeFakeSession();
      sm.sessions.set(`${c1.id}/bot`, s1);
      sm.sessions.set(`${c2.id}/bot`, s2);

      c1.deliveredSkills = { bot: ["sk-a"] };
      store.save(c1);
      c2.deliveredSkills = { bot: ["sk-b"] };
      store.save(c2);

      runner.invalidateContext(c1.id);

      // Реестр сессий чистится синхронно; другой контекст не задет
      expect(sm.hasSession(c1.id, "bot")).toBe(false);
      expect(sm.hasSession(c2.id, "bot")).toBe(true);

      await vi.waitFor(() => expect(s1.dispose).toHaveBeenCalledTimes(1));
      expect(s1.abort).toHaveBeenCalledTimes(1);
      // abort — до dispose
      expect(s1.abort.mock.invocationCallOrder[0]).toBeLessThan(s1.dispose.mock.invocationCallOrder[0]);
      expect(s2.abort).not.toHaveBeenCalled();
      expect(s2.dispose).not.toHaveBeenCalled();

      // deliveredSkills сбрасывается только у запрошенного контекста
      expect(store.get(c1.id)!.deliveredSkills).toEqual({});
      expect(store.get(c2.id)!.deliveredSkills).toEqual({ bot: ["sk-b"] });

      expect(rejections).toEqual([]);
    });

    test("disposeContext закрывает сессии только своего контекста", async () => {
      const runner = buildRunner();
      const sm = (runner as any).sessionManager;
      const c1 = makeCtx("один");
      const c2 = makeCtx("два");

      const s1 = makeFakeSession();
      const s2 = makeFakeSession();
      sm.sessions.set(`${c1.id}/bot`, s1);
      sm.sessions.set(`${c2.id}/bot`, s2);

      runner.disposeContext(c2.id);

      expect(sm.hasSession(c2.id, "bot")).toBe(false);
      expect(sm.hasSession(c1.id, "bot")).toBe(true);

      await vi.waitFor(() => expect(s2.dispose).toHaveBeenCalledTimes(1));
      expect(s1.abort).not.toHaveBeenCalled();
      expect(s1.dispose).not.toHaveBeenCalled();

      expect(rejections).toEqual([]);
    });

    test("closeContext не путает ctxId-префиксы", async () => {
      const runner = buildRunner();
      const sm = (runner as any).sessionManager;
      // Ключи вида "ctxId/agentId": один ctxId — префикс другого только без учёта "/"
      const a = makeCtx("а");
      const b = makeCtx("б");
      const sa = makeFakeSession();
      const sb = makeFakeSession();
      sm.sessions.set(`${a.id}/bot`, sa);
      sm.sessions.set(`${b.id}/orchestrator`, sb);

      await sm.closeContext(a.id);

      expect(sa.dispose).toHaveBeenCalledTimes(1);
      expect(sb.dispose).not.toHaveBeenCalled();
      expect(sm.hasSession(b.id, "orchestrator")).toBe(true);
    });
  });

  // ——— H2: delete_context во время run — без NPE, очистка activeByCtx, очередь движется ———

  describe("удаление контекста во время run", () => {
    test("delete_context во время run: нет падения, очередь продвинулась", async () => {
      const runner = buildRunner();
      const c1 = makeCtx("один");
      const c2 = makeCtx("два");

      let releaseC1!: () => void;
      const promptSessions = stubGetSession(runner, (ctxId) =>
        makeFakeSession(async () => {
          if (ctxId === c1.id) {
            await new Promise<void>((resolve) => { releaseC1 = resolve; });
          }
        }),
      );

      // Сообщение для второго чата ждёт в очереди
      (runner as any).queue.push(c2.id, "задача для второго чата");

      await runner.handleMessage(c1.id, "первое сообщение");
      await vi.waitFor(() => expect(typeof releaseC1).toBe("function"));

      // Пользователь удаляет контекст, пока run() выполняется
      store.delete(c1.id);
      releaseC1!();

      // Guard: activeByCtx очищен, очередь продвинулась на c2
      await vi.waitFor(() => expect(runner.getActiveAgent(c1.id)).toBeUndefined());
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "run_start" && (e as any).ctxId === c2.id)).toBe(true),
      );
      await vi.waitFor(() => expect(runner.hasQueued()).toBe(false));
      expect(promptSessions.get(c2.id)?.prompt).toHaveBeenCalled();

      expect(rejections).toEqual([]);
    });

    test("очередь с сообщениями удалённого контекста не залипает", async () => {
      const runner = buildRunner();
      const dead = makeCtx("мёртвый");
      const live = makeCtx("живой");
      store.delete(dead.id);

      stubGetSession(runner, () => makeFakeSession());
      const queue = (runner as any).queue;
      queue.push(dead.id, "осиротевшее 1");
      queue.push(dead.id, "осиротевшее 2");
      queue.push(live.id, "живая задача");

      (runner as any).dispatchQueue();

      await vi.waitFor(() => expect(runner.hasQueued()).toBe(false));
      expect(events.some((e) => e.type === "run_start" && (e as any).ctxId === live.id)).toBe(true);
      expect(rejections).toEqual([]);
    });
  });

  // ——— H3: unexpected error в run() — catch в safeRun, очистка, мьютекс и очередь свободны ———

  describe("защита от unhandled rejection", () => {
    test("ошибка до внутреннего try/finally освобождает актив и мьютекс", async () => {
      // emit бросает ровно один раз — на run_start целевого контекста
      let targetCtxId = "";
      let boomEmitted = false;
      const emitBoom = (msg: ServerToClientMessage) => {
        if (!boomEmitted && msg.type === "run_start" && (msg as any).ctxId === targetCtxId) {
          boomEmitted = true;
          throw new Error("emit boom");
        }
        events.push(msg);
      };
      const runner = new AgentRunner(
        registry, store,
        new SkillRegistry(path.join(root, "skills")),
        agentsDir, path.join(root, "system"), path.join(root, "shared"),
        undefined, emitBoom, {},
      );

      const c1 = makeCtx("один");
      const c2 = makeCtx("два");
      targetCtxId = c1.id;
      stubGetSession(runner, () => makeFakeSession());
      (runner as any).queue.push(c2.id, "следующая задача");

      await runner.handleMessage(c1.id, "упадём на run_start");
      await vi.waitFor(() => expect(boomEmitted).toBe(true));

      // Ожидаем cleanup из catch safeRun: актив c1 снят, очередь ушла на c2,
      // и после завершения c2 мьютекс полностью свободен (c1 не оставил висящего владения —
      // иначе c2 навсегда бы висел на acquireAgent и run_start бы не наступил).
      await vi.waitFor(() => expect(runner.getActiveAgent(c1.id)).toBeUndefined());
      await vi.waitFor(() => expect(events.some((e) => e.type === "run_start" && (e as any).ctxId === c2.id)).toBe(true));
      await vi.waitFor(() => expect(runner.hasQueued()).toBe(false));
      await vi.waitFor(() => expect((runner as any).mutexManager.getAcquiredAgents().size).toBe(0));

      expect(rejections).toEqual([]);
    });

    test("ошибка prompt ловится внутри run: error-событие, актив и очередь очищены", async () => {
      const runner = buildRunner();
      const c1 = makeCtx("один");
      const c2 = makeCtx("два");

      stubGetSession(runner, (ctxId) =>
        makeFakeSession(ctxId === c1.id ? () => Promise.reject(new Error("prompt boom")) : undefined),
      );
      (runner as any).queue.push(c2.id, "вторая задача");

      await runner.handleMessage(c1.id, "сломаемся");

      await vi.waitFor(() => expect(events.some((e) => e.type === "error")).toBe(true));
      await vi.waitFor(() => expect(runner.getActiveAgent(c1.id)).toBeUndefined());
      await vi.waitFor(() => expect(runner.hasQueued()).toBe(false));
      expect(events.some((e) => e.type === "run_end" && (e as any).ctxId === c1.id)).toBe(true);

      expect(rejections).toEqual([]);
    });
  });

  // ——— WP-5/H4-H5: watchdog baseline при run_start и очистка lastEventByCtx ———

  describe("baseline watchdog и очистка активности (WP-5)", () => {
    test("run_start ставит baseline активности, завершение рана удаляет запись", async () => {
      const runner = buildRunner();
      const c1 = makeCtx("бейзлайн");
      let release!: () => void;
      stubGetSession(runner, () =>
        makeFakeSession(() => new Promise<void>((resolve) => { release = resolve; })),
      );
      const lastEvent = (runner as any).recoveryManager.lastEventByCtx as Map<string, number>;

      await runner.handleMessage(c1.id, "привет");
      await vi.waitFor(() => expect(events.some((e) => e.type === "run_start" && (e as any).ctxId === c1.id)).toBe(true));
      // Baseline есть с момента старта рана — ложный abort по давней метке невозможен
      expect(lastEvent.has(c1.id)).toBe(true);

      release!();
      await vi.waitFor(() => expect(runner.getActiveAgent(c1.id)).toBeUndefined());
      await vi.waitFor(() => expect(events.some((e) => e.type === "run_end" && (e as any).ctxId === c1.id)).toBe(true));
      // После завершения рана запись удалена — утечки состояния нет
      expect(lastEvent.has(c1.id)).toBe(false);

      expect(rejections).toEqual([]);
    });

    test("safeRun catch тоже снимает запись активности", async () => {
      // emit бросает на run_start целевого контекста — baseline уже записан
      let targetCtxId = "";
      let boomEmitted = false;
      const emitBoom = (msg: ServerToClientMessage) => {
        if (!boomEmitted && msg.type === "run_start" && (msg as any).ctxId === targetCtxId) {
          boomEmitted = true;
          throw new Error("emit boom");
        }
        events.push(msg);
      };
      const runner = new AgentRunner(
        registry, store,
        new SkillRegistry(path.join(root, "skills")),
        agentsDir, path.join(root, "system"), path.join(root, "shared"),
        undefined, emitBoom, {},
      );
      const c1 = makeCtx("упадём");
      targetCtxId = c1.id;
      stubGetSession(runner, () => makeFakeSession());
      const lastEvent = (runner as any).recoveryManager.lastEventByCtx as Map<string, number>;

      await runner.handleMessage(c1.id, "сломаемся на run_start");
      await vi.waitFor(() => expect(boomEmitted).toBe(true));
      await vi.waitFor(() => expect(runner.getActiveAgent(c1.id)).toBeUndefined());
      // catch в safeRun очищает и актив, и запись активности
      expect(lastEvent.has(c1.id)).toBe(false);

      expect(rejections).toEqual([]);
    });
  });

  // ——— WP-C/H3+L3+L11: abort через очереди мьютекса/QueueManager, ложный handoff_cancelled, чистка стрим-состояния ———

  describe("abort: waiter очереди мьютекса и чистка состояния (WP-C)", () => {
    test("abort во время ожидания мьютекса: ран выходит до prompt, очередь дропнута, чужой лок цел", async () => {
      const runner = buildRunner();
      const c1 = makeCtx("первый");
      const c2 = makeCtx("второй");

      let releaseC1!: () => void;
      const sessions = stubGetSession(runner, (ctxId) =>
        makeFakeSession(ctxId === c1.id
          ? () => new Promise<void>((resolve) => { releaseC1 = resolve; })
          : undefined),
      );
      const mutex = (runner as any).mutexManager;
      const queue = (runner as any).queue;

      // c1 занимает агента bot; c2 встаёт в очередь мьютекса агента
      await runner.handleMessage(c1.id, "занял бота");
      await runner.handleMessage(c2.id, "ждёт бота");
      await vi.waitFor(() => expect(mutex.getAcquiredAgents().get("bot")).toBe(c1.id));
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "chain_waiting" && (e as any).ctxId === c2.id)).toBe(true),
      );
      // Сообщения c2 в это время уходят в QueueManager (контекст активен)
      await runner.handleMessage(c2.id, "ещё одно сообщение");
      expect(queue.countForCtx(c2.id)).toBe(1);

      runner.abort(c2.id);

      // Очередь c2 дропнута, клиент уведомлён count=0
      expect(queue.countForCtx(c2.id)).toBe(0);
      expect(events.some((e) => e.type === "queued" && (e as any).ctxId === c2.id && (e as any).count === 0)).toBe(true);
      // Waiter отменён — освобождаем бота за c1
      releaseC1!();
      await vi.waitFor(() => expect(runner.getActiveAgent(c2.id)).toBeUndefined());
      // c2 не запущил prompt (guard вышел до getSession) и не оставил висящего владения
      expect(sessions.has(c2.id)).toBe(false);
      expect(events.some((e) => e.type === "run_start" && (e as any).ctxId === c2.id)).toBe(false);
      expect(runner.hasQueued()).toBe(false);
      await vi.waitFor(() => expect(mutex.getAcquiredAgents().size).toBe(0));

      expect(rejections).toEqual([]);
    });

    test("L3: handoff_cancelled эмитится только при реальном pendingHandoff", async () => {
      const runner = buildRunner();
      const c1 = makeCtx("чат");
      let release!: () => void;
      stubGetSession(runner, () => makeFakeSession(() => new Promise<void>((resolve) => { release = resolve; })));

      await runner.handleMessage(c1.id, "привет");
      await vi.waitFor(() => expect(typeof release).toBe("function"));

      // Без pendingHandoff — ложного события быть не должно
      runner.abort(c1.id);
      expect(events.some((e) => e.type === "handoff_cancelled")).toBe(false);
      expect(store.readMessages(c1.id).some((m) => m.role === "system" && m.text.includes("Остановлено"))).toBe(true);

      // С pendingHandoff — событие эмитится
      release!();
      await vi.waitFor(() => expect(runner.getActiveAgent(c1.id)).toBeUndefined());
      const ctx2 = store.get(c1.id)!;
      ctx2.pendingHandoff = { from: "a", to: "bot", reason: "r", ts: Date.now() };
      store.save(ctx2);
      (runner as any).activeByCtx.set(c1.id, "bot"); // имитация активного рана
      runner.abort(c1.id);
      expect(events.filter((e) => e.type === "handoff_cancelled")).toHaveLength(1);

      expect(rejections).toEqual([]);
    });

    test("L11: disposeContext/invalidateContext чистят pendingStartMsgIds только своего контекста", async () => {
      const runner = buildRunner();
      const c1 = makeCtx("один");
      const c2 = makeCtx("два");
      const pending = (runner as any).pendingStartMsgIds as Map<string, unknown>;
      pending.set(`${c1.id}|bot`, { msgId: 1, emitted: true });
      pending.set(`${c2.id}|bot`, { msgId: 2, emitted: false });

      runner.disposeContext(c1.id);
      expect(pending.has(`${c1.id}|bot`)).toBe(false);
      expect(pending.has(`${c2.id}|bot`)).toBe(true);

      runner.invalidateContext(c2.id);
      expect(pending.has(`${c2.id}|bot`)).toBe(false);

      expect(rejections).toEqual([]);
    });
  });
});