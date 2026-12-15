import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRunner } from "../src/runner";
import { ContextStore } from "../src/context-store";
import { AgentRegistry } from "../src/registry";
import { SkillRegistry } from "../src/skill-registry";
import type { ServerToClientMessage } from "../src/ws-types";

/**
 * WP-16/B2: forward() больше не глотает пустые assistant-ответы со
 * stopReason="error" — клиент получает error-событие (AGENT_RUN_ERROR),
 * а не тихий run_end без единой дельты.
 *
 * Гарнет тот же, что и runner-lifecycle.test.ts: сессии pi SDK не создаём,
 * forward() вызываем напрямую с эмулированными событиями.
 */

function makeAssistantEvent(message: Record<string, unknown>) {
  return { type: "message_end", message: { role: "assistant", content: [], ...message } };
}

describe("AgentRunner.forward — пустой error-ответ (WP-16)", () => {
  let root: string;
  let agentsDir: string;
  let store: ContextStore;
  let registry: AgentRegistry;
  let events: ServerToClientMessage[];
  let emit: (msg: ServerToClientMessage) => void;
  let runner: AgentRunner;
  let ctxId: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-forward-err-"));
    events = [];
    emit = (msg) => { events.push(msg); };
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    agentsDir = path.join(root, "agents");
    fs.mkdirSync(path.join(agentsDir, "bot"), { recursive: true });
    fs.writeFileSync(path.join(agentsDir, "bot", "AGENT.md"), "# Bot\nТестовый агент.");
    fs.writeFileSync(path.join(agentsDir, "bot", "config.json"), JSON.stringify({ name: "Bot" }));
    registry = new AgentRegistry(agentsDir);
    store = new ContextStore(path.join(root, "contexts"), "orchestrator");

    const meta = store.create("чат");
    meta.activeAgentId = "bot";
    store.save(meta);
    ctxId = meta.id;

    runner = new AgentRunner(
      registry,
      store,
      new SkillRegistry(path.join(root, "skills")),
      agentsDir,
      path.join(root, "system"), // не существует — loadGlobalRules пропустит
      path.join(root, "shared"),
      undefined,
      emit,
      {},
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function forward(ev: unknown) {
    (runner as any).forward(ctxId, "bot", ev);
  }

  test("пустой ответ со stopReason=error → error-событие клиенту, не тихий пропуск", () => {
    forward(makeAssistantEvent({ stopReason: "error", errorMessage: "Provider returned 429 Too Many Requests" }));

    const errors = events.filter((e) => e.type === "error") as Array<{ message: string; error?: { code?: string } }>;
    expect(errors.length).toBe(1);
    expect(errors[0].error?.code).toBe("AGENT_RUN_ERROR");
    expect(errors[0].message).toContain("429");
    // Никакого assistant_end и дельты — раньше это был тихий run_end
    expect(events.some((e) => e.type === "assistant_end")).toBe(false);
    expect(events.some((e) => e.type === "delta")).toBe(false);
  });

  test("пустой ответ со stopReason=error без errorMessage → всё равно error-событие", () => {
    forward(makeAssistantEvent({ stopReason: "error" }));

    const errors = events.filter((e) => e.type === "error");
    expect(errors.length).toBe(1);
    expect((errors[0] as any).message).toBeTruthy();
  });

  test("частичный текст + stopReason=error → assistant_end сохранён И error-событие отправлен", () => {
    forward({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "начало ответа" } });
    forward(makeAssistantEvent({ stopReason: "error", errorMessage: "stream died" }));

    const ends = events.filter((e) => e.type === "assistant_end") as Array<{ text: string }>;
    expect(ends.length).toBe(1);
    expect(ends[0].text).toContain("начало ответа");
    expect(events.filter((e) => e.type === "error").length).toBe(1);
    // Текст попал в хранилище контекста
    const msgs = store.readMessages(ctxId);
    expect(msgs.some((m) => m.role === "assistant" && m.text.includes("начало ответа"))).toBe(true);
  });

  test("обычный пустой toolUse-ответ (stopReason=toolUse) остаётся тихим — не error", () => {
    forward(makeAssistantEvent({ stopReason: "toolUse" }));
    expect(events.filter((e) => e.type === "error").length).toBe(0);
    expect(events.some((e) => e.type === "assistant_end")).toBe(false);
  });

  test("abort (stopReason=aborted, пусто) не порождает error-событие", () => {
    forward(makeAssistantEvent({ stopReason: "aborted" }));
    expect(events.filter((e) => e.type === "error").length).toBe(0);
  });
});