import { useEffect, useRef } from "react";
import { isSafeImageUrl } from "../utils/imageUrls";

/**
 * Lightbox просмотра изображения.
 *
 * WP-14 (безопасность): url приходит из markdown-сообщения, которым управляет модель/агент —
 * перед рендером <img src> и <a href download> проверяем протокол по allowlist
 * (http/https/data:image/, root-relative). Невалидный протокол → экран с ошибкой,
 * никакой запрос на внешний хост и ни одной кликабельной ссылки.
 *
 * Доступность (кратко, из того же пункта плана): role="dialog" + aria-modal, закрытие
 * по Escape, простейший focus-trap (фокусируемых элементов два: ✕ и «Скачать»),
 * возврат фокуса на элемент-источник при закрытии.
 */
export function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<Element | null>(null);
  const safe = isSafeImageUrl(url);

  useEffect(() => {
    restoreFocusRef.current = document.activeElement;
    const el = containerRef.current;
    const focusables = () =>
      Array.from(el?.querySelectorAll<HTMLElement>("button, a[href]") ?? []);
    // Фокус внутрь диалога — иначе Tab уходит под модалку.
    focusables()[0]?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !el?.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      const prev = restoreFocusRef.current;
      if (prev instanceof HTMLElement) prev.focus();
    };
  }, [onClose]);

  if (!safe) {
    const shown = url.trim() ? url.trim().slice(0, 120) : "(пусто)";
    return (
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label="Просмотр изображения — ошибка"
        className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/90 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          className="max-w-md rounded-lg border border-slate-700 bg-slate-900 p-5 text-center"
          onClick={(e) => e.stopPropagation()}
        >
          <p className="mb-1 text-sm font-medium text-slate-200">Изображение не открыто</p>
          <p className="mb-3 break-all text-xs text-slate-400">
            Протокол URL не входит в allowlist (http/https/data:image/): «{shown}»
          </p>
          <button
            onClick={onClose}
            className="rounded-lg bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            Закрыть
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр изображения"
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/90 backdrop-blur-sm"
      onClick={onClose}
    >
      <button
        className="absolute top-4 right-4 text-3xl text-white/80 hover:text-white"
        onClick={onClose}
        aria-label="Закрыть"
      >
        ✕
      </button>
      <div className="max-h-[90vh] max-w-[90vw]" onClick={(e) => e.stopPropagation()}>
        <img
          src={url}
          alt="Просмотр изображения"
          referrerPolicy="no-referrer"
          className="max-h-[80vh] max-w-[90vw] rounded-lg object-contain"
        />
        <div className="mt-3 flex justify-center">
          <a
            href={url}
            download
            rel="noreferrer"
            className="rounded-lg bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            ⬇ Скачать
          </a>
        </div>
      </div>
    </div>
  );
}