import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const TIP_W = 288; // w-72
const MARGIN = 8;

/**
 * Всплывающая подсказка — иконка «?» рядом с меткой поля.
 *
 * Рендерится порталом в document.body (fixed-позиционирование): форма скроллится
 * в контейнере с overflow, и любой absolutely-positioned элемент внутри него
 * обрезается по его границам — портал убирает это ограничение и гарантирует
 * отображение поверх drawer'а (z-50 > z-40).
 *
 * Закрывается по клику вне области, по скроллу и ресайзу.
 *
 * Корень — span[role=button][tabindex], а НЕ <button>: внутри <label> (Field)
 * button становился ПЕРВЫМ labelable-потомком, и клик по подписи фокусил
 * «?», а не input поля (браузерный финальный тест, находка 2в). span не
 * labelable → label активирует настоящий контрол; доступность сохранена
 * (role/tabindex + Enter/Space).
 *
 * #19 aria-ownership: портал рендерится из ТОГО ЖЕ компонента, поэтому id
 * через useId копеечно связуем: aria-controls на кнопке + id/role="tooltip"
 * на подсказке. aria-haspopup="dialog" убран: это не диалог и не popup-элемент
 * с модальностью — паттерн «button aria-expanded + aria-controls → tooltip»
 * полностью описывает поведение; haspopup только обещал бы больше.
 */
export function HelpTip({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const tipId = useId();
  const btnRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{
    x: number;
    y: number;
    arrowLeft: number;
    below: boolean;
  } | null>(null);

  // Позиция над кнопкой (или под ней, если сверху не хватает места), с клампом в viewport
  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    let x = r.left + r.width / 2 - TIP_W / 2;
    x = Math.max(MARGIN, Math.min(x, window.innerWidth - TIP_W - MARGIN));
    const estH = 130;
    const below = r.top - 8 - estH < 0;
    setPos({
      x,
      y: below ? r.bottom + 8 : r.top - 8,
      arrowLeft: Math.max(16, Math.min(TIP_W - 16, r.left + r.width / 2 - x)),
      below,
    });
  }, [open]);

  // Закрытие по клику вне подсказки / скроллу / ресайзу
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (tipRef.current?.contains(e.target as Node)) return;
      if (btnRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onScroll = () => setOpen(false);
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);

  return (
    <>
      <span
        ref={btnRef}
        role="button"
        tabIndex={0}
        aria-label="Подсказка"
        aria-expanded={open}
        aria-controls={open && pos ? tipId : undefined}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(!open);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(!open);
          }
        }}
        className="ml-2 inline-flex h-4 w-4 cursor-pointer select-none items-center justify-center rounded-full border border-slate-600 text-[10px] text-slate-500 hover:border-indigo-400 hover:text-indigo-300"
      >
        ?
      </span>
      {open &&
        pos &&
        createPortal(
          <span
            ref={tipRef}
            id={tipId}
            role="tooltip"
            style={{
              position: "fixed",
              left: pos.x,
              top: pos.y,
              width: TIP_W,
              transform: pos.below ? undefined : "translateY(-100%)",
              zIndex: 50,
            }}
            className="block rounded-lg border border-slate-700 bg-slate-800 p-3 text-xs font-normal normal-case leading-relaxed tracking-normal text-slate-300 shadow-xl"
          >
            {text}
            <span
              style={{
                left: pos.arrowLeft,
                top: pos.below ? undefined : "100%",
                bottom: pos.below ? "100%" : undefined,
              }}
              className={`absolute -translate-x-1/2 border-4 border-transparent ${pos.below ? "border-b-slate-700" : "border-t-slate-700"}`}
            />
          </span>,
          document.body
        )}
    </>
  );
}
