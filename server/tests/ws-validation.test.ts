import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseClientMessage, computeMaxWsPayloadBytes, computeWsLimits } from '../src/ws-validation';
import { ArchiveQueue } from '../src/archive-queue';

const VALID_CTX = 'deadbeef';

describe('parseClientMessage — JSON и структура', () => {
  it('невалидный JSON → ok:false (соединение при этом живёт: хендлер отвечает error)', () => {
    for (const bad of ['{', 'not json', '{"type":', '[1,2', '']) {
      const r = parseClientMessage(bad);
      expect(r.ok).toBe(false);
    }
  });

  it('не-объекты и массивы отбиваются', () => {
    for (const raw of ['"str"', '42', 'null', '[1,2]', '"list_contexts"']) {
      const r = parseClientMessage(raw);
      expect(r.ok, raw).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/JSON-объектом|Некорректный JSON/);
    }
  });

  it('Buffer с валидным JSON разбирается', () => {
    const r = parseClientMessage(Buffer.from(JSON.stringify({ type: 'list_contexts' })));
    expect(r.ok).toBe(true);
  });

  it('неизвестный тип → ok:false с именем типа', () => {
    const r = parseClientMessage(JSON.stringify({ type: 'hack_the_planet', ctxId: VALID_CTX }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('Неизвестный тип сообщения');
  });

  it('отсутствующий / не-строковый type → ok:false', () => {
    expect(parseClientMessage(JSON.stringify({ ctxId: VALID_CTX })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 42 })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: null })).ok).toBe(false);
  });
});

describe('parseClientMessage — ctxId', () => {
  const CTX_REQUIRED: Array<{ type: string; extra?: Record<string, unknown> }> = [
    { type: 'delete_context' },
    { type: 'load_context' },
    { type: 'rename_context' },
    { type: 'truncate_history' },
    { type: 'message', extra: { text: 'hi' } },
    { type: 'prepare_archive' },
    { type: 'cancel_handoff' },
  ];

  it('обязательный ctxId отсутствует → ошибка', () => {
    for (const { type, extra } of CTX_REQUIRED) {
      const r = parseClientMessage(JSON.stringify({ type, ...extra }));
      expect(r.ok, type).toBe(false);
      if (!r.ok) expect(r.error).toContain('ctxId');
    }
  });

  it('невалидные форматы ctxId отбиваются (path traversal и т.п.)', () => {
    const badIds = ['..', '../../etc', '/etc/passwd', 'ABCDEF12', 'gghhhhhh', '', 42, null, { a: 1 }, ['deadbeef']];
    for (const id of badIds) {
      for (const { type, extra } of CTX_REQUIRED) {
        const r = parseClientMessage(JSON.stringify({ type, ctxId: id, ...extra }));
        expect(r.ok, `${type} ctxId=${JSON.stringify(id)}`).toBe(false);
      }
    }
  });

  it('валидный ctxId проходит', () => {
    const r = parseClientMessage(JSON.stringify({ type: 'load_context', ctxId: VALID_CTX }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.msg).toEqual({ type: 'load_context', ctxId: VALID_CTX });
  });

  it('опциональный ctxId (abort): нет — ок, есть невалидный — ошибка', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'abort' })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'abort', ctxId: VALID_CTX })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'abort', ctxId: '../etc' })).ok).toBe(false);
  });
});

describe('parseClientMessage — message', () => {
  it('без text → ошибка', () => {
    const r = parseClientMessage(JSON.stringify({ type: 'message', ctxId: VALID_CTX }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('text');
  });

  it('text не-строка → ошибка', () => {
    for (const t of [42, null, {}, ['x']]) {
      const r = parseClientMessage(JSON.stringify({ type: 'message', ctxId: VALID_CTX, text: t }));
      expect(r.ok, JSON.stringify(t)).toBe(false);
    }
  });

  it('пустой/пробельный text без вложений → ошибка; с файлами — проходит', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'message', ctxId: VALID_CTX, text: '   ' })).ok).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({ type: 'message', ctxId: VALID_CTX, text: '', files: [{ filename: 'a.png', content: 'iVBOR...' }] }),
      ).ok,
    ).toBe(true);
  });

  it('валидное сообщение типизируется', () => {
    const r = parseClientMessage(
      JSON.stringify({ type: 'message', ctxId: VALID_CTX, text: 'привет', files: [{ filename: 'a.png', content: 'abc' }] }),
    );
    expect(r.ok).toBe(true);
    if (r.ok && r.msg.type === 'message') {
      expect(r.msg.text).toBe('привет');
      expect(r.msg.files?.[0]).toEqual({ filename: 'a.png', content: 'abc' });
    }
  });

  it('битый files отбивается', () => {
    for (const files of [
      'not-array',
      [1, 2],
      [{ content: 'x' }],
      [{ filename: 'a.png' }],
      [{ filename: '', content: 'x' }],
    ]) {
      const r = parseClientMessage(JSON.stringify({ type: 'message', ctxId: VALID_CTX, text: 'hi', files }));
      expect(r.ok, JSON.stringify(files)).toBe(false);
    }
  });
});

describe('parseClientMessage — остальные типы', () => {
  it('truncate_history: fromIndex проверяется, строковое число приводится хендлером', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'truncate_history', ctxId: VALID_CTX })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'truncate_history', ctxId: VALID_CTX, fromIndex: 3 })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'truncate_history', ctxId: VALID_CTX, fromIndex: -1 })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'truncate_history', ctxId: VALID_CTX, fromIndex: 1.5 })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'truncate_history', ctxId: VALID_CTX, fromIndex: 'abc' })).ok).toBe(false);
  });

  it('create_context/rename_context: name опционален, но должен быть строкой', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'create_context' })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'create_context', name: 'Задача' })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'create_context', name: 42 })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'rename_context', ctxId: VALID_CTX, name: 42 })).ok).toBe(false);
  });

  it('apply_skills: skills — массив строк или отсутствует', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'apply_skills', ctxId: VALID_CTX })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'apply_skills', ctxId: VALID_CTX, skills: ['a', 'b'] })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'apply_skills', ctxId: VALID_CTX, skills: 'a' })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'apply_skills', ctxId: VALID_CTX, skills: [1] })).ok).toBe(false);
  });
});

describe('computeMaxWsPayloadBytes', () => {
  const MB = 1024 * 1024;

  it('default (без конфига) = 50 MB вложения × 1.5 + 1 MB резерв', () => {
    expect(computeMaxWsPayloadBytes()).toBe(Math.round((50 * 1.5 + 1) * MB));
    expect(computeMaxWsPayloadBytes(undefined)).toBe(Math.round((50 * 1.5 + 1) * MB));
  });

  it('связан с maxUploadSizeMb из config.json', () => {
    expect(computeMaxWsPayloadBytes(25)).toBe(Math.round((25 * 1.5 + 1) * MB));
    expect(computeMaxWsPayloadBytes(100)).toBe(Math.round((100 * 1.5 + 1) * MB));
  });

  it('мусорные значения → fallback на default 50', () => {
    for (const bad of [0, -5, NaN, Infinity]) {
      expect(computeMaxWsPayloadBytes(bad)).toBe(Math.round((50 * 1.5 + 1) * MB));
    }
  });

  it('лимит с запасом: не меньше 25 MB и больше 50 MB при default-конфиге', () => {
    const bytes = computeMaxWsPayloadBytes();
    expect(bytes).toBeGreaterThan(25 * MB);
    expect(bytes).toBeGreaterThan(50 * MB); // base64-вложения 50 MB должны пройти
  });
});

describe('ArchiveQueue — дубли prepare_archive', () => {
  let tmpRoot: string;
  let contextsDir: string;
  let archivesDir: string;

  function makeQueue(): { queue: ArchiveQueue; events: Array<Record<string, unknown>> } {
    const events: Array<Record<string, unknown>> = [];
    const queue = new ArchiveQueue((m) => events.push(m as Record<string, unknown>), { contextsDir, archivesDir });
    return { queue, events };
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-archive-test-'));
    contextsDir = path.join(tmpRoot, 'contexts');
    archivesDir = path.join(tmpRoot, 'archives');
    fs.mkdirSync(contextsDir, { recursive: true });
    fs.mkdirSync(archivesDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('первый enqueue → true + queued; повторный для того же ctxId → false (дубль)', () => {
    // Реальная директория контекста — zip идёт асинхронно, pending занят на время обработки
    fs.mkdirSync(path.join(contextsDir, VALID_CTX), { recursive: true });
    fs.writeFileSync(path.join(contextsDir, VALID_CTX, 'context.json'), '{}');
    const { queue, events } = makeQueue();
    expect(queue.enqueue(VALID_CTX)).toBe(true);
    // Повторный дубль — синхронно до завершения process()
    expect(queue.enqueue(VALID_CTX)).toBe(false);
    const queued = events.filter((e) => e.type === 'archive_status' && e.state === 'queued');
    expect(queued).toHaveLength(1); // дубль НЕ слал второй «queued»
  });

  it('разные ctxId не блокируют друг друга', () => {
    const { queue } = makeQueue();
    expect(queue.enqueue('deadbeef')).toBe(true);
    expect(queue.enqueue('00000001')).toBe(true);
  });

  it('несуществующий контекст → статус error, pending освобождается', async () => {
    const { queue, events } = makeQueue();
    queue.enqueue('aaaa1111'); // валидный формат, но директории нет
    // дождёмся обработки
    await new Promise((r) => setTimeout(r, 50));
    const errs = events.filter((e) => e.type === 'archive_status' && e.state === 'error');
    expect(errs.length).toBeGreaterThan(0);
    // после error повторный enqueue снова разрешён
    expect(queue.enqueue('aaaa1111')).toBe(true);
  });
});
// ─── WP-B/kling#13: лимиты содержимого WS-сообщений ────────────────────────

describe('parseClientMessage — лимиты (WP-B #13)', () => {
  const baseMsg = { type: 'message', ctxId: VALID_CTX, text: 'привет' };

  it('computeWsLimits: maxFileBytes следует за maxUploadSizeMb; остальное — константы', () => {
    const def = computeWsLimits();
    expect(def.maxTextChars).toBe(200_000);
    expect(def.maxFiles).toBe(20);
    expect(def.maxFileBytes).toBe(50 * 1024 * 1024);
    expect(computeWsLimits(10).maxFileBytes).toBe(10 * 1024 * 1024);
    for (const bad of [0, -5, NaN, Infinity, 'big']) {
      expect(computeWsLimits(bad as number).maxFileBytes, String(bad)).toBe(50 * 1024 * 1024);
    }
  });

  it('msg.text длиннее лимита → отклонение (дефолт не мешает обычным сообщениям)', () => {
    const ok = parseClientMessage(JSON.stringify(baseMsg));
    expect(ok.ok).toBe(true);

    const tight = parseClientMessage(JSON.stringify({ ...baseMsg, text: 'x'.repeat(101) }), {
      maxTextChars: 100, maxFiles: 20, maxFileBytes: 50 * 1024 * 1024,
    });
    expect(tight.ok).toBe(false);
    if (!tight.ok) expect(tight.error).toContain('слишком длинное');
  });

  it('files[] больше maxFiles → отклонение', () => {
    const files = Array.from({ length: 3 }, (_, i) => ({ filename: `f${i}.txt`, content: 'aGVsbG8=' }));
    const ok = parseClientMessage(JSON.stringify({ ...baseMsg, files }), {
      maxTextChars: 1000, maxFiles: 2, maxFileBytes: 50 * 1024 * 1024,
    });
    expect(ok.ok).toBe(false);
    if (!ok.ok) expect(ok.error).toContain('много вложений');
  });

  it('размер одного файла (после base64-decode) больше maxFileBytes → отклонение с именем', () => {
    const content = Buffer.alloc(100, 0x41).toString('base64'); // ровно 100 байт
    const tooSmall = parseClientMessage(
      JSON.stringify({ ...baseMsg, text: '', files: [{ filename: 'big.bin', content }] }),
      { maxTextChars: 1000, maxFiles: 20, maxFileBytes: 50 },
    );
    expect(tooSmall.ok).toBe(false);
    if (!tooSmall.ok) expect(tooSmall.error).toContain('big.bin');

    const fits = parseClientMessage(
      JSON.stringify({ ...baseMsg, text: '', files: [{ filename: 'big.bin', content }] }),
      { maxTextChars: 1000, maxFiles: 20, maxFileBytes: 1000 },
    );
    expect(fits.ok).toBe(true);
  });

  it('лимит по умолчанию не режет легитимный скриншот ~2 MB', () => {
    const png = Buffer.alloc(2 * 1024 * 1024, 0x89).toString('base64');
    const r = parseClientMessage(JSON.stringify({ ...baseMsg, text: '', files: [{ filename: 's.png', content: png }] }));
    expect(r.ok).toBe(true);
  });
});
