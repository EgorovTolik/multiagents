/** Скачать файл по URL (временная ссылка + click). Вынесено из App — WP-13. */
export function downloadUrl(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}