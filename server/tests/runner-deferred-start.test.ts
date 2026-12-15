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
 * Фрагментация thinking-блоков: forward() откладывает message_start assistant
 * до первой НЕПУСТОЙ дельты сегмента. Пустые сегменты (tool-call без text и
 * thinking) не должны порождать ни message_start, ни assistant_end — иначе
 * клиентский стрим-слой копил «зомби»-пузыри (text="", thinking=""), рвущие
 * адьяцентные thinking-группы в buildChatRows.
 *
 * Гарнит тот же, что в runner-forward-error.test.ts: сессии pi SDK не создаём,
 * forward() вызываем напрямую с эмулированными событиями.
 */

function makeStartEvent() {
  return { type: "message_start", message: { role: "assistant", content: [] } };
}

function makeEndEvent(message: Record<string, unknown> = {}) {
  return { type: "message_end", message: { role: "assistant", content: [], ...message } };
}

function textDelta(delta: string) {
  return { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } };
}

function thinkingDelta(delta: string) {
  return { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } };
}

describe("AgentRunner.forward — отложенный message_start (фрагментация thinking)", () => {
  let root: string;
  let agentsDir: string;
  let store: ContextStore;
  let registry: AgentRegistry;
  let events: ServerToClientMessage[];
  let emit: (msg: ServerToClientMessage) => void;
  let runner: AgentRunner;
  let ctxId: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-deferred-start-"));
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

  test("пустой tool-call сегмент → ноль message_start и ноль assistant_end событий", () => {
    forward(makeStartEvent());
    forward(makeEndEvent({ stopReason: "toolUse" }));

    expect(events.filter((e) => e.type === "message_start").length).toBe(0);
    expect(events.filter((e) => e.type === "assistant_end").length).toBe(0);
    expect(events.length).toBe(0);
  });

  test("сегмент с только пустыми дельтами (delta='') → ни message_start, ни assistant_end", () => {
    forward(makeStartEvent());
    forward(textDelta(""));
    forward(thinkingDelta(""));
    forward(makeEndEvent({ stopReason: "toolUse" }));

    expect(events.filter((e) => e.type === "message_start").length).toBe(0);
    expect(events.filter((e) => e.type === "assistant_end").length).toBe(0);
  });

  test("текстовый сегмент → message_start эмитен ДО первой дельты, msgId совпадает", () => {
    forward(makeStartEvent());
    forward(textDelta("привет "));
    forward(textDelta("мир"));
    forward(makeEndEvent({ stopReason: "stop" }));

    const starts = events.filter((e) => e.type === "message_start") as Array<{ msgId: number }>;
    const deltas = events.filter((e) => e.type === "delta") as Array<{ msgId: number; text: string }>;
    const ends = events.filter((e) => e.type === "assistant_end") as Array<{ msgId: number }>;

    expect(starts.length).toBe(1);
    expect(deltas.length).toBe(2);
    expect(ends.length).toBe(1);
    // message_start стоит ПЕРЕД первой дельтой и с тем же msgId
    const startIdx = events.indexOf(starts[0] as never);
    const firstDeltaIdx = events.indexOf(deltas[0] as never);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(firstDeltaIdx).toBeGreaterThan(startIdx);
    expect(starts[0].msgId).toBe(deltas[0].msgId);
    expect(ends[0].msgId).toBe(starts[0].msgId);
    // Двойного message_start на последующих дельтах нет
    expect(events.filter((e) => e.type === "message_start").length).toBe(1);
  });

  test("thinking-сегмент → message_start эмитен до первой thinking_delta, затем assistant_end", () => {
    forward(makeStartEvent());
    forward(thinkingDelta("размышляю…"));
    forward(makeEndEvent({ stopReason: "stop" }));

    const starts = events.filter((e) => e.type === "message_start") as Array<{ msgId: number }>;
    const thinkDeltas = events.filter((e) => e.type === "thinking_delta") as Array<{ msgId: number }>;
    const ends = events.filter((e) => e.type === "assistant_end") as Array<{ msgId: number }>;

    expect(starts.length).toBe(1);
    expect(thinkDeltas.length).toBe(1);
    expect(ends.length).toBe(1);
    expect(events.indexOf(starts[0] as never)).toBeLessThan(events.indexOf(thinkDeltas[0] as never));
    expect(starts[0].msgId).toBe(thinkDeltas[0].msgId);
    expect(ends[0].msgId).toBe(starts[0].msgId);
  });

  test("два сегмента подряд: пустой не эмитит ничего, непустой — полная пара событий", () => {
    // Сегмент 1: tool-call (пустой)
    forward(makeStartEvent());
    forward(makeEndEvent({ stopReason: "toolUse" }));
    // Сегмент 2: текст
    forward(makeStartEvent());
    forward(textDelta("ответ"));
    forward(makeEndEvent({ stopReason: "stop" }));

    const starts = events.filter((e) => e.type === "message_start");
    const ends = events.filter((e) => e.type === "assistant_end");
    expect(starts.length).toBe(1);
    expect(ends.length).toBe(1);
    expect((starts[0] as any).msgId).toBe((ends[0] as any).msgId);
    // В истории Persist только непустой сегмент
    const msgs = store.readMessages(ctxId).filter((m) => m.role === "assistant");
    expect(msgs.length).toBe(1);
    expect(msgs[0].text).toContain("ответ");
  });

  test("эдж: дельта вообще без message_start → ленивый message_start с тем же msgId перед дельтой", () => {
    forward(textDelta("сирота"));
    forward(makeEndEvent({ stopReason: "stop" }));

    const starts = events.filter((e) => e.type === "message_start") as Array<{ msgId: number }>;
    const deltas = events.filter((e) => e.type === "delta") as Array<{ msgId: number }>;
    expect(starts.length).toBe(1);
    expect(deltas.length).toBe(1);
    expect(events.indexOf(starts[0] as never)).toBeLessThan(events.indexOf(deltas[0] as never));
    expect(starts[0].msgId).toBe(deltas[0].msgId);
  });

  test("контент без дельт (extractText из message) → assistant_end сопровождается safety-net message_start", () => {
    forward(makeStartEvent());
    // message_end с контентом прямо в сообщении (pendingText пуст) — без единой дельты
    forward(makeEndEvent({
      stopReason: "stop",
      content: [{ type: "text", text: "текст из события" }],
    }));

    const starts = events.filter((e) => e.type === "message_start");
    const ends = events.filter((e) => e.type === "assistant_end");
    expect(starts.length).toBe(1);
    expect(ends.length).toBe(1);
    expect(events.indexOf(starts[0] as never)).toBeLessThan(events.indexOf(ends[0] as never));
  });
});
