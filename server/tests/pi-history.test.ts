/**
 * WP-15: тест-страховка адаптера инъекции истории (src/pi-history.ts).
 * Проверяет контракт «типизация без смены поведения»:
 *  - инъекция в обычную мок-сессию происходит (messages заменяются);
 *  - отсутствующее/битое поле structure не бросает, а возвращает false.
 */

import { describe, test, expect } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { injectRestoredHistory, type RestoredHistoryEntry } from "../src/pi-history";

function mockSession(initialMessages: unknown[]): AgentSession {
  // Мок-сессия повторяет структуру, на которую ссылается adapter:
  // agent.state.messages — пары accessor'ов pi-SDK (здесь обычное поле).
  return {
    agent: { state: { messages: initialMessages } },
  } as unknown as AgentSession;
}

const entries: RestoredHistoryEntry[] = [
  { role: "user", text: "привет" },
  { role: "assistant", text: "здравствуй" },
];

describe("injectRestoredHistory (WP-15)", () => {
  test("инжектирует историю в transcript сессии и возвращает true", () => {
    const session = mockSession([{ role: "stale", content: [] }]);
    const result = injectRestoredHistory(session, entries);
    expect(result).toBe(true);
    expect((session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "привет" }] },
      { role: "assistant", content: [{ type: "text", text: "здравствуй" }] },
    ]);
  });

  test("пустая история — замена на пустой массив, без броска", () => {
    const session = mockSession([{ role: "x" }]);
    expect(injectRestoredHistory(session, [])).toBe(true);
    const msgs = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    expect(msgs).toEqual([]);
  });

  test("нет поля agent — false, не бросает", () => {
    const session = {} as AgentSession;
    expect(() => injectRestoredHistory(session, entries)).not.toThrow();
    expect(injectRestoredHistory(session, entries)).toBe(false);
  });

  test("нет state.messages (структура SDK изменилась) — false, не бросает", () => {
    const session = { agent: { state: {} } } as unknown as AgentSession;
    expect(() => injectRestoredHistory(session, entries)).not.toThrow();
    expect(injectRestoredHistory(session, entries)).toBe(false);
  });

  test("messages не массив — false, не бросает", () => {
    const session = { agent: { state: { messages: "broken" } } } as unknown as AgentSession;
    expect(injectRestoredHistory(session, entries)).toBe(false);
  });
});