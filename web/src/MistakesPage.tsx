import { useState, useEffect, useCallback } from "react";
import PageHeader from "./components/PageHeader";
import SimpleChat from "./components/SimpleChat";
import { FlowManagerChat } from "./components/FlowManagerChat";
import type { AgentInfo, ClientApi, Message } from "./api";
import { getJSON } from "./api";
import { useFlowManagerApi } from "./hooks/useFlowManagerApi";
import { readFilesAsAttached, toWsFiles, type AttachedFile } from "./components/InputArea";

interface MistakesPageProps {
  analyzedCtxId: string;
  api: ClientApi;
  agents: AgentInfo[];
  /** Тост-канал (WP-R2e/L6) — прокидывается в SimpleChat/FlowManagerChat из App. */
  notify?: (text: string) => void;
}

/** Сырое сообщение из GET /api/contexts/:id/messages. */
interface RawMessage {
  role: Message["role"];
  agentId?: string;
  text: string;
  thinking?: string;
  ts?: number;
}

export default function MistakesPage({ analyzedCtxId, api, agents, notify }: MistakesPageProps) {
  const [analyzedCtx, setAnalyzedCtx] = useState<{ id: string; name: string } | null>(null);
  const [analyzedMessages, setAnalyzedMessages] = useState<Message[]>([]);

  // Hook для flow-manager коммуникации (общий WS App + state)
  const flowManagerApi = useFlowManagerApi({ api, analyzedCtxId });
  // Деструктурируем стабильные колбэки и значения — чтобы зависимости эффектов были точечными
  const {
    getSessionId,
    ensureSession,
    send: sendFlowMessage,
    sessionError,
    messages: flowMessages,
    running: flowRunning,
  } = flowManagerApi;

  // State для FlowManagerChat UI
  const [flowInput, setFlowInput] = useState("");
  const [flowSentText, setFlowSentText] = useState<string | null>(null);
  const [flowAttachedFiles, setFlowAttachedFiles] = useState<AttachedFile[]>([]);

  // WP-G/M4: сброс sentText по факту ответа агента (assistant_end) или приёму
  // сообщения сервером (message_received), а не по !flowRunning — старая схема
  // открывала окно double-send между handleFlowSend и run_start.
  useEffect(() => {
    return api.subscribe((msg) => {
      if (!("ctxId" in msg)) return;
      const sid = getSessionId();
      if (!sid || msg.ctxId !== sid) return;
      if (msg.type === "assistant_end" || msg.type === "message_received") {
        setFlowSentText(null);
      }
    });
  }, [api, getSessionId]);

  // Загрузить информацию об анализируемом контексте и восстановить/создать mistakes сессию
  useEffect(() => {
    getJSON<{ id: string; name: string }>(`/api/contexts/${encodeURIComponent(analyzedCtxId)}`)
      .then((data) => setAnalyzedCtx(data))
      .catch((e) => console.warn("Failed to load analyzed context info:", e));

    // Загрузить историю сообщений анализируемого контекста
    // Фильтруем flow-manager сообщения — они не должны отображаться в истории задачи
    getJSON<{ messages?: RawMessage[] }>(`/api/contexts/${encodeURIComponent(analyzedCtxId)}/messages`)
      .then((data) => {
        const mapped = (data.messages || [])
          .filter((m) => m.agentId !== "flow-manager")
          .map((m, i: number) => ({
            role: m.role,
            agentId: m.agentId,
            text: m.text,
            thinking: m.thinking,
            ts: m.ts || Date.now(),
            id: `msg-${i + 1}`,
          }));
        setAnalyzedMessages(mapped);
      })
      .catch((e) => console.warn("Failed to load analyzed context messages:", e));

    // Восстановить существующую mistakes сессию или создать новую
    // (POST /api/mistakes/sessions find-or-create; in-flight-дедуп внутри хука).
    // Вызывается один раз при монтировании и изменении analyzedCtxId
    void ensureSession();
  }, [analyzedCtxId, ensureSession]);

  const agentName = useCallback(
    (id: string) => agents.find((a) => a.id === id)?.name ?? id,
    [agents]
  );

  // QA-fixes#3: раньше 📎 и вложения игнорировались (onAddFiles=noop, onSend без files).
  // Теперь — тот же путь, что и в главном чате: превью через FileReader, отправка
  // {filename, content} в общем ws-путь flow-сессии (сервер обрабатывает так же).
  const addFlowFiles = useCallback((files: FileList | File[]) => {
    readFilesAsAttached(files, (f) => setFlowAttachedFiles((prev) => [...prev, f]));
  }, []);

  // Отправка сообщения flow-manager (создаёт сессию при первом сообщении)
  const handleFlowSend = useCallback(
    async (text: string, files?: AttachedFile[]) => {
      if (!text.trim() && !files?.length) return;
      setFlowSentText(text);
      setFlowInput("");

      let sessionId = getSessionId();
      // Если сессия ещё не создана — find-or-create и используем возвращённый ID.
      // Ошибку создания показывает баннер (sessionError) — sentText сбрасываем,
      // чтобы кнопка не залипла в disabled навсегда.
      if (!sessionId) {
        sessionId = await ensureSession();
        if (!sessionId) {
          setFlowSentText(null);
          return;
        }
      }

      // Отправить сообщение через WebSocket (files → ws-контракт {filename, content}).
      // iter4 #4/W1: evictedOlder=true — вытеснено СТАРОЕ из переполненного outbox,
      // текущее сообщение в очереди и уйдёт при реконнекте; sentText сбрасываем
      // (composer разблокирован), тост — инфо про вытесненное. Чисто queued —
      // молча ок: sentText-guard снимётся по message_received после flush.
      const res = sendFlowMessage({ type: "message", ctxId: sessionId, text, files: toWsFiles(files) });
      if (!res.delivered && res.evictedOlder) {
        setFlowSentText(null);
        notify?.("Очередь переполнена — самое старое сообщение удалено");
      }
    },
    [getSessionId, ensureSession, sendFlowMessage, notify]
  );

  return (
    <div className="flex h-dvh flex-col bg-slate-900 text-slate-100">
      {/* Заголовок */}
      <PageHeader
        title="Работа над ошибками"
        onBack={() => {
          window.location.hash = "";
        }}
      />

      {/* Основной контент */}
      <div className="flex flex-1 w-full overflow-hidden">
        {/* Левая панель: история анализируемого контекста */}
        <div className="flex min-h-0 h-full w-1/2 flex-col border-r border-slate-800 bg-slate-950">
          <SimpleChat
            messages={analyzedMessages}
            msgIds={analyzedMessages.map((m, i) => m.id ?? `msg-${i}`)}
            agentName={agentName}
            notify={notify}
          />
          {/* Sticky bottom header */}
          <div className="border-t border-slate-800 bg-slate-950 p-3">
            <h2 className="text-sm font-bold text-slate-200">
              История: {analyzedCtx ? analyzedCtx.name : analyzedCtxId}
            </h2>
          </div>
        </div>

        {/* Правая панель: чат с flow-manager */}
        <div className="flex min-h-0 h-full w-1/2 flex-col bg-slate-950">
          {/* WP-G/M5: ошибка открытия/создания сессии видна пользователю */}
          {sessionError && (
            <div className="border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
              {sessionError}
            </div>
          )}
          {/* WP-R2f: dead-prop ctxId убран из FlowManagerChat (компонент его не использовал) */}
          <FlowManagerChat
            api={api}
            messages={flowMessages}
            runningAgentId={flowRunning ? "flow-manager" : null}
            agentName={agentName}
            skills={[]}
            appliedSkills={[]}
            input={flowInput}
            onInputChange={setFlowInput}
            sentText={flowSentText}
            setSentText={setFlowSentText}
            attachedFiles={flowAttachedFiles}
            setAttachedFiles={setFlowAttachedFiles}
            onAddFiles={addFlowFiles}
            onSend={(text, files) => {
              // Асинхронный handleFlowSend сам обрабатывает исход outbox внутри (iter4 #4/W1),
              // поэтому результат сюда не пробрасываем (void — useChatSend не трогает).
              void handleFlowSend(text, files);
            }}
            onApplySkills={() => {}}
            notify={notify}
            onAbort={() =>
              sendFlowMessage({
                type: "abort",
                ctxId: getSessionId() ?? analyzedCtxId,
              })
            }
          />
        </div>
      </div>
    </div>
  );
}
