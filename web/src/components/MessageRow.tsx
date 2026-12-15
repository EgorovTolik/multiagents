import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import type { Message } from "../api";
import { fmtTime, agentColor } from "../utils/format";
import { MarkdownImg } from "./MarkdownImg";

function MessageMenu({ onTruncate, onCopy }: { onTruncate: () => void; onCopy: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  return (
    <span ref={ref} className="relative ml-1.5 inline-block align-middle">
      <button
        onClick={() => setOpen(!open)}
        className="flex h-5 w-5 items-center justify-center rounded-md border border-slate-700 bg-slate-800/80 text-slate-500 opacity-0 transition-opacity group-hover:opacity-100 hover:border-slate-600 hover:text-slate-300"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
          <circle cx="5" cy="2" r="1" />
          <circle cx="5" cy="5" r="1" />
          <circle cx="5" cy="8" r="1" />
        </svg>
      </button>
      {open && (
        <span className="absolute right-0 top-full z-50 mt-1 block w-36 rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl">
          <button
            onClick={() => {
              setOpen(false);
              onCopy();
            }}
            className="block w-full px-3 py-1.5 text-left text-xs text-slate-300 hover:bg-slate-700"
          >
            Копировать
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onTruncate();
            }}
            className="block w-full px-3 py-1.5 text-left text-xs text-red-400 hover:bg-slate-700"
          >
            Удалить
          </button>
        </span>
      )}
    </span>
  );
}

/** Стабильный ключ строки списка сообщений для memo/реконсиляции React:
 *  msgId из стрима → явный id → позиция (фолбэк для исторических сообщений без id). */
export function messageKey(m: Message, index: number): string {
  if (m.msgId != null) return `mid-${m.msgId}`;
  if (m.id) return `id-${m.id}`;
  return `idx-${index}`;
}

// Ссылки в ответах открываются в новой вкладке, чтобы не уходить со страницы приложения.
const mdLink = ({ href, children }: { href?: string; children?: ReactNode }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

// memo: во время стриминга messages обновляется на каждый delta — без мемо
// пере-рендерятся ВСЕ строки (и ReactMarkdown перепарсит весь текст), отсюда «дрожание» чата.
function MessageRowInner({
  m,
  index,
  streaming = false,
  agentName,
  onImageClick,
  onTruncate,
  notify,
  msgId,
}: {
  m: Message;
  index: number;
  /** Стримится прямо сейчас: рисуем plain-text без markdown, чтобы не «дышало» на каждый токен. */
  streaming?: boolean;
  agentName: (id: string) => string;
  onImageClick: (url: string) => void;
  onTruncate: (index: number) => void;
  notify: (text: string) => void;
  msgId?: string;
}) {
  // Auto-scroll thinking block during streaming
  const thinkingRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (streaming && m.thinking && thinkingRef.current) {
      thinkingRef.current.scrollTop = thinkingRef.current.scrollHeight;
    }
  }, [m.thinking, streaming]);

  // Animation state for copy feedback
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Очистка таймера при размонтировании (иначе setCopied после unmount)
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);
  const handleCopyMsgId = useCallback(() => {
    if (!msgId) return;
    navigator.clipboard.writeText(msgId);
    notify(`ID скопирован: ${msgId}`);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 500);
  }, [msgId, notify]);

  const menuBtn = (
    <MessageMenu
      onTruncate={() => onTruncate(index)}
      onCopy={() => {
        navigator.clipboard.writeText(m.text);
        notify("Скопировано");
      }}
    />
  );

  if (m.role === "system") {
    // Системные сообщения: отделяем тип от контента для визуальной чёткости
    let typePart = "";
    let contentPart = m.text;

    // Разбираем передачи между агентами
    const handoffMatch = m.text.match(/^Передача:\s+(.+?)\s+→\s+(.+?)\s+—\s+(.*)$/);
    if (handoffMatch) {
      typePart = `Передача: ${agentName(handoffMatch[1])} → ${agentName(handoffMatch[2])}`;
      contentPart = handoffMatch[3];
    }
    // Разбираем вопросы от агентов — ищем последнюю закрывающую кавычку
    const questionStartIdx = m.text.indexOf("задал вопрос пользователю:");
    if (questionStartIdx !== -1) {
      const agentMatch = m.text.match(/^❓\s+(.+?)\s+задал/);
      if (agentMatch) {
        typePart = `❓ ${agentName(agentMatch[1])} задал вопрос пользователю`;
        // Извлекаем контент между первой « и последней »
        const quoteStart = m.text.indexOf("«", questionStartIdx);
        const quoteEnd = m.text.lastIndexOf("»");
        if (quoteStart !== -1 && quoteEnd !== -1 && quoteEnd > quoteStart) {
          contentPart = m.text.substring(quoteStart + 1, quoteEnd);
        } else {
          // Если кавычки не найдены — берём весь текст после двоеточия
          contentPart = m.text
            .substring(questionStartIdx + "задал вопрос пользователю:".length)
            .trim();
        }
      }
    }

    return (
      <div className="my-3 flex justify-center">
        <span className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-xs text-slate-400">
          {typePart && <span className="font-semibold text-slate-300">{typePart}</span>}
          {typePart && contentPart !== m.text && <br />}
          {contentPart}
        </span>
      </div>
    );
  }
  if (m.role === "user") {
    return (
      <div className="group mb-2 flex items-start justify-end sm:mb-3">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-indigo-600/80 px-3 py-2 text-sm sm:max-w-[75%] sm:px-4">
          {streaming ? (
            <div className="whitespace-pre-wrap break-words">{m.text}</div>
          ) : (
            <div className="md-content">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeHighlight]}
                components={{
                  a: mdLink,
                  img: ({ src, alt }) => (
                    <MarkdownImg
                      src={src}
                      alt={alt}
                      onClick={onImageClick}
                    />
                  ),
                }}
              >
                {m.text}
              </ReactMarkdown>
            </div>
          )}
          <div className="mt-1 text-right text-[10px] text-indigo-200/70">{fmtTime(m.ts)}</div>
        </div>
        {menuBtn}
      </div>
    );
  }
  return (
    <div className="group mb-2 flex items-start justify-start sm:mb-3">
      <div className="max-w-[85%] sm:max-w-[75%]">
        <span
          className={`mb-1 inline-block rounded border px-1.5 py-0.5 text-[10px] ${
            m.agentId ? agentColor(m.agentId) : "border-slate-700 text-slate-400"
          }`}
        >
          {m.agentId ? agentName(m.agentId) : "система"}
        </span>
        {msgId && (
          <span
            onClick={handleCopyMsgId}
            className={`mb-1 ml-1 inline-block cursor-pointer rounded border px-1.5 py-0.5 text-[10px] transition-colors duration-500 ${
              copied
                ? "border-red-400 bg-red-900/30"
                : "border-slate-700 bg-slate-900 hover:border-slate-600"
            } text-slate-400`}
            title="Кликните чтобы скопировать ID"
          >
            #{msgId}
          </span>
        )}
        <div className="rounded-2xl rounded-tl-sm border border-slate-800 bg-slate-900 px-4 py-2 text-sm">
          {/* Рассуждения модели: раскрыты во время streaming, свёрнуты после завершения
              (читаются по клику — блок не скрывается никогда). */}
          {m.thinking && (
            <details
              className="mb-2 rounded-lg border border-slate-800 bg-slate-950/60 text-xs"
              open={streaming}
            >
              <summary className="cursor-pointer select-none px-3 py-1.5 font-medium text-violet-400/90 hover:text-violet-300">
                💭 Размышления{streaming ? " (идут…)" : ""}
              </summary>
              <div
                ref={thinkingRef}
                className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words border-t border-slate-800 px-3 py-2 italic leading-relaxed text-slate-400"
              >
                {m.thinking}
              </div>
            </details>
          )}
          {m.text &&
            (streaming ? (
              <div className="whitespace-pre-wrap break-words">{m.text}</div>
            ) : (
              <div className="md-content">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  rehypePlugins={[rehypeHighlight]}
                  components={{
                    a: mdLink,
                    img: ({ src, alt }) => (
                      <MarkdownImg
                        src={src}
                        alt={alt}
                        onClick={onImageClick}
                      />
                    ),
                  }}
                >
                  {m.text}
                </ReactMarkdown>
              </div>
            ))}
          <div className="mt-1 text-left text-[10px] text-slate-500">{fmtTime(m.ts)}</div>
        </div>
      </div>
      {menuBtn}
    </div>
  );
}

export const MessageRow = memo(MessageRowInner);
