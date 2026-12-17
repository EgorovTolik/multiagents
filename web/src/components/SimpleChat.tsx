import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Message } from "../api";
import { MessageRow, messageKey } from "./MessageRow";
import { buildChatRows, ThinkingGroupRow, type ChatRow } from "./ChatRows";
import { Lightbox } from "./Lightbox";

// Стабильные no-op-ссылки для memo(MessageRow): inline-стрелки ломали бы мемоизацию.
const NOOP = () => {};

interface SimpleChatProps {
  messages: Message[];
  title?: string;
  agentName: (id: string) => string;
  msgIds?: string[];
  /** Тост-канал для MessageRow («Скопировано», WP-R2e/L6). По умолчанию NOOP. */
  notify?: (text: string) => void;
}

export default function SimpleChat({ messages, title, agentName, msgIds, notify = NOOP }: SimpleChatProps) {
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // L7/WP-R2e: позиционный guard автоскролла. Раньше эффект форсировал scrollTop
  // при каждом изменении messages — пользователь, читающий историю сверху,
  // утягивался вниз. Теперь скроллим только пока пользователь у нижнего края
  // (порог 120px, отслеживается его onScroll); старт — «прижат к низу».
  const stickBottomRef = useRef(true);

  // Стабильная ссылка для memo(MessageRow)
  const handleImageClick = useCallback((url: string) => setLightboxUrl(url), []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  // Автоскролл вниз — только если пользователь ещё у низа.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  // Слияние подряд идущих thinking-only сегментов в один блок.
  // Стрима тут нет — streamingIdx = -1: группы просто свёрнуты-читаемые.
  const rows = useMemo(() => buildChatRows(messages, -1), [messages]);

  return (
    <div className="flex min-h-0 h-full flex-col">
      {/* Шапка: заголовок */}
      {title && (
        <div className="border-b border-slate-800 px-3 py-2.5 sm:px-4">
          <h2 className="min-w-0 truncate text-sm font-bold text-slate-200">{title}</h2>
        </div>
      )}
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto p-3 space-y-2">
        {messages.length === 0 ? (
          <p className="text-xs text-slate-500">Нет сообщений</p>
        ) : (
          rows.map((row: ChatRow) => {
            if (row.kind === "hidden") return null;
            if (row.kind === "thinking") {
              // Подряд идущие thinking-only сегменты одного агента — ОДИН пузырь
              // с одним 💭-блоком (свёрнут, читается по клику — стрима тут нет).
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
                streaming={false}
                agentName={agentName}
                onImageClick={handleImageClick}
                onTruncate={NOOP}
                notify={notify}
                msgId={msgIds?.[row.index]}
              />
            );
          })
        )}
      </div>

      {/* Fullscreen image viewer */}
      {lightboxUrl && <Lightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} />}
    </div>
  );
}
