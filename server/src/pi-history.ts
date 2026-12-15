/**
 * WP-15: инъекция восстановленной истории сообщений в pi-сессию.
 *
 * Зависимость от private-структуры SDK @earendil-works/pi-coding-agent v0.84.x:
 * `AgentSession.agent.state.messages` — сеттер pi-agent-core `AgentState.messages`.
 * Публичного экспорта «впрыснуть историю в уже созданную сессию» у SDK нет:
 *   - `SessionManager.appendMessage()` работает только ДО createAgentSession
 *     (восстановление идёт через buildSessionContext() → agent.state.messages = ...);
 *   - переход на него изменил бы рантайм-форму инжектируемых сообщений
 *     (серилизация через session-entries), что для WP-15 недопустимо
 *     (типизация без смены поведения).
 * Поэтому приём изолирован здесь: явный structural-guard — если структура
 * SDK изменится и поля не окажется, функция вернёт false вместо броска,
 * и вызывающий сторона залоггирует предупреждение.
 *
 * Тест-страховка: tests/pi-history.test.ts (мок-сессии: инъекция происходит,
 * отсутствующее поле / битая структура не бросают).
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Восстановленное сообщение: роль и текст (подмножество ContextStore Message). */
export interface RestoredHistoryEntry {
  role: "user" | "assistant";
  text: string;
}

/** Форма одного сообщения в transcript'е pi-сессии (только текстовые блоки). */
interface TranscriptTextMessage {
  role: string;
  content: Array<{ type: "text"; text: string }>;
}

/**
 * Минимальный structural-вид на `AgentSession.agent.state` (pi-agent-core AgentState):
 * accessor-свойство `messages`, куда SDK присваивает массив transcript'а.
 * Источник: pi-agent-core dist/types.d.ts — `set messages(messages: AgentMessage[])`.
 */
interface SessionTranscriptView {
  agent?: { state?: { messages?: unknown } };
}

/**
 * Заменить transcript сессии восстановленной историей.
 * @returns true — инъекция выполнена; false — структура сессии неожиданная
 *          (поля нет / messages не массив), история пропущена без броска.
 */
export function injectRestoredHistory(session: AgentSession, entries: RestoredHistoryEntry[]): boolean {
  const view = session as unknown as SessionTranscriptView;
  const state = view.agent?.state;
  if (!state) return false;
  // Guard: сеттер существует только если getter уже вернул массив (свежая сессия → []).
  if (!Array.isArray(state.messages)) return false;
  const mapped: TranscriptTextMessage[] = entries.map((m) => ({
    role: m.role,
    content: [{ type: "text", text: m.text }],
  }));
  // Прямое присваивание — тот же путь, что и внутри SDK (sdk.js: agent.state.messages = ...).
  (state as { messages: TranscriptTextMessage[] }).messages = mapped;
  return true;
}