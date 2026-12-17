import { describe, it, expect, beforeEach } from 'vitest';
import { ContextStore, Message } from '../src/context-store';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('ContextStore', () => {
  let storeRoot: string;
  let store: ContextStore;

  beforeEach(() => {
    storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-test-'));
    store = new ContextStore(storeRoot, 'default-agent');
  });

  it('should create a work context with proper structure', () => {
    const meta = store.create('Test Task', 'work');
    expect(meta.id).toBeDefined();
    expect(meta.name).toBe('Test Task');
    expect(meta.activeAgentId).toBe('default-agent');
    expect(meta.handoffs).toEqual([]);

    const dir = store.dir(meta.id);
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'context.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'tasks'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'results'))).toBe(true);
  });

  it('should create a training context', () => {
    const meta = store.create('Training Session', 'training');
    expect(meta.id).toBeDefined();
    expect(store.isTrainingContext(meta.id)).toBe(true);

    const dir = store.trainingDir(meta.id);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('should save and retrieve context metadata', () => {
    const meta = store.create('Task to Retrieve');
    const retrieved = store.get(meta.id);

    expect(retrieved).toBeDefined();
    expect(retrieved!.id).toBe(meta.id);
    expect(retrieved!.name).toBe('Task to Retrieve');
  });

  it('should list contexts', () => {
    store.create('First Task');
    store.create('Second Task');
    const contexts = store.list();
    expect(contexts.length).toBe(2);
  });

  it('should append and read messages (JSONL)', () => {
    const meta = store.create('Chat Task');

    const msg1: Message = { role: 'user', text: 'Hello', ts: Date.now() };
    const msg2: Message = { role: 'assistant', agentId: 'default-agent', text: 'Hi!', ts: Date.now() + 1 };
    const msg3: Message = { role: 'system', text: 'System note', thinking: 'Internal thought', ts: Date.now() + 2 };

    store.appendMessage(meta.id, msg1);
    store.appendMessage(meta.id, msg2);
    store.appendMessage(meta.id, msg3);

    const messages = store.readMessages(meta.id);
    expect(messages.length).toBe(3);
    expect(messages[0].role).toBe('user');
    expect(messages[0].text).toBe('Hello');
    expect(messages[1].agentId).toBe('default-agent');
    expect(messages[2].thinking).toBe('Internal thought');
  });

  it('should update context fields', () => {
    const meta = store.create('Updatable Task');
    const updated = store.get(meta.id)!;

    updated.name = 'Updated Name';
    updated.activeAgentId = 'other-agent';
    store.save(updated);

    const reloaded = store.get(meta.id);
    expect(reloaded!.name).toBe('Updated Name');
    expect(reloaded!.activeAgentId).toBe('other-agent');
  });

  it('should apply skills to context', () => {
    const meta = store.create('Skill Task');
    const updated = store.applySkills(meta.id, ['skill-a', 'skill-b']);

    expect(updated.skills).toEqual(['skill-a', 'skill-b']);

    const reloaded = store.get(meta.id);
    expect(reloaded!.skills).toContain('skill-a');
    expect(reloaded!.skills).toContain('skill-b');
  });

  it('should delete a context', () => {
    const meta = store.create('Delete Me');
    store.delete(meta.id);
    const retrieved = store.get(meta.id);
    expect(retrieved).toBeUndefined();
  });

  // ——— WP-C: delete-race guard, битые jsonl-строки, коллизия id, атомарный save ———

  describe('delete-race guard (WP-C/M4)', () => {
    it('appendMessage после удаления контекста не пересоздаёт осиротевший каталог', () => {
      const meta = store.create('Race');
      store.appendMessage(meta.id, { role: 'user', text: 'до удаления', ts: Date.now() });
      store.delete(meta.id);

      // Стрим удалённого контекста ещё жив и пытается дописать сообщение
      store.appendMessage(meta.id, { role: 'assistant', agentId: 'a', text: 'после удаления', ts: Date.now() });

      // Каталог НЕ должен быть recreated (осиротевший messages.jsonl невозможен)
      expect(fs.existsSync(store.dir(meta.id))).toBe(false);
      // И нормальная запись в живой контекст продолжает работать
      const other = store.create('Живой');
      store.appendMessage(other.id, { role: 'user', text: 'ok', ts: Date.now() });
      expect(store.readMessages(other.id)).toHaveLength(1);
    });
  });

  describe('truncateHistory — толерантность к битым строкам (WP-C/M6)', () => {
    it('битая jsonl-строка фильтруется, обрезка работает частично', () => {
      const meta = store.create('Corrupt');
      store.appendMessage(meta.id, { role: 'user', text: 'm0', ts: 1 });
      store.appendMessage(meta.id, { role: 'user', text: 'm1', ts: 2 });
      // Повреждаем файл: между строками — мусор без JSON
      const p = path.join(store.dir(meta.id), 'messages.jsonl');
      fs.writeFileSync(p, '{"role":"user","text":"m0","ts":1}\nНЕ-JSON\n{"role":"user","text":"m2","ts":3}\n', 'utf8');

      // Раньше здесь был TypeError → 500
      let remaining: Message[];
      expect(() => { remaining = store.truncateHistory(meta.id, 5); }).not.toThrow();
      expect(remaining).toHaveLength(2); // m0 + m2, битая отфильтрована
      const reread = store.readMessages(meta.id);
      expect(reread.map((m) => m.text)).toEqual(['m0', 'm2']);
    });
  });

  describe('коллизия id контекста (WP-C/L5)', () => {
    it("create() не перезаписывает занятый id, а выделяет свободный", () => {
      const first = store.create('Первый');
      // Детерминированный сценарий: первая проверка занятости отдаёт «занято» —
      // allocateCtxId должен повторить генерацию и отдать свободный id.
      const realTaken = (store as any).isCtxIdTaken.bind(store);
      let calls = 0;
      (store as any).isCtxIdTaken = (id: string) => {
        calls++;
        return calls === 1 ? true : realTaken(id);
      };

      const second = store.create('Второй');

      // Попытка коллизии была — id ушёл на повторную генерацию
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(second.id).not.toBe(first.id);
      // Первый контекст цел — каталог и данные не перезаписаны
      expect(fs.existsSync(store.dir(first.id))).toBe(true);
      expect(store.get(first.id)?.name).toBe('Первый');
      expect(store.get(second.id)?.name).toBe('Второй');
    });

    it('каталог существовавшего контекста помечается занятым', () => {
      const meta = store.create('Свободный');
      expect((store as any).isCtxIdTaken(meta.id)).toBe(true);
    });
  });

  describe('атомарный save (WP-C)', () => {
    it('save пишет валидный context.json и не оставляет tmp-мусора', () => {
      const meta = store.create('Atomic');
      meta.name = 'Новое имя';
      store.save(meta);
      const dir = store.dir(meta.id);
      const raw = fs.readFileSync(path.join(dir, 'context.json'), 'utf8');
      expect(JSON.parse(raw).name).toBe('Новое имя');
      // Точный rename: .tmp файлов в каталоге контекста не осталось
      const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });
  });
});
