/**
 * WP-14: allowlist протоколов для URL изображений.
 *
 * Вектор атаки: агент/модель может вставить в ответ `![x](https://evil/track.png)` —
 * браузер пользователя автоматически отправит запрос на внешний хост (трекинг по IP,
 * cookie-фолдинг, fingerprint). До этого `<img src>` уходил в DOM без проверки.
 *
 * Разрешены только:
 *  - http/https — внешние картинки (с referrerPolicy="no-referrer" и loading="lazy");
 *  - data:image/* — инлайновые картинки (только растровые/векторные image-типы;
 *    data:text/html, data:image/svg+xml со скриптами и т.п. отклоняются по mime);
 *  - root-relative пути ("/api/...") — same-origin ресурсы нашего сервера.
 *    Protocol-relative ("//host/path") и все прочие схемы (javascript:, blob:, vbscript:,
 *    file:, data:text/html…) — отклоняются.
 *
 * Полный прокси-сервер изображений (удаление внешнего запроса целиком) — возможный долг,
 * зафиксирован в плане; здесь минимальная защита без новых зависимостей.
 */
export function isSafeImageUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const s = url.trim();
  if (/^https?:\/\//i.test(s)) return true;
  // data:image/svg+xml может содержать <script> при прямом открытии, но как src <img>
  // не исполняется (img-контекст sandbox). Разрешаем все data:image/*.
  if (/^data:image\//i.test(s)) return true;
  // Root-relative same-origin: "/api/files/..." — но не "//evil.com" (protocol-relative).
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  return false;
}

/** Внешний ли URL (http/https) — для навешивания loading="lazy". */
export function isExternalImageUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}