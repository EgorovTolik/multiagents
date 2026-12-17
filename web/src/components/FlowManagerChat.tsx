import { useCallback } from "react";
import type { ClientApi, Message, SendResult, SkillInfo } from "../api";
import { ChatHeader } from "./ChatHeader";
import { InputArea, type AttachedFile } from "./InputArea";
import { ChatSurface, useChatSend } from "./ChatCore";

export interface FlowManagerChatProps {
  // WP-R2f/rerun#17: мёртвый prop `ctxId` убран — компонент его не читал
  // (id сессии живёт в MistakesPage и прокидывается в sendFlowMessage напрямую);
  // synthetic-ctx для ChatHeader собирается внутри.
  api: ClientApi;
  messages: Message[];
  runningAgentId: string | null;
  agentName?: (id: string) => string;
  skills: SkillInfo[];
  appliedSkills: string[];
  input: string;
  onInputChange: (value: string) => void;
  sentText: string | null;
  setSentText: (value: string | null) => void;
  attachedFiles: AttachedFile[];
  setAttachedFiles: React.Dispatch<React.SetStateAction<AttachedFile[]>>;
  onAddFiles: (files: FileList | File[]) => void;
  /**
   * Отправка сообщения; результат SendResult (iter4 #4/W1) либо void —
   * асинхронные потребители обрабатывают исход сами (см. useChatSend).
   */
  onSend: (text: string, files?: AttachedFile[]) => SendResult | void;
  onApplySkills: (ids: string[]) => void;
  onAbort: () => void;
  /** Тост-канал (WP-R2e/L6): «Скопировано» в строках + тост offline-очереди. */
  notify?: (text: string) => void;
}

/**
 * Чат «Работа над ошибками» (mistakes). WP-G/H2: область сообщений и отправка —
 * общий ChatCore (ChatSurface + useChatSend); здесь остаются только header с
 * синтетическим ctx и прокидка props. Lightbox теперь работает (раньше NOOP),
 * connected-check унифицирован в useChatSend. ☰-кнопка скрыта: у mistakes-страницы
 * два панеля, сайдбара контекстов нет.
 */
export function FlowManagerChat({
  api,
  messages,
  runningAgentId,
  agentName: propAgentName,
  skills,
  appliedSkills,
  input,
  onInputChange,
  sentText,
  setSentText,
  attachedFiles,
  setAttachedFiles,
  onAddFiles,
  onSend,
  onApplySkills,
  onAbort,
  notify,
}: FlowManagerChatProps) {
  const handleSend = useChatSend({
    input,
    attachedFiles,
    sentText,
    connected: api.status === "connected",
    onSend,
    onInputChange,
    setSentText,
    setAttachedFiles,
    notify,
  });

  // ─── Имя агента по ID — используем переданный resolver или fallback на flow-manager ──
  const defaultAgentName = useCallback((id: string) => id, []);
  const agentName = propAgentName ?? defaultAgentName;

  return (
    <div className="flex flex-1 flex-col min-h-0">
      <ChatHeader
        ctx={{
          id: "flow-manager-chat",
          name: "Агент",
          createdAt: 0,
          activeAgentId: "flow-manager",
          handoffs: [],
        }}
        running={runningAgentId ? { agentId: runningAgentId } : null}
        pending={null}
        wsStatus={api.status}
        onCancelHandoff={() => {}}
        onAbort={onAbort}
        showAgentInfo={true}
        agentName={agentName}
      />

      <ChatSurface
        messages={messages}
        runningAgentId={runningAgentId}
        agentName={agentName}
        onAddFiles={onAddFiles}
        emptyHint={`Напиши сообщение — диалог начнётся с ${agentName("flow-manager")}`}
        footer={
          <InputArea
            input={input}
            onInputChange={onInputChange}
            onSend={handleSend}
            onAddFiles={onAddFiles}
            attachedFiles={attachedFiles}
            onRemoveFile={(i) => setAttachedFiles((prev) => prev.filter((_, j) => j !== i))}
            placeholder={`Сообщение для ${agentName("flow-manager")}`}
            disabled={
              (input.trim() === "" && attachedFiles.length === 0) ||
              // WP-R2b/D1: при !connected отправка НЕ блокируется — сообщение уйдёт
              // в offline-outbox и встанет в очередь (тост даёт useChatSend)
              sentText !== null
            }
            sentText={sentText}
            skills={skills}
            appliedSkills={appliedSkills}
            onApplySkills={onApplySkills}
            skillsDisabled={api.status !== "connected"}
          />
        }
        notify={notify}
      />
    </div>
  );
}