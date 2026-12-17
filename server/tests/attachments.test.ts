import { describe, it, expect } from "vitest";
import { sniffImageMime, detectAttachmentMediaType, base64ByteLength, randomHex } from "../src/attachments";

/** База реальных заголовков форматов (для magic-bytes sniff). */
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF_HEAD = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(8)]);
const WEBP_HEAD = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP")]);
const BMP_HEAD = Buffer.concat([Buffer.from("BM"), Buffer.alloc(10)]);
const PDF_HEAD = Buffer.from("%PDF-1.7\n");

describe("sniffImageMime — magic bytes", () => {
  it("png/jpeg/gif/webp/bmp определяются; мусор → null", () => {
    expect(sniffImageMime(PNG_HEAD)).toBe("image/png");
    expect(sniffImageMime(JPEG_HEAD)).toBe("image/jpeg");
    expect(sniffImageMime(GIF_HEAD)).toBe("image/gif");
    expect(sniffImageMime(WEBP_HEAD)).toBe("image/webp");
    expect(sniffImageMime(BMP_HEAD)).toBe("image/bmp");
    expect(sniffImageMime(PDF_HEAD)).toBeNull();
    expect(sniffImageMime(Buffer.alloc(2))).toBeNull(); // слишком короткий
  });

  it("GIF87a тоже определяется", () => {
    expect(sniffImageMime(Buffer.concat([Buffer.from("GIF87a"), Buffer.alloc(8)]))).toBe("image/gif");
  });
});

describe("detectAttachmentMediaType — H1: реальный mime вложений", () => {
  const toB64 = (buf: Buffer) => buf.toString("base64") + "AAAA".repeat(20); // «хвост» как у реального файла

  it("magic-bytes приоритетнее расширения", () => {
    expect(detectAttachmentMediaType("shot.png", toB64(PNG_HEAD))).toBe("image/png");
    expect(detectAttachmentMediaType("wrong-ext.jpg", toB64(PNG_HEAD))).toBe("image/png"); // расширение лжёт
    expect(detectAttachmentMediaType("noext", toB64(JPEG_HEAD))).toBe("image/jpeg");
  });

  it("расширение — fallback, когда magic не опознан", () => {
    // base64 «hello» — не картинка по сигнатуре, но расширение webp
    expect(detectAttachmentMediaType("photo.webp", "aGVsbG8=")).toBe("image/webp");
    expect(detectAttachmentMediaType("photo.JPG", "aGVsbG8=")).toBe("image/jpeg"); // регистр
    expect(detectAttachmentMediaType("pic.jpeg", "aGVsbG8=")).toBe("image/jpeg");
    expect(detectAttachmentMediaType("anim.gif", "aGVsbG8=")).toBe("image/gif");
    expect(detectAttachmentMediaType("img.bmp", "aGVsbG8=")).toBe("image/bmp");
  });

  it("не-изображения (pdf/txt/битый base64) → пустой mediaType как раньше", () => {
    expect(detectAttachmentMediaType("doc.pdf", toB64(PDF_HEAD))).toBe("");
    expect(detectAttachmentMediaType("notes.txt", "aGVsbG8=")).toBe("");
    expect(detectAttachmentMediaType("x.png", "")).toBe("");
  });

  it("регрессия H1: пользовательский PNG теперь image/* (раньше mediaType всегда был \"\")", () => {
    const mediaType = detectAttachmentMediaType("screenshot.png", toB64(PNG_HEAD));
    expect(mediaType.startsWith("image/")).toBe(true);
  });
});

describe("base64ByteLength — L6: реальные байты вместо длины base64", () => {
  it("точные значения с padding и без", () => {
    expect(base64ByteLength("QUJD")).toBe(3); // "ABC"
    expect(base64ByteLength("QQ==")).toBe(1);
    expect(base64ByteLength("QUI=")).toBe(2);
    expect(base64ByteLength("")).toBe(0);
  });

  it("совпадает с Buffer.from(...).length на случайных данных", () => {
    for (const size of [0, 1, 2, 3, 7, 100, 4096, 1_000_000]) {
      const buf = Buffer.alloc(size, 0x61 + (size % 26));
      const b64 = buf.toString("base64");
      expect(base64ByteLength(b64), `size=${size}`).toBe(buf.length);
    }
  });
});

describe("randomHex — уникализатор имён вложений (L6)", () => {
  it("длина/алфавит/различимость", () => {
    expect(randomHex(3)).toMatch(/^[0-9a-f]{6}$/);
    expect(randomHex()).toMatch(/^[0-9a-f]{6}$/);
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(randomHex());
    expect(seen.size).toBeGreaterThan(490); // коллизий практически нет
  });
});