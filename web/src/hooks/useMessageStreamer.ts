import { useCallback, useMemo, useReducer, useRef } from "react";
import type { Message, ServerMsg } from "../api";

/**
 * События стрима ассистента, обрабатываемые стримером.
 * Дедупликация трёх копий логики «findIndex по msgId → copy → patch → fallback
 * создать пузырь» (App.tsx / LearningPage.tsx / useFlowManagerApi.ts) — WP-13.
 */
export type StreamMsg = Extract<
  ServerMsg,
  { type: "message" | "message_start" | "delta" | "thinking_delta" | "assistant_end" }
>;

export interface MessageStreamer {
  /** Объединённый список: подтверждённая история + активные пузыри стрима (порядок сохраняется). */
  messages: Message[];
  /** Обработать одно стрим-событие. Фильтрацию по ctxId выполняет потребитель. */
  handleStreamEvent: (msg: StreamMsg) => void;
  /** Полная замена истории (context_loaded / смена контекста); стрим сбрасывается. */
  replaceMessages: (messages: Message[]) => void;
}

function makeBubble(agentId: string, msgId: number, text: string, thinking?: string): Message {
  const bubble: Message = { role: "assistant", agentId, msgId, text, ts: Date.now() };
  if (thinking) bubble.thinking = thinking;
  return bubble;
}

/**
 * WP-13 блоки 1–2: один стример вместо четырёх копий.
 *
 * Структура данных — два слоя (structural sharing):
 *  - `committed` — подтверждённые сообщения (история), во время стрима не меняется;
 *  - `streaming` — активные пузыри (message_start…assistant_end), их обычно ≤1.
 *
 * На каждый токен (delta/thinking_delta) патчится объект пузыря внутри маленького
 * массива streaming: копия хвоста O(активные стримы) ≈ O(1), а не O(n) scan+copy
 * по всей истории. Слияние двух слоёв кэшируется по `version` — рендер даёт
 * новый массив-снимок для React, но только при изменении.
 *
 * Семантика fallback-пузырей и patch-правил сохранена 1-в-1 из трёх исходных копий:
 *  - delta без message_start → пузырь с text = delta;
 *  - thinking_delta без message_start → пузырь с text="" и thinking = delta;
 *  - assistant_end без пузыря → пузырь с финальными text/thinking;
 *  - assistant_end по существующему: text = msg.text || накопленный, ts обновляется;
 *  - «message»-событие во время стрима сначала flush'ит пузыри в историю (порядок).
 */
export function useMessageStreamer(): MessageStreamer {
  const committedRef = useRef<Message[]>([]);
  const streamingRef = useRef<Message[]>([]);
  // Счётчик версий: refs — источник истины (синхронное read-modify-write без
  // stale-closure при нескольких событиях подряд до ре-рендера), version — триггер рендера.
  const [version, bump] = useReducer((x: number) => x + 1, 0);

  /** Перенести активные пузыри стрима в подтверждённую историю (сохраняя порядок). */
  const flush = useCallback(() => {
    if (streamingRef.current.length === 0) return;
    committedRef.current = [...committedRef.current, ...streamingRef.current];
    streamingRef.current = [];
  }, []);

  const handleStreamEvent = useCallback(
    (msg: StreamMsg) => {
      switch (msg.type) {
        case "message": {
          // Новое сообщение истории — сначала flush активных пузырей, чтобы порядок не сломался.
          flush();
          committedRef.current = [...committedRef.current, msg.message];
          bump();
          return;
        }
        case "message_start": {
          flush();
          streamingRef.current = [
            ...streamingRef.current,
            { role: "assistant", agentId: msg.agentId, msgId: msg.msgId, text: "", ts: Date.now() },
          ];
          bump();
          return;
        }
        case "delta":
        case "thinking_delta":
        case "assistant_end": {
          const list = streamingRef.current;
          let idx = -1;
          for (let i = list.length - 1; i >= 0; i--) {
            const m = list[i];
            if (m.role === "assistant" && m.agentId === msg.agentId && m.msgId === msg.msgId) {
              idx = i;
              break;
            }
          }
          if (idx < 0) {
            // Fallback: событие без message_start (или после flush/reload) — создаём пузырь.
            // Guard от дублей при ресинке: если пограничный сегмент успел персиститься
            // в историю до readMessages (load_context посреди рана), то assistant_end
            // приходит уже ПОСЛЕ ресинка — стрим-слой пуст, пузыря нет, а сегмент уже
            // лежит хвостом в committedRef. Проверка хвоста O(1): совпадение по
            // (agentId, text, thinking при непустом) → сегмент уже в истории,
            // дубль-пузырь не создаём. Сравнение строгое и только по хвосту —
            // ложные срабатывания на середине истории исключены.
            if (msg.type === "assistant_end") {
              const committed = committedRef.current;
              const last = committed[committed.length - 1];
              if (
                last &&
                last.role === "assistant" &&
                last.agentId === msg.agentId &&
                last.text === msg.text &&
                (!msg.thinking || (last.thinking ?? "") === msg.thinking)
              ) {
                return;
              }
            }
            const bubble =
              msg.type === "thinking_delta"
                ? makeBubble(msg.agentId, msg.msgId, "", msg.text)
                : msg.type === "delta"
                  ? makeBubble(msg.agentId, msg.msgId, msg.text)
                  : makeBubble(msg.agentId, msg.msgId, msg.text, msg.thinking);
            streamingRef.current = [...list, bubble];
          } else {
            const prev = list[idx];
            let next: Message;
            if (msg.type === "delta") {
              next = { ...prev, text: prev.text + msg.text };
            } else if (msg.type === "thinking_delta") {
              next = { ...prev, thinking: (prev.thinking ?? "") + msg.text };
            } else {
              // assistant_end: финальный текст приоритетнее накопленного, ts обновляем (как в оригиналах).
              next = {
                role: "assistant",
                agentId: msg.agentId,
                msgId: msg.msgId,
                text: msg.text || prev.text,
                thinking: msg.thinking || prev.thinking || undefined,
                ts: Date.now(),
              };
            }
            if (idx === list.length - 1) {
              // Хвостовой пузырь (типичный случай) — in-place замена в маленьком массиве.
              list[idx] = next;
            } else {
              streamingRef.current = [...list.slice(0, idx), next, ...list.slice(idx + 1)];
            }
          }
          bump();
          return;
        }
      }
    },
    [flush]
  );

  const replaceMessages = useCallback((messages: Message[]) => {
    committedRef.current = messages;
    streamingRef.current = [];
    bump();
  }, []);

  const messages = useMemo(
    () => (streamingRef.current.length > 0 ? [...committedRef.current, ...streamingRef.current] : committedRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [version]
  );

  return { messages, handleStreamEvent, replaceMessages };
}