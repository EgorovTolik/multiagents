/**
 * Очередь подготовки архивов контекстов (FIFO, по одному за раз).
 * Вынесена из index.ts (WP-3) для тестируемости: дубли/очередь проверяются юнит-тестами.
 */

import fs from "node:fs";
import path from "node:path";
import * as archiver from "archiver";
import { isValidCtxId } from "./context-store";
import { toErrorObject } from "./error-types";
import type { ServerToClientMessage, ArchiveState } from "./ws-types";

export function zipDir(srcDir: string, outPath: string, topFolder: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outPath);
    const archive = new archiver.ZipArchive({ zlib: { level: 9 } });
    let settled = false;
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      output.destroy();
      try { fs.unlinkSync(outPath); } catch { /* ignore */ }
      reject(e);
    };
    output.on("close", () => { if (!settled) { settled = true; resolve(); } });
    archive.on("error", fail);
    output.on("error", fail);
    archive.pipe(output);
    archive.directory(srcDir, topFolder);
    archive.finalize();
  });
}

export class ArchiveQueue {
  private queue: string[] = [];
  private pending = new Set<string>(); // ctxId в очереди или в работе
  private processing = false;

  constructor(
    private emit: (msg: ServerToClientMessage) => void,
    private dirs: { contextsDir: string; archivesDir: string },
  ) {}

  private status(ctxId: string, state: ArchiveState, extra: { url?: string; error?: string } = {}) {
    this.emit({ type: "archive_status", ctxId, state, ...extra });
  }

  /** Возвращает true, если задание добавлено; false — если уже в очереди/в работе */
  enqueue(ctxId: string): boolean {
    if (this.pending.has(ctxId)) return false;
    this.pending.add(ctxId);
    this.queue.push(ctxId);
    this.status(ctxId, "queued");
    void this.process();
    return true;
  }

  private async process() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const ctxId = this.queue.shift()!;
        await this.run(ctxId);
      }
    } finally {
      this.processing = false;
    }
  }

  private async run(ctxId: string) {
    // Защита от path traversal: пакуем только реально существующий формат контекста
    if (!isValidCtxId(ctxId)) {
      this.pending.delete(ctxId);
      this.status(ctxId, "error", { error: "Некорректный ID контекста" });
      return;
    }
    const ctxDir = path.join(this.dirs.contextsDir, ctxId);
    if (!fs.existsSync(ctxDir)) {
      this.pending.delete(ctxId);
      this.status(ctxId, "error", { error: "Контекст не найден" });
      return;
    }
    const file = `${ctxId}-${Date.now()}.zip`;
    const outPath = path.join(this.dirs.archivesDir, file);
    this.status(ctxId, "preparing");
    try {
      await zipDir(ctxDir, outPath, ctxId);
      this.pending.delete(ctxId);
      this.status(ctxId, "ready", { url: `/api/archive?ctx=${encodeURIComponent(ctxId)}&file=${encodeURIComponent(file)}` });
    } catch (e) {
      this.pending.delete(ctxId);
      const err = toErrorObject(e);
      this.status(ctxId, "error", { error: err.message });
    }
  }
}