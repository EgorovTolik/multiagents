import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { Message, SendResult } from "../api";
import { MessageRow, messageKey } from "./MessageRow";
import { buildChatRows, ThinkingGroupRow, type ChatRow } from "./ChatRows";
import { Lightbox } from "./Lightbox";
import type { AttachedFile } from "./InputArea";

/**
 * WP-G/H2 (ChatCore-дедуп): общая «середина» чата для ChatComponent (главный/обучение)
 * и FlowManagerChat (mistakes) — ~85% дубля (скролл, drag&drop overlay, streamingIdx-
 * эвристика, рендер строк, кнопка «к последнему», lightbox). Правки скролла/стрима
 * теперь в ОДНОМ месте; lightbox и connected-check работают во всех чатах.
 *
 * Форма минимально-инвазивная: ChatSurface — Presentational-компонент со слотами
 * (bottomBanner/footer), хуки useStreamingIdx/useChatSend/useAutoFocusInput —
 * для differing-логики (автофокус, header, баннеры) остаются в самих чатах.
 * SimpleChat намеренно НЕ подключён: read-only история без стрима/drag&drop/отправки,
 * свои классы контейнера — переиспользование насилует форму (см. отчёт, долг).
 */

// Стабильная no-op-ссылка для memo(MessageRow): inline-стрелка ломала бы мемоизацию.
const NOOP = () => {};

/** Индекс стримящегося сообщения (эвристика «последний пузырь заканчивается на …»). */
export function useStreamingIdx(messages: Message[], runningAgentId: string | null): number {
  const lastMsg = messages[messages.length - 1];
  return useMemo(() => {
    if (!runningAgentId) return -1;
    if (lastMsg?.role === "assistant" && lastMsg.agentId === runningAgentId) {
      if (lastMsg.text.endsWith("…") || (lastMsg.text === "" && !!lastMsg.thinking)) {
        return messages.length - 1;
      }
    }
    return -1;
  }, [messages, runningAgentId, lastMsg]);
}

interface UseChatSendOptions {
  input: string;
  attachedFiles: AttachedFile[];
  sentText: string | null;
  /**
   * WS-соединение установлено? Нет → сообщение всё равно уходит через api.send
   * (offline-outbox useServer'а) + тост «Нет соединения — сообщение в очереди».
   */
  connected: boolean;
  /**
   * Отправка сообщения. Возвращает SendResult (iter4 #4/W1) либо void (асинхронные
   * потребители вроде handleFlowSend обрабатывают результат сами). evictedOlder=true
   * означает «вытеснено СТАРОЕ, текущее в очереди» — не потеря current.
   */
  onSend: (text: string, files?: AttachedFile[]) => SendResult | void;
  onInputChange: (value: string) => void;
  setSentText: (value: string | null) => void;
  setAttachedFiles: Dispatch<SetStateAction<AttachedFile[]>>;
  /** Тост-канал (WP-R2e/L6): «Нет соединения — сообщение в очереди». Опционально. */
  notify?: (text: string) => void;
}

/** iter4 #9: watchdog sentText — сколько ждём ack от сервера до тоста-предупреждения. */
const SENT_TEXT_ACK_TIMEOUT_MS = 15_000;

/** Общий handleSend обоих чатов: trim-guard, sentText-guard, очистка. */
export function useChatSend({
  input,
  attachedFiles,
  sentText,
  connected,
  onSend,
  onInputChange,
  setSentText,
  setAttachedFiles,
  notify,
}: UseChatSendOptions): () => void {
  return useCallback(() => {
    const text = input.trim();
    if ((!text && attachedFiles.length === 0) || sentText !== null) return;
    // WP-R2b/D1: молчаливый connected-guard убран (сообщение терялось, хотя
    // комментарий обещал offline-outbox). Теперь при !connected отправка идёт тем же
    // путём: onSend → api.send(useServer) → очередь outbox + flush при reconnect.
    // sentText ставится на обоих путях одинаково и сбрасывается по message_received
    // от сервера; поверх — разовый тост (повторные попытки блокирует сам sentText-
    // guard до получения подтверждения), чтобы постановка в очередь была видимой.
    if (!connected) notify?.("Нет соединения — сообщение в очереди");
    setSentText(text || "(файл)");
    const res = onSend(
      text || "Посмотри на файл",
      attachedFiles.length > 0 ? attachedFiles : undefined
    );
    // iter4 #4/W1: разведено явно. Текущее сообщение по drop-oldest политике НЕ
    // теряется при переполнении outbox — раньше один `false` лгал дважды (и
    // «current потерян», и «старое дропнуто молча»).
    if (res && !res.delivered && res.evictedOlder) {
      // Закешировано + вытеснено старое: message физически в outbox и уйдёт при
      // реконнекте; sentText сбрасываем (composer разблокирован), тост — инфо про
      // вытесненное (не error: текущее сообщение не потеряно).
      setSentText(null);
      notify?.("Очередь переполнена — самое старое сообщение удалено");
    }
    // delivered или чисто queued — без паники: queued-сообщение молча уйдёт при
    // реконнекте, sentText-guard снимётся по message_received (как и до iter4).
    onInputChange("");
    setAttachedFiles([]);
  }, [input, attachedFiles, sentText, connected, onSend, onInputChange, setSentText, setAttachedFiles, notify]);

  // iter4 #9: watchdog sentText — если при ТОКЩЕМ connected sentText держится
  // дольше SENT_TEXT_ACK_TIMEOUT_MS без сброса по message_received/assistant_end,
  // значит ack не придёт никогда → тост + РАЗБЛОКИРОВКА композера (sentText=null):
  // раньше sentText-guard держал input навсегда без пути восстановления (итер. #5).
  // Offline-логика не конфликтует: таймер живёт только пока connected=true; при
  // разрыве cleanup гасит его, после реконнекта эффект перезапускается с нуля.
  useEffect(() => {
    if (!connected || sentText === null) return;
    const timer = setTimeout(() => {
      setSentText(null);
      notify?.("Сервер не подтвердил доставку — можно отправить повторно");
    }, SENT_TEXT_ACK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [connected, sentText, setSentText, notify]);
}

/** Автофокус поля ввода после завершения ответа агента (главный чат/обучение). */
export function useAutoFocusInput(runningAgentId: string | null, input: string): boolean {
  const [inputAutoFocus, setInputAutoFocus] = useState(false);
  useEffect(() => {
    if (!runningAgentId) {
      // Агент завершил работу — фокусируем поле ввода для нового сообщения пользователя
      setInputAutoFocus(true);
    }
  }, [runningAgentId]);
  // Сбрасываем флаг после того как пользователь начнёт вводить
  useEffect(() => {
    if (input) setInputAutoFocus(false);
  }, [input]);
  return inputAutoFocus;
}

export interface ChatSurfaceProps {
  messages: Message[];
  runningAgentId: string | null;
  agentName: (id: string) => string;
  /** Колбэк «Удалить историю начиная с…» (меню строки). По умолчанию NOOP. */
  onTruncate?: (index: number) => void;
  /** Drag&drop файлов в область сообщений. */
  onAddFiles: (files: FileList | File[]) => void;
  emptyHint: ReactNode;
  /** Баннер ПОД списком сообщений (например, «агент занят в другом чате»). */
  bottomBanner?: ReactNode;
  /** Слот под списком (InputArea) — рендерится после bottomBanner. */
  footer: ReactNode;
  /** Тост-канал для строк («Скопировано», WP-R2e/L6). По умолчанию NOOP. */
  notify?: (text: string) => void;
}

/**
 * Общая область сообщений: drag&drop overlay + скролл-логика + строки + кнопка
 * «к последнему сообщению» + lightbox. Header/баннеры над списком — на слотах чата.
 */
export function ChatSurface({
  messages,
  runningAgentId,
  agentName,
  onTruncate = NOOP,
  onAddFiles,
  emptyHint,
  bottomBanner,
  footer,
  notify = NOOP,
}: ChatSurfaceProps) {
  // ─── Внутреннее состояние (только UI/скролл) ──────────────────────────────
  const [autoScroll, setAutoScroll] = useState(true);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const streamingIdx = useStreamingIdx(messages, runningAgentId);
  // Слияние подряд идущих thinking-only сегментов в один блок
  const rows = useMemo(() => buildChatRows(messages, streamingIdx), [messages, streamingIdx]);

  // ─── Логика скролла ──────────────────────────────────────────────────────
  useEffect(() => {
    if (autoScroll && isAtBottom) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [messages, runningAgentId, autoScroll, isAtBottom]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    setIsAtBottom(atBottom);
    if (atBottom) setAutoScroll(true);
  }, []);

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    setAutoScroll(true);
    setIsAtBottom(true);
  }, []);

  // Стабильная ссылка для memo(MessageRow) — lightbox работает во всех чатах (WP-G/H2).
  const handleImageClick = useCallback((url: string) => setLightboxUrl(url), []);

  return (
    <>
      {/* Drag & Drop overlay */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-indigo-500/10 backdrop-blur-sm">
          <div className="rounded-xl border-2 border-dashed border-indigo-400 bg-slate-900/80 px-8 py-6 text-center">
            <p className="text-2xl">📎</p>
            <p className="mt-2 text-sm font-medium text-indigo-300">Отпустите файл</p>
          </div>
        </div>
      )}

      {/* Messages area */}
      <div
        className="relative flex-1 min-h-0"
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files.length) onAddFiles(e.dataTransfer.files);
        }}
      >
        <div
          className="h-full overflow-y-auto px-3 py-3 sm:px-5 sm:py-4"
          ref={scrollRef}
          onScroll={onScroll}
        >
          {rows.map((row: ChatRow) => {
            if (row.kind === "hidden") return null;
            if (row.kind === "thinking") {
              // Подряд идущие thinking-only сегменты одного агента — ОДИН пузырь
              // с одним 💭-блоком; ключ стабилен по головному сообщению группы.
              const head = messages[row.headIndex];
              return (
                <ThinkingGroupRow
                  key={`tgg-${messageKey(head, row.headIndex)}`}
                  agentId={head.agentId}
                  agentName={agentName}
                  items={row.items}
                  active={row.active}
                />
              );
            }
            const m = messages[row.index];
            return (
              <MessageRow
                key={messageKey(m, row.index)}
                m={m}
                index={row.index}
                streaming={row.index === streamingIdx}
                agentName={agentName}
                onImageClick={handleImageClick}
                onTruncate={onTruncate}
                notify={notify}
              />
            );
          })}
          {messages.length === 0 && (
            <div className="flex h-full items-center justify-center text-sm text-slate-600">
              {emptyHint}
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Scroll-to-bottom button */}
        <button
          onClick={scrollToBottom}
          className={`absolute bottom-4 right-4 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-slate-600 bg-slate-800/90 text-slate-300 shadow-lg backdrop-blur transition-all duration-300 hover:bg-slate-700 hover:text-white sm:right-5 ${
            isAtBottom ? "pointer-events-none translate-y-2 opacity-0" : "translate-y-0 opacity-100"
          }`}
          title="К последнему сообщению"
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 5v14M5 12l7 7 7-7" />
          </svg>
        </button>
      </div>

      {bottomBanner}

      {footer}

      {/* Fullscreen image viewer */}
      {lightboxUrl && <Lightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} />}
    </>
  );
}