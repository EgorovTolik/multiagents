import { HelpTip } from "./HelpTip";

/**
 * Поле формы с подписью.
 *
 * WP-G/L5: подпись связана с полем через НЕявную ассоциацию <label>: подпись —
 * первый блок, контрол — потомок <label>, поэтому клик по подписи фокусирует
 * первый внутри неё контрол (input/select/textarea/checkbox) без ручных id на
 * ~30 местах вызова. Интерактивные элементы внутри label (кнопки HelpTip,
 * редакторов) кликом не перехватываются — браузер не активирует label по
 * интерактивной цели. Визуально структура прежняя: подпись сверху, поле под ней.
 */
export function Field({
  label,
  dirty = false,
  help,
  children,
}: {
  label: string;
  dirty?: boolean;
  help?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-400">
        {label}
        {dirty && <span className="ml-2 inline-block h-2 w-2 rounded-full bg-red-500" />}
        {help && <HelpTip text={help} />}
      </span>
      {children}
    </label>
  );
}