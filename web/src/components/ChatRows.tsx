import { Fragment, memo, useEffect, useRef } from "react";
import type { Message } from "../api";
import { fmtTime, agentColor } from "../utils/format";

/**
 * Слияние подряд идущих thinking-only сегментов в ОДИН визуальный блок.
 *
 * Раннер персистит каждый сегмент message_end от pi SDK — включая промежуточные
 * thinking-only сегменты (text="" + thinking) между tool-call'ами. Персист на
 * уровне messages.jsonl не трогаем (отдельная запись на сегмент), слияние —
 * чисто уровень рендера/UI.
 *
 * Правила разложения списка (buildChatRows):
 *  - подряд идущие assistant одного agentId с пустым text и непустым thinking →
 *    ОДИН дескриптор группы kind:"thinking" (thinking конкатенируется в bubble);
 *  - пузырёк с любым непустым text разрывает группу; user/system — обычные строки;
 *  - assistant с пустым text и пустым thinking (зомби/скрытая запись) — НЕ рендерится
 *    и НЕ разрывает адьяцентность thinking-групп: при скане группы такие записи
 *    ПРОПУСКАЮТСЯ (продолжаем скан), а не break; остаточные одиночные зомби
 *    рендерятся как kind:"hidden" (ничего не рисуется) — поведение скрытого рендера
 *    не менялось;
 *  - активный стрим (index === streamingIdx) thinking-only сегмента того же агента
 *    попадает в ту же группу автоматически (активный стрим всегда последний —
 *    группа строится из merged-списка committed+streaming, порядок сохраняется);
 *  - group.active = хотя бы один сегмент группы является активным стримом → 💭-блок
 *    открыт во время стрима; после завершения свёрнут, но читается по клику
 *    (никакого скрытия / compact-индикаторов / журнала — Б+C отменены).
 *
 * Группировка реализована на уровне списка, а не внутри MessageRow: MessageRow не
 * знает о соседях, а проброс всего массива messages сломал бы memo(MessageRow).
 * Списки рендерят precomputed-дескрипторы строк — O(n) на изменение messages,
 * memo-семантика сохранена, ключи стабильны (messageKey головного сообщения).
 */

/** Один thinking-сегмент внутри группы. */
export interface ChatGroupItem {
  ts: number;
  thinking: string;
}

/** Группа подряд идущих thinking-only сообщений одного агента. */
export interface ThinkingGroup {
  /** Индекс головного сообщения группы в messages. */
  headIndex: number;
  items: ChatGroupItem[];
  /** В группе есть активный стрим — 💭-блок раскрыт. */
  active: boolean;
}

/** Дескриптор строки списка сообщений. */
export type ChatRow =
  | { kind: "msg"; index: number }
  /** Группа подряд идущих thinking-only сегментов — один пузырь с одним 💭-блоком. */
  | ({ kind: "thinking" } & ThinkingGroup)
  /** Пустой assistant без text и thinking — не рендерить. */
  | { kind: "hidden" };

/** Assistant-сегмент только с размышлениями (кандидат в группу). */
function isThinkingOnly(m: Message): boolean {
  return m.role === "assistant" && !m.text && !!m.thinking;
}

/**
 * Пустой (зомби/скрытый) assistant-запись: нет ни text, ни thinking.
 * В live-режиме такие записи могут появляться в стрим-слое (например, от
 * message_start без последующих дельт); инвариант buildChatRows: они невидимы
 * и НЕ разрывают thinking-группы.
 */
function isEmptyAssistant(m: Message): boolean {
  return m.role === "assistant" && !m.text && !m.thinking;
}

/**
 * Разложить список сообщений в дескрипторы строк со слиянием thinking-сегментов.
 * @param messages полный список (порядок сохраняется)
 * @param streamingIdx индекс активного стрима (-1 если нет)
 */
export function buildChatRows(messages: Message[], streamingIdx: number): ChatRow[] {
  const rows: ChatRow[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    // Головной выбор: если messages[i] — зомби, ищем первого qualifying
    // thinking-only участника дальше (группа может начинаться позже). Обоснование:
    // зомби между реальными участниками — артефакт live-стрима (message_start без
    // дельт / ресинк); рвать ими группу нельзя, а рендерить скрытую строку перед
    // уже начавшейся группой смысла нет. Листаем ТОЛЬКО зомби: первый не-зомби
    // решает — thinking-only того же… (агент любой, голова группы = он) → стартуем
    // группу с его индекса; иначе (user/system/обычный assistant) — зомби-цепочка
    // остаётся одиночной и рендерится как hidden (поведение скрытого рендера не
    // менялось), дальше обычный ход разбора.
    if (isEmptyAssistant(m)) {
      let j = i + 1;
      while (j < messages.length && isEmptyAssistant(messages[j])) j++;
      if (j < messages.length && isThinkingOnly(messages[j])) {
        // Группа начинается позже — пропускаем зомби-цепочку, голова = messages[j].
        i = j;
        continue;
      }
      // Одиночная зомби-цепочка: одна hidden-строка на цепочку (kind:"hidden"
      // рендерится как null — на число строк-результатов для пользователя не влияет).
      rows.push({ kind: "hidden" });
      i = j;
      continue;
    }
    if (!isThinkingOnly(m)) {
      // Обычная строка: user/system, активный стрим с текстом, обычный ответ.
      rows.push({ kind: "msg", index: i });
      i++;
      continue;
    }
    // Голова группы: подряд идущие thinking-only сегменты одного агента.
    const agentId = m.agentId;
    const items: ChatGroupItem[] = [{ ts: m.ts, thinking: m.thinking! }];
    let active = i === streamingIdx;
    let j = i + 1;
    while (j < messages.length) {
      const n = messages[j];
      // Зомби внутри скана группы ПРОПУСКАЕМ (продолжаем скан), а не break'аем:
      // инвариант — пустые assistant-записи невидимы и не ломают группы. Если
      // после цепочки зомби идёт участник другого агента/обычная строка — группа
      // заканчивается здесь, пропущенные зомби-индексы просто не рендерятся.
      if (isEmptyAssistant(n)) {
        j++;
        continue;
      }
      if (n.role === "assistant" && !n.text && n.thinking && n.agentId === agentId) {
        items.push({ ts: n.ts, thinking: n.thinking });
        if (j === streamingIdx) active = true;
        j++;
      } else {
        break;
      }
    }
    rows.push({ kind: "thinking", headIndex: i, items, active });
    i = j;
  }
  return rows;
}

interface ThinkingGroupRowProps {
  /** agentId головного сообщения (бейдж агента; undefined → «система»). */
  agentId?: string;
  /** Резолв имени агента строкой (стабильно для memo). */
  agentName: (id: string) => string;
  items: ChatGroupItem[];
  /** Активный стрим внутри группы — 💭-блок открыт и автопрокручен. */
  active: boolean;
}

/**
 * Пузырь группы thinking-сегментов: тот же стиль, что ассистент-пузырь MessageRow
 * (бейдж агента, рамка, время), внутри — ОДИН 💭-блок <details> со всеми сегментами
 * группы; между сегментами — разделитель (тонкая линия + время сегмента).
 */
export const ThinkingGroupRow = memo(function ThinkingGroupRow({
  agentId,
  agentName,
  items,
  active,
}: ThinkingGroupRowProps) {
  // Автопрокрутка 💭-блока во время стрима (как в MessageRow).
  const thinkingRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active && thinkingRef.current) {
      thinkingRef.current.scrollTop = thinkingRef.current.scrollHeight;
    }
  }, [items, active]);

  return (
    <div className="group mb-2 flex items-start justify-start sm:mb-3">
      <div className="max-w-[85%] sm:max-w-[75%]">
        <span
          className={`mb-1 inline-block rounded border px-1.5 py-0.5 text-[10px] ${
            agentId ? agentColor(agentId) : "border-slate-700 text-slate-400"
          }`}
        >
          {agentId ? agentName(agentId) : "система"}
        </span>
        <div className="rounded-2xl rounded-tl-sm border border-slate-800 bg-slate-900 px-4 py-2 text-sm">
          <details
            className="rounded-lg border border-slate-800 bg-slate-950/60 text-xs"
            open={active}
          >
            <summary className="cursor-pointer select-none px-3 py-1.5 font-medium text-violet-400/90 hover:text-violet-300">
              💭 Размышления{active ? " (идут…)" : ""}
              {items.length > 1 && (
                <span className="ml-1 font-normal text-slate-500">×{items.length}</span>
              )}{" "}
              · <span className="font-normal text-slate-500">{fmtTime(items[0].ts)}</span>
            </summary>
            <div
              ref={thinkingRef}
              className="max-h-80 overflow-y-auto border-t border-slate-800"
            >
              {items.map((it, k) => (
                <Fragment key={k}>
                  {k > 0 && (
                    <div className="flex items-center gap-2 px-3 pt-2">
                      <div className="h-px flex-1 bg-slate-800" />
                      <span className="text-[10px] not-italic text-slate-600">
                        {fmtTime(it.ts)}
                      </span>
                      <div className="h-px flex-1 bg-slate-800" />
                    </div>
                  )}
                  <div className="whitespace-pre-wrap break-words px-3 py-2 italic leading-relaxed text-slate-400">
                    {it.thinking}
                  </div>
                </Fragment>
              ))}
            </div>
          </details>
          <div className="mt-1 text-left text-[10px] text-slate-500">
            {fmtTime(items[items.length - 1].ts)}
          </div>
        </div>
      </div>
    </div>
  );
});