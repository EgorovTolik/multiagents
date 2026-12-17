import fs from "node:fs";
import path from "node:path";

/**
 * Валидирует URL/именной параметр: запрет сегментов «..» и «/» — защита от path traversal.
 *
 * WP-R3d (#46-гигиена): раньше использовался substring-поиск «..», который резал
 * легитимные значения вида «my..file.md». Теперь проверка сегментами: «..» —
 * это отдельный путь-сегмент (split по «/»), а не подстрока любого имени.
 */
export function validateParam(value: string): boolean {
  if (!value) return false;
  // «/» запрещён целиком (параметр — один сегмент пути). После этого reject'а
  // значение гарантированно БЕЗ слэшей, поэтому split по «/» был мёртвым кодом
  // (единственный сегмент = само value): проверка «..» сводится к равенству.
  // «my..file.md» остаётся валидным именем — traversal — это имя РОВНО «..».
  if (value.includes("/")) return false;
  return value !== "..";
}

/** Парсинг списка моделей из ответа OpenAI-compatible API (data или models). */
export function parseModelList(data: unknown): string[] {
  const d = data as { data?: unknown; models?: unknown } | null | undefined;
  const raw: unknown[] = Array.isArray(d?.data) ? d.data : Array.isArray(d?.models) ? d.models : [];
  const arr = raw as Array<{ id?: unknown; model?: unknown; name?: unknown }>;
  return [...new Set(arr.map((m) => String(m.id ?? m.model ?? m.name)).filter(Boolean))].sort();
}

/** Прочитать все *.md файлы из директории в {filename, content}. */
export function readMarkdownDir(dir: string): Array<{ filename: string; content: string }> {
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ filename: string; content: string }> = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (f.endsWith(".md")) {
      out.push({ filename: f, content: fs.readFileSync(path.join(dir, f), "utf8") });
    }
  }
  return out;
}

/** Синхронизировать содержимое директории с мапой {filename→content}: удалить лишнее, записать новые. */
export function syncMarkdownDir(dir: string, entries: Array<{ filename: string; content: string }>): void {
  fs.mkdirSync(dir, { recursive: true });
  // Удалить файлы, которых нет в списке
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".md") && !entries.some((e) => e.filename === f)) {
      fs.unlinkSync(path.join(dir, f));
    }
  }
  // Записать/обновить файлы из списка
  for (const e of entries) {
    if (e.filename && validateParam(e.filename)) {
      fs.writeFileSync(path.join(dir, e.filename), e.content);
    }
  }
}

/** Прочитать и распарсить JSON-файл; при ошибке вернуть fallback. */
export function readJson<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * Атомарная запись JSON: tmp + rename (паттерн WP-C/context-store.save; kling#7).
 * Конкурентное чтение никогда не видит полузаписанный файл.
 */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, filePath);
}