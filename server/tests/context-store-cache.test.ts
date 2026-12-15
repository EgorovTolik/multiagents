import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ContextStore, Message, ContextMeta } from '../src/context-store';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * WP-17/M8: кэш context.json в ContextStore.
 * Проверяем stat-валидацию (внешние мутации), инвалидацию в save/delete,
 * stat-only поведение list() и совпадение dirSize/dirSizeAsync.
 */
describe('ContextStore meta cache', () => {
  let storeRoot: string;
  let store: ContextStore;

  beforeEach(() => {
    storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-cache-test-'));
    store = new ContextStore(storeRoot, 'default-agent');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(storeRoot, { recursive: true, force: true });
  });

  const ctxJsonPath = (id: string) => path.join(storeRoot, id, 'context.json');

  describe('stat-валидация (внешние мутации мимо store)', () => {
    it('get() видит изменение, записанное мимо store', () => {
      const meta = store.create('Исходное имя');
      // первый get — прогрев кэша
      expect(store.get(meta.id)?.name).toBe('Исходное имя');
      // второй get — из кэша
      expect(store.get(meta.id)?.name).toBe('Исходное имя');

      // Внешняя запись context.json мимо store: другой размер + другие поля.
      const external: ContextMeta = {
        ...meta,
        name: 'ВНЕШНЕЕ ' + 'x'.repeat(200),
        activeAgentId: 'hacker-agent',
      };
      fs.writeFileSync(ctxJsonPath(meta.id), JSON.stringify(external, null, 2));

      const reloaded = store.get(meta.id);
      expect(reloaded?.name).toBe('ВНЕШНЕЕ ' + 'x'.repeat(200));
      expect(reloaded?.activeAgentId).toBe('hacker-agent');
    });

    it('get() возвращает undefined после внешнего удаления файла', () => {
      const meta = store.create('Удалить файл');
      expect(store.get(meta.id)).toBeDefined();
      fs.rmSync(ctxJsonPath(meta.id));
      expect(store.get(meta.id)).toBeUndefined();
      // и снова создаётся — кэш не мешает
      fs.writeFileSync(ctxJsonPath(meta.id), JSON.stringify({ ...meta, name: 'Вернулся' }));
      expect(store.get(meta.id)?.name).toBe('Вернулся');
    });

    it('training-контекст тоже валидируется stat-проверкой', () => {
      const meta = store.create('Тренировка', 'training');
      expect(store.getTraining(meta.id)?.name).toBe('Тренировка');
      const tPath = path.join(path.dirname(storeRoot), 'training', meta.id, 'context.json');
      fs.writeFileSync(tPath, JSON.stringify({ ...meta, name: 'Внешний тренинг' }));
      expect(store.getTraining(meta.id)?.name).toBe('Внешний тренинг');
      expect(store.get(meta.id)?.name).toBe('Внешний тренинг');
    });
  });

  describe('инвалидация через store-методы', () => {
    it('save() инвалидирует кэш', () => {
      const meta = store.create('Старое');
      expect(store.get(meta.id)?.name).toBe('Старое');
      const fresh = store.get(meta.id)!;
      fresh.name = 'Новое';
      store.save(fresh);
      expect(store.get(meta.id)?.name).toBe('Новое');
    });

    it('applySkills() инвалидирует кэш', () => {
      const meta = store.create('Скиллы');
      store.get(meta.id); // прогрев
      const updated = store.applySkills(meta.id, ['s1']);
      expect(updated.skills).toEqual(['s1']);
      expect(store.get(meta.id)?.skills).toEqual(['s1']);
    });

    it('delete()/deleteTraining() чистят кэш', () => {
      const a = store.create('A');
      const b = store.create('B', 'training');
      store.get(a.id);
      store.get(b.id);
      store.delete(a.id);
      store.deleteTraining(b.id);
      expect(store.get(a.id)).toBeUndefined();
      expect(store.getTraining(b.id)).toBeUndefined();
      expect(store.get(b.id)).toBeUndefined();
    });

    it('truncateHistory() не ломает читаемость меты и сообщений', () => {
      const meta = store.create('Truncate');
      const mk = (i: number): Message => ({ role: 'user', text: `m${i}`, ts: Date.now() + i });
      for (let i = 0; i < 5; i++) store.appendMessage(meta.id, mk(i));
      store.get(meta.id); // прогрев кэша
      const remaining = store.truncateHistory(meta.id, 3);
      expect(remaining.length).toBe(3);
      expect(store.readMessages(meta.id).length).toBe(3);
      expect(store.get(meta.id)).toBeDefined();
    });
  });

  describe('list(): stat-only на прогретом кэше', () => {
    it('второй list() не читает context.json (только stat/readdir)', () => {
      store.create('Первый');
      store.create('Второй');
      store.create('Третий');

      const readSpy = vi.spyOn(fs, 'readFileSync');

      // первый list — прогрев (читает все три файла)
      expect(store.list().length).toBe(3);
      const firstListReads = readSpy.mock.calls.filter((c) => String(c[0]).endsWith('context.json')).length;
      expect(firstListReads).toBe(3);

      readSpy.mockClear();

      // второй list — кэш прогрет: ни одного чтения context.json
      const contexts = store.list();
      expect(contexts.length).toBe(3);
      const secondListReads = readSpy.mock.calls.filter((c) => String(c[0]).endsWith('context.json')).length;
      expect(secondListReads).toBe(0);
    });

    it('list() видит внешнюю мутацию имени', () => {
      const a = store.create('Исходное');
      store.list(); // прогрев
      fs.writeFileSync(ctxJsonPath(a.id), JSON.stringify({ ...a, name: 'Списком' }));
      const listed = store.list();
      expect(listed.find((c) => c.id === a.id)?.name).toBe('Списком');
    });
  });

  describe('dirSize / dirSizeAsync', () => {
    it('dirSizeAsync совпадает с синхронным dirSize на фикстуре', async () => {
      const meta = store.create('Размеры');
      const dir = store.dir(meta.id);
      fs.writeFileSync(path.join(dir, 'tasks', 'task-001.md'), 'a'.repeat(123));
      fs.writeFileSync(path.join(dir, 'results', 'result-001.md'), 'b'.repeat(456));
      fs.writeFileSync(path.join(dir, 'messages.jsonl'), JSON.stringify({ role: 'user', text: 'x', ts: 1 }) + '\n');

      const sync = store.dirSize(meta.id);
      const async_ = await store.dirSizeAsync(meta.id);
      expect(async_).toBe(sync);
      // dirSize считает ВЕСЬ каталог контекста, включая context.json
      const expected =
        123 + 456 +
        fs.statSync(path.join(dir, 'messages.jsonl')).size +
        fs.statSync(path.join(dir, 'context.json')).size;
      expect(sync).toBe(expected);
    });

    it('dirSizeAsync для несуществующего/пустого контекста — 0 без броска', async () => {
      const meta = store.create('Пустой');
      expect(await store.dirSizeAsync(meta.id)).toBe(store.dirSize(meta.id));
      // неизвестный валидный id — директории нет
      expect(await store.dirSizeAsync('deadbeef')).toBe(0);
    });

    it('dirSizeAsync не блокирует event loop между шагами', async () => {
      const meta = store.create('Блокировка');
      const dir = store.dir(meta.id);
      // создаём дерево, чтобы обход был нетривиальным
      for (let i = 0; i < 5; i++) {
        const sub = path.join(dir, 'tasks', `sub-${i}`);
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, 'f.txt'), 'z'.repeat(1000));
      }
      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 0);
      await store.dirSizeAsync(meta.id);
      clearInterval(timer);
      // асинхронный обход даёт очереди поработать (setInterval хотя бы раз тикал)
      expect(ticks).toBeGreaterThan(0);
      expect(await store.dirSizeAsync(meta.id)).toBe(store.dirSize(meta.id));
    });
  });

  describe('конкурентные get/save', () => {
    it('чередующиеся save и внешние записи остаются согласованными', () => {
      const meta = store.create('Гонка');
      for (let i = 0; i < 25; i++) {
        // мутация через store
        const m = store.get(meta.id)!;
        m.name = `save-${i}`;
        store.save(m);
        expect(store.get(meta.id)?.name).toBe(`save-${i}`);
        // внешняя запись поверх (имя растёт с i → размер файла гарантированно
        // другой, stat-сверка надёжна даже при совпадении тика mtime)
        const extName = `ext-${i} ${'y'.repeat(i + 10)}`;
        fs.writeFileSync(ctxJsonPath(meta.id), JSON.stringify({ ...m, name: extName }));
        expect(store.get(meta.id)?.name).toBe(extName);
      }
      // финальное состояние через store сохраняется корректно
      const final = store.get(meta.id)!;
      final.name = 'final';
      store.save(final);
      expect(store.get(meta.id)?.name).toBe('final');
      expect(store.list().length).toBe(1);
    });

    it('appendMessage обновляет lastMessageAt через кэш', () => {
      const meta = store.create('Сообщения');
      store.get(meta.id); // прогрев
      const ts = Date.now();
      store.appendMessage(meta.id, { role: 'user', text: 'hi', ts });
      expect(store.get(meta.id)?.lastMessageAt).toBe(ts);
    });
  });
});