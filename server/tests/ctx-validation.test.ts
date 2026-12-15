import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ContextStore,
  isValidCtxId,
  InvalidCtxIdError,
  CTX_ID_PATTERN,
  type ContextMeta,
  type Message,
} from '../src/context-store';

/** Payload'ы path traversal / невалидных id. */
const MALICIOUS: string[] = [
  '..',
  '../..',
  '../../etc',
  '../../../important',
  '/etc',
  '/etc/passwd',
  os.tmpdir(),
  path.join(os.tmpdir(), 'evil'),
  '05068eb3/../../etc',
  '../victim',
  '..\\..\\etc',
  'test-ctx',      // директория-артефакт из репозитория (не контекст)
  '',
  'ABCDEF12',      // не lowercase hex
  'gghhhhhh',      // не hex
  'abcdefg',       // 7 символов
  'abcdefgh',      // 8 символов, но g/h — не hex
];

describe('isValidCtxId', () => {
  it('принимает реальный формат id (8 lowercase hex)', () => {
    expect(CTX_ID_PATTERN.test('05068eb3')).toBe(true);
    expect(isValidCtxId('deadbeef')).toBe(true);
    expect(isValidCtxId('00000000')).toBe(true);
  });

  it('отбивает traversal-подобные и не-hex значения', () => {
    for (const bad of ['..', '../..', '../../etc', '/etc', os.tmpdir(), '05068eb3/../../etc', '../victim', '..\\..\\etc', 'ABCDEF12', 'gghhhhhh', 'abcdefg', 'abcdefgh', '', 'test-ctx']) {
      expect(isValidCtxId(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('отбивает не-строки', () => {
    expect(isValidCtxId(null)).toBe(false);
    expect(isValidCtxId(undefined)).toBe(false);
    expect(isValidCtxId(42)).toBe(false);
    expect(isValidCtxId({})).toBe(false);
    expect(isValidCtxId(['deadbeef'])).toBe(false);
  });
});

describe('ContextStore ctxId validation (path traversal)', () => {
  let baseTmp: string;
  let storeRoot: string;
  let store: ContextStore;
  let victimDir: string;
  let victimFile: string;

  beforeEach(() => {
    baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-val-'));
    storeRoot = path.join(baseTmp, 'contexts');
    store = new ContextStore(storeRoot, 'default-agent');
    // «Жертва» — соседняя директория, в которую должен упираться traversal
    victimDir = path.join(baseTmp, 'victim');
    fs.mkdirSync(victimDir, { recursive: true });
    victimFile = path.join(victimDir, 'important.txt');
    fs.writeFileSync(victimFile, 'secret');
  });

  afterEach(() => {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  });

  it('resolveCtxDir: happy path для реального id', () => {
    const meta = store.create('Task');
    expect(meta.id).toMatch(/^[0-9a-f]{8}$/);
    const dir = store.resolveCtxDir(meta.id);
    expect(dir).toBe(path.resolve(storeRoot, meta.id));
    expect(dir.startsWith(path.resolve(storeRoot) + path.sep)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it.each(MALICIOUS.filter((s) => s.length > 0))('resolveCtxDir(%j) бросает InvalidCtxIdError', (bad) => {
    expect(() => store.resolveCtxDir(bad)).toThrow(InvalidCtxIdError);
  });

  it('resolveCtxDir("") бросает InvalidCtxIdError', () => {
    expect(() => store.resolveCtxDir('')).toThrow(InvalidCtxIdError);
  });

  it('delete с traversal-подобным ctxId не удаляет чужие директории', () => {
    expect(() => store.delete('../victim')).toThrow(InvalidCtxIdError);
    expect(fs.existsSync(victimFile)).toBe(true);
    // ".." разрешился бы в baseTmp — тоже должно отбиваться
    expect(() => store.delete('..')).toThrow(InvalidCtxIdError);
    expect(fs.existsSync(baseTmp)).toBe(true);
    expect(fs.existsSync(victimFile)).toBe(true);
  });

  it('deleteTraining("..") не стирает соседний training-каталог', () => {
    const trainingRoot = path.join(baseTmp, 'training');
    expect(fs.existsSync(trainingRoot)).toBe(true);
    fs.writeFileSync(path.join(trainingRoot, 'keep.txt'), 'x');
    expect(() => store.deleteTraining('..')).toThrow(InvalidCtxIdError);
    expect(fs.existsSync(path.join(trainingRoot, 'keep.txt'))).toBe(true);
  });

  it('deleteMistakes-путь: mistakesDir валидируется через все resolve*-методы', () => {
    expect(() => store.resolveDir('../../etc')).toThrow(InvalidCtxIdError);
    expect(() => store.mistakesDir('05068eb3/../../..')).toThrow(InvalidCtxIdError);
  });

  it('все публичные методы с ctxId отбивают path traversal', () => {
    const bad = '../../etc';
    const meta = store.create('Meta');
    const calls: Array<[string, () => unknown]> = [
      ['get', () => store.get(bad)],
      ['getTraining', () => store.getTraining(bad)],
      ['isTrainingContext', () => store.isTrainingContext(bad)],
      ['dir', () => store.dir(bad)],
      ['trainingDir', () => store.trainingDir(bad)],
      ['mistakesDir', () => store.mistakesDir(bad)],
      ['resolveDir', () => store.resolveDir(bad)],
      ['readMessages', () => store.readMessages(bad)],
      ['appendMessage', () => store.appendMessage(bad, { role: 'user', text: 'x', ts: 1 } as Message)],
      ['truncateHistory', () => store.truncateHistory(bad, 0)],
      ['dirSize', () => store.dirSize(bad)],
      ['maskPaths', () => store.maskPaths(bad, 'text')],
      ['delete', () => store.delete(bad)],
      ['deleteTraining', () => store.deleteTraining(bad)],
      ['applySkills', () => store.applySkills(bad, [])],
      ['save с чужим id', () => store.save({ ...meta, id: bad } as ContextMeta)],
    ];
    for (const [name, fn] of calls) {
      expect(fn, name).toThrow(InvalidCtxIdError);
    }
    // Ничто внешнее не тронуто
    expect(fs.existsSync(victimFile)).toBe(true);
    // Реальный контекст цел
    expect(store.get(meta.id)).toBeDefined();
  });

  it('абсолютный путь как ctxId отбивается', () => {
    const abs = path.join(os.tmpdir(), 'whatever');
    expect(() => store.resolveCtxDir(abs)).toThrow(InvalidCtxIdError);
    expect(() => store.appendMessage(abs, { role: 'user', text: 'x', ts: 1 })).toThrow(InvalidCtxIdError);
  });

  it('happy path: реальный формат id проходит все операции', () => {
    const meta = store.create('Real Task');
    expect(meta.id).toMatch(/^[0-9a-f]{8}$/);

    store.appendMessage(meta.id, { role: 'user', text: 'hi', ts: 1 });
    expect(store.readMessages(meta.id)).toHaveLength(1);

    store.truncateHistory(meta.id, 0);
    expect(store.readMessages(meta.id)).toHaveLength(0);

    expect(store.get(meta.id)!.id).toBe(meta.id);
    expect(store.dirSize(meta.id)).toBeGreaterThanOrEqual(0);
    expect(store.resolveCtxDir(meta.id)).toBe(path.resolve(storeRoot, meta.id));

    store.delete(meta.id);
    expect(store.get(meta.id)).toBeUndefined();
  });

  it('list()/listTraining()/findMistakesSession() пропускают директории-артефакты с невалидным именем', () => {
    store.create('OK Task');
    // Как мусорные каталоги test-ctx/list-test в репозитории
    fs.mkdirSync(path.join(storeRoot, 'test-ctx'), { recursive: true });
    fs.mkdirSync(path.join(baseTmp, 'training', 'weird-name'), { recursive: true });
    fs.mkdirSync(path.join(baseTmp, 'flow-mistakes', 'junk'), { recursive: true });

    const list = store.list();
    expect(list.map((c) => c.name)).toContain('OK Task');
    expect(store.listTraining()).toEqual([]);
    expect(store.findMistakesSession('deadbeef')).toBeNull();
  });
});