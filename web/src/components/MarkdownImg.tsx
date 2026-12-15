import { isSafeImageUrl, isExternalImageUrl } from "../utils/imageUrls";

/**
 * WP-14: безопасный `<img>` для markdown-рендеринга (MessageRow, MarkdownEditor).
 *
 * - Протокол-allowlist (см. utils/imageUrls): javascript:/data:text/html и прочие
 *   схемы отклоняются — вместо картинки показываем нейтральную заглушку, запрос
 *   на внешний хост не уходит.
 * - Внешние http/https: referrerPolicy="no-referrer" (не палить URL страницы/ctxId
 *   чужим хостам) + loading="lazy".
 */
export function MarkdownImg({
  src,
  alt,
  onClick,
}: {
  src?: string | null;
  alt?: string | null;
  onClick?: (url: string) => void;
}) {
  const url = typeof src === "string" ? src.trim() : "";
  if (!isSafeImageUrl(url)) {
    return (
      <span
        className="inline-block rounded border border-slate-700 bg-slate-900/60 px-1.5 py-0.5 text-xs text-slate-500"
        title={url ? `Изображение отклонено (небезопасный протокол): ${url.slice(0, 120)}` : "Изображение без src"}
      >
        🖼 изображение отклонено
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={alt ?? ""}
      referrerPolicy="no-referrer"
      loading={isExternalImageUrl(url) ? "lazy" : undefined}
      onClick={onClick ? () => onClick(url) : undefined}
      style={onClick ? { cursor: "zoom-in" } : undefined}
    />
  );
}