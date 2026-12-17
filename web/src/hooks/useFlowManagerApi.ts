import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON, authHeader } from "../api";
import type { ClientApi, Message, ServerMsg } from "../api";
import { useMessageStreamer } from "./useMessageStreamer";

/** Сырое сообщение из GET /api/contexts/:id/messages. */
interface RawMessage {
  role: Message["role"];
  agentId?: string;
  text: string;
  thinking?: string;
  ts?: number;
}

interface UseFlowManagerApiOptions {
  api: ClientApi;
  analyzedCtxId: string;
}

export function useFlowManagerApi({ api, analyzedCtxId }: UseFlowManagerApiOptions) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [flowRunning, setFlowRunning] = useState(false);
  /** WP-13: общий стример вместо копии логики delta/thinking_delta/assistant_end. */
  const { messages: flowMessages, handleStreamEvent, replaceMessages } = useMessageStreamer();

  // Стабильное чтение текущего id сессии через ref — без stale closure и без deps на state
  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;

  // WP-11: отдельная WebSocket-сессия убрана — слушаем общий сокет App через
  // api.subscribe с фильтрацией по ctxId mistakes-сессии. send делегируется в
  // api.send (offline-outbox и backoff реконнекта — общие).
  const { subscribe, send: apiSend } = api;

  useEffect(() => {
    return subscribe((msg: ServerMsg) => {
      const currentSessionId = sessionIdRef.current;

      // Фильтрация по ctxId mistakes session
      if (
        !currentSessionId ||
        typeof msg !== "object" ||
        !("ctxId" in msg) ||
        msg.ctxId !== currentSessionId
      ) {
        return;
      }

      switch (msg.type) {
        case "message":
        case "message_start":
        case "delta":
        case "thinking_delta":
        case "assistant_end":
          handleStreamEvent(msg);
          break;
        case "run_start":
          setFlowRunning(true);
          break;
        case "run_end":
          setFlowRunning(false);
          break;
      }
    });
  }, [subscribe, handleStreamEvent]);

  const loadExistingSession = useCallback(async (): Promise<string | null> => {
    try {
      // GET endpoint: find existing or create new
      const response = await fetch(`/api/work-on-mistakes/sessions/${analyzedCtxId}`, { headers: authHeader() });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }

      const data = await response.json();
      setSessionId(data.id);

      // If existing session was found, load its messages
      if (data.found) {
        try {
          const msgsData = await getJSON<{ messages?: RawMessage[] }>(
            `/api/contexts/${encodeURIComponent(data.id)}/messages`
          );
          // Все сообщения в mistakes сессии относятся к flow-manager диалогу,
          // даже если agentId был сброшен на orchestrator во время тестирования
          const mapped: Message[] = (msgsData.messages || []).map((m, i: number) => ({
            role: m.role,
            agentId: m.agentId,
            text: m.text,
            thinking: m.thinking,
            ts: m.ts || Date.now(),
            id: `msg-${i + 1}`,
          }));
          replaceMessages(mapped);
        } catch (e) {
          console.warn("Failed to load existing mistakes session messages:", e);
        }
      }

      return data.id;
    } catch (error: any) {
      console.error("Failed to load/create mistakes session:", error.message || error);
      return null;
    }
  }, [analyzedCtxId, replaceMessages]);

  const createSession = useCallback(async (): Promise<string | null> => {
    try {
      const response = await fetch("/api/work-on-mistakes/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader() },
        body: JSON.stringify({ analyzedCtxId }),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }

      const data = await response.json();
      setSessionId(data.id);
      return data.id;
    } catch (error: any) {
      console.error("Failed to create mistakes session:", error.message || error);
      return null;
    }
  }, [analyzedCtxId]);

  const getSessionId = useCallback((): string | null => sessionIdRef.current, []);

  // Отправка через общий сокет: при отсутствии соединения сообщение уйдёт в outbox.
  const send = useCallback(
    (message: { type: string; ctxId?: string; text?: string }) => {
      apiSend(message);
    },
    [apiSend]
  );

  // Возвращаем значения (а не функции-обёртки), чтобы потребители реагировали на
  // изменения state'-reactивно; getSessionId остаётся функцией (стабильный ref-ридер).
  return {
    createSession,
    loadExistingSession,
    getSessionId,
    send,
    /** Текущие сообщения сессии flow-manager. */
    messages: flowMessages,
    /** Идёт ли сейчас выполнение flow-manager. */
    running: flowRunning,
  };
}