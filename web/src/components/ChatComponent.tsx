import { useCallback } from "react";
import type { AgentInfo, ClientApi, ContextMeta, Handoff, Message, SendResult, SkillInfo } from "../api";
import { ChatHeader } from "./ChatHeader";
import { InputArea, type AttachedFile } from "./InputArea";
import { ChatSurface, useAutoFocusInput, useChatSend } from "./ChatCore";

export interface ChatComponentProps {
  /** ID активного контекста */
  ctxId: string;
  /** Метаданные контекста для хедера */
  context: ContextMeta;
  /** Список всех агентов (для названий) */
  agents: AgentInfo[];
  /** API-клиент WebSocket */
  api: ClientApi;
  /** Сообщения для отображения */
  messages: Message[];
  /** Активная цепочка выполнения в этом чате (agentId или null) */
  runningAgentId: string | null;
  /** Ожидающая передача управления */
  pending: Handoff | null;
  /** ID агента, который занят в другом чате (если этот чат ждёт) */
  waitingAgentId?: string | null;
  /** Количество восстановлений цепочки в этом чате */
  recoveryCount?: number;
  /** Колбэк открытия модалки истории восстановлений */
  onOpenRecoveryModal?: () => void;
  /** Прогресс активного плана (null если плана нет) */
  planProgress?: import("../api").PlanProgress | null;
  /** Колбэк открытия редактора плана */
  onOpenPlanEditor?: () => void;
  /** Доступные навыки */
  skills: SkillInfo[];
  /** Применённые навыки */
  appliedSkills: string[];
  /** Текст ввода (controlled) */
  input: string;
  onInputChange: (value: string) => void;
  /** Временное состояние "отправлено" */
  sentText: string | null;
  setSentText: (value: string | null) => void;
  /** Прикреплённые файлы (controlled) */
  attachedFiles: AttachedFile[];
  setAttachedFiles: React.Dispatch<React.SetStateAction<AttachedFile[]>>;

  /** Колбэк добавления файлов */
  onAddFiles: (files: FileList | File[]) => void;
  /**
   * Колбэк для отправки сообщения; результат SendResult (iter4 #4/W1) либо void
   * (асинхронные потребители обрабатывают исход сами, см. useChatSend).
   */
  onSend: (text: string, files?: AttachedFile[]) => SendResult | void;
  /** Колбэк применения навыков */
  onApplySkills: (ids: string[]) => void;
  /** Колбэк отмены передачи */
  onCancelHandoff: () => void;
  /** Колбэк прерывания выполнения */
  onAbort: () => void;
  /** Опциональный колбэк закрытия сессии (кнопка в хедере) */
  onClose?: () => void;
  /** Показывать ли информацию об агенте в хедере */
  showAgentInfo?: boolean;
  /** Открытие сайдбара контекстов (мобильный ☰). Не задан → кнопка скрыта. */
  onOpenSidebar?: () => void;
  /** Тост-канал (WP-R2e/L6): «Скопировано» в строках + тост offline-очереди. */
  notify?: (text: string) => void;
}

export function ChatComponent({
  ctxId,
  context,
  agents,
  api,
  messages,
  runningAgentId,
  pending,
  waitingAgentId,
  recoveryCount = 0,
  onOpenRecoveryModal,
  planProgress,
  onOpenPlanEditor,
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
  onCancelHandoff,
  onAbort,
  onClose,
  showAgentInfo = true,
  onOpenSidebar,
  notify,
}: ChatComponentProps) {
  // WP-G/H2: скролл/строки/lightbox/handleSend — общий ChatSurface + хуки ChatCore.
  const inputAutoFocus = useAutoFocusInput(runningAgentId, input);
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

  // ─── Имя агента по ID ─────────────────────────────────────────────────────
  const agentName = useCallback(
    (id: string) => agents.find((a) => a.id === id)?.name ?? id,
    [agents]
  );

  // ─── Колбэки строк сообщений ──────────────────────────────────────────────
  const handleTruncate = useCallback(
    (idx: number) => {
      if (!confirm("Удалить историю начиная с этого сообщения?")) return;
      // Отправка команды через props callback или напрямую через api
      api.send({ type: "truncate_history", ctxId, fromIndex: idx });
    },
    [ctxId, api]
  );

  return (
    <div className="flex flex-1 flex-col min-h-0">
      <ChatHeader
        ctx={context}
        running={runningAgentId ? { ctxId, agentId: runningAgentId } : null}
        pending={pending}
        wsStatus={api.status}
        recoveryCount={recoveryCount}
        onOpenRecoveryModal={onOpenRecoveryModal}
        planProgress={planProgress}
        onOpenPlanEditor={onOpenPlanEditor}
        onOpenSidebar={onOpenSidebar}
        onCancelHandoff={onCancelHandoff}
        onAbort={onAbort}
        onClose={onClose}
        showAgentInfo={showAgentInfo}
        agentName={agentName}
      />

      {/* Pending handoff banner */}
      {pending && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-5 py-2 text-xs text-amber-300">
          ⏳ Запланирована передача: {agentName(pending.from)} → {agentName(pending.to)} —{" "}
          {pending.reason}
        </div>
      )}

      <ChatSurface
        messages={messages}
        runningAgentId={runningAgentId}
        agentName={agentName}
        onTruncate={handleTruncate}
        onAddFiles={onAddFiles}
        emptyHint="Напиши сообщение — диалог начнётся с оркестратора"
        bottomBanner={
          waitingAgentId ? (
            <div className="border-t border-sky-500/30 bg-sky-500/10 px-4 py-2 text-xs text-sky-300">
              ⏳ {agentName(waitingAgentId)} занят в другом чате — ход начнётся после освобождения…
            </div>
          ) : undefined
        }
        footer={
          <InputArea
            input={input}
            onInputChange={onInputChange}
            onSend={handleSend}
            onAddFiles={onAddFiles}
            attachedFiles={attachedFiles}
            onRemoveFile={(i) => setAttachedFiles((prev) => prev.filter((_, j) => j !== i))}
            placeholder={`Сообщение для: ${agentName(context.activeAgentId)}`}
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
            autoFocus={inputAutoFocus}
          />
        }
        notify={notify}
      />
    </div>
  );
}