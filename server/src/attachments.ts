/**
 * WP-B/H1: обработка вложений пользователя (WS message.files).
 *
 * Исторический баг: index.ts хардкодил mediaType: "" → isImage() всегда false →
 * пользовательские скриншоты не доходили до модели (promptOpts.images пустой).
 * Здесь — детект реального mime: magic-bytes (после частичного base64-decode)
 * приоритетнее расширения filename; расширение — fallback.
 */

import path from "node:path";
import crypto from "node:crypto";

/** Таблица mime по расширению filename (fallback, когда magic-bytes не опознаны). */
const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

/**
 * Детект mime изображения по magic-bytes. buf — начало декодированных байтов
 * (достаточно первых ~12). Возвращает mime либо null, если ни одна сигнатура не совпала.
 */
export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  // GIF: "GIF87a" / "GIF89a"
  if (buf.slice(0, 6).toString("latin1") === "GIF87a" || buf.slice(0, 6).toString("latin1") === "GIF89a") {
    return "image/gif";
  }
  // WEBP: "RIFF"...."WEBP"
  if (buf.length >= 12 && buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  // BMP: "BM"
  if (buf.slice(0, 2).toString("latin1") === "BM") return "image/bmp";
  return null;
}

/**
 * Реальный mime вложения: magic-bytes (sniff) приоритетнее расширения.
 * base64Data декодируется частично — только первые ~24 байта (32 символа base64),
 * чтобы не decode'ить мегабайты ради сигнатуры. Не-изображения получают "" (как раньше).
 */
export function detectAttachmentMediaType(filename: string, base64Data: string): string {
  if (base64Data.length === 0) return ""; // пустое вложение — mime не определяем
  try {
    const head = Buffer.from(base64Data.slice(0, 32), "base64");
    const sniffed = sniffImageMime(head);
    if (sniffed) return sniffed;
  } catch {
    /* битый base64 — падаем на расширение */
  }
  return EXT_TO_MIME[path.extname(filename).toLowerCase()] ?? "";
}

/**
 * Точное число байт, которые даст Buffer.from(b64, "base64"), без самого decode
 * (вложения весят до десятков MB — полный decode ради size не нужен):
 * decoded = floor(len * 3/4) - padding. Для валидного base64 точно.
 */
export function base64ByteLength(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  let pad = 0;
  if (b64[len - 1] === "=") pad = 1;
  if (len >= 2 && b64[len - 2] === "=") pad = 2;
  // floor(len*3/4) — байты данных; вычитаем '=' padding.
  // "QUJD"→3, "QQ=="→1, "QUI="→2.
  return Math.max(0, Math.floor((len * 3) / 4) - pad);
}

/** Короткий случайный hex-суффикс — уникализатор имён файлов вложений (WP-B/L6). */
export function randomHex(bytes = 3): string {
  return crypto.randomBytes(bytes).toString("hex");
}