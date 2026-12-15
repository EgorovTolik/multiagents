import { useState } from "react";

/** Маркер замаскированного ключа — совпадает с серверным MASKED_API_KEY (WP-2). */
const MASKED = "***";

/**
 * WP-14: ввод API-ключа провайдера.
 *
 * - type="password" + toggle показа (ключ не виден на экране/скриншотах).
 * - Сервер возвращает "***" для уже сохранённых ключей (GET /api/config маскирует);
 *   при значении "***" подсказка говорит, что ключ сохранён. Отправка "***"/пустого
 *   значения не ломает сохранение: серверный PUT-merge сохраняет существующий ключ.
 */
export function ApiKeyInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [show, setShow] = useState(false);
  // "***" от сервера = ключ уже сохранён (WP-2 merge-семантика PUT).
  const saved = value.trim() === MASKED;
  return (
    <div>
      <div className="relative">
        <input
          type={show ? "text" : "password"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? `${MASKED} — ключ сохранён` : "API key"}
          className="w-full rounded-lg border border-slate-700 bg-slate-900/50 px-3 py-1.5 pr-9 text-sm text-white outline-none focus:border-indigo-500"
        />
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          aria-label={show ? "Скрыть ключ" : "Показать ключ"}
          aria-pressed={show}
          title={show ? "Скрыть ключ" : "Показать ключ"}
          className="absolute inset-y-0 right-2 my-auto flex h-6 items-center text-xs text-slate-400 hover:text-slate-200"
        >
          {show ? "🙈" : "👁"}
        </button>
      </div>
      {saved && (
        <p className="mt-0.5 text-[10px] text-emerald-500/80">
          Ключ сохранён на сервере: значение «{MASKED}» отправится как есть, существующий ключ не перезапишется.
        </p>
      )}
    </div>
  );
}