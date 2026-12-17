import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON, postJSON } from "../api";
import type { ClientApi, Message, SendResult, ServerMsg } from "../api";
import { useMessageStreamer } from "./useMessageStreamer";

/** Сырое сообщение из GET /api/contexts/:id/messages. */
interface RawMessage {
  role: Message["role"];
  agentId?: string;
  text: string;
  thinking?: string;
  ts?: number;
}

/** Ответ POST /api/mistakes/sessions (find-or-create). */
interface MistakesSessionInfo {
  id: string;
  name: string;
  analyzedCtxId: string;
  found: boolean;
}

interface UseFlowManagerApiOptions {
  api: ClientApi;
  analyzedCtxId: string;
}

export function useFlowManagerApi({ api, analyzedCtxId }: UseFlowManagerApiOptions) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  /** Ошибка открытия/создания сессии (_WP-G: раньше глоталась в console.error). */
  const [sessionError, setSessionError] = useState<string | null>(null);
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

  /** Загрузить историю существующей сессии (found=true). */
  const loadHistory = useCallback(
    async (id: string): Promise<void> => {
      try {
        const msgsData = await getJSON<{ messages?: RawMessage[] }>(
          `/api/contexts/${encodeURIComponent(id)}/messages`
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
    },
    [replaceMessages]
  );

  // Клиентский in-flight-кэш (WP-G/M5): два быстрых вызова до резолва sessionId
  // делят ОДИН запрос вместо двух POST'ов, где второй затирал бы первую сессию.
  // Серверная сторона race уже закрыта in-flight-кэшем (WP-D/M2).
  const sessionPromiseRef = useRef<Promise<string | null> | null>(null);

  /**
   * Найти или создать mistakes-сессию анализируемого контекста.
   * WP-G: единый POST /api/mistakes/sessions {analyzedCtxId} (find-or-create;
   * deprecated GET work-on-mistakes-алиас больше не вызываем — сервер удалит его
   * после переезда фронта). При found=true подгружается история сообщений.
   */
  const ensureSession = useCallback(async (): Promise<string | null> => {
    if (sessionPromiseRef.current) return sessionPromiseRef.current;
    const p = (async () => {
      try {
        const data = await postJSON<MistakesSessionInfo>("/api/mistakes/sessions", {
          analyzedCtxId,
        });
        setSessionError(null);
        setSessionId(data.id);
        if (data.found) await loadHistory(data.id);
        return data.id;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("Failed to load/create mistakes session:", e);
        setSessionError(`Не удалось открыть «Работу над ошибками»: ${msg}`);
        return null;
      } finally {
        sessionPromiseRef.current = null;
      }
    })();
    sessionPromiseRef.current = p;
    return p;
  }, [analyzedCtxId, loadHistory]);

  const getSessionId = useCallback((): string | null => sessionIdRef.current, []);

  // Отправка через общий сокет: при отсутствии соединения сообщение уйдёт в outbox.
  // iter4 #4/W1: пробрасываем SendResult (evictedOlder ≠ lost — см. api.ts).
  const send = useCallback(
    (message: { type: string; ctxId?: string; text?: string; files?: { filename: string; content: string }[] }): SendResult => {
      return apiSend(message);
    },
    [apiSend]
  );

  // Возвращаем значения (а не функции-обёртки), чтобы потребители реагировали на
  // изменения state'-reactивно; getSessionId остаётся функцией (стабильный ref-ридер).
  return {
    /** Найти-or-создать сессию (ideмпотентно, in-flight-дедуп). */
    ensureSession,
    getSessionId,
    send,
    /** Текст ошибки создания/открытия сессии (null — ок). */
    sessionError,
    /** Текущие сообщения сессии flow-manager. */
    messages: flowMessages,
    /** Идёт ли сейчас выполнение flow-manager. */
    running: flowRunning,
  };
}