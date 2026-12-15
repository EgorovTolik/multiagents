/**
 * Тесты WP-9: atomic locking + safe backup rotation + plansDir через env/опцию.
 *
 * Lock: reentrant promise-chain mutex в процессе + file-lock (${file}.lock)
 * для multi-process с retry, тайм-аутом и отбором stale-локов.
 * Backup: copy вместо rename (падение между шагами не теряет основной файл),
 * .prev удаляется после успеха, temp-файл убирается при ошибке записи.
 *
 * Все записи изолированы в tmpdir через contextsRoot.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir, open, utimes } from 'fs/promises';
import fs from 'fs';
import { join, resolve as pathResolve } from 'path';
import { tmpdir } from 'os';
import { PlanManager } from '../src/planmanager.js';
import { Plan } from '../src/plan.js';

// Управление падением rename для теста «сбой между шагами бэкапа»
const h = vi.hoisted(() => ({ failRename: false }));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    rename: async (...args) => {
      if (h.failRename) throw new Error('EIO: simulated rename failure');
      return actual.rename(...args);
    },
  };
});

let rootDir;
let mgr;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-locking-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
});

afterEach(async () => {
  delete process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS;
  delete process.env.PLAN_MANAGER_LOCK_STALE_MS;
  delete process.env.PLAN_MANAGER_CONTEXTS_ROOT;
  h.failRename = false;
  await rm(rootDir, { recursive: true, force: true });
});

/** Перечитать план с диска принудительно (сброс кэша менеджера). */
async function reload(planId) {
  mgr.removeCachedPlan(planId);
  const plan = await mgr.loadPlan('ctx1', planId);
  expect(plan).not.toBeNull();
  return plan;
}

/** Список временных файлов плана в его директории. */
async function listTempFiles(planFilePath) {
  const dir = join(planFilePath, '..');
  const base = planFilePath.split('/').pop();
  const files = await readdir(dir);
  return files.filter(f => f.startsWith(`${base}.tmp-`));
}

describe('Lock: конкурентные записи не теряют обновления', () => {
  it('параллельные save() двух РАЗНЫХ планов не мешают друг другу — оба сохранены', async () => {
    const planA = await mgr.createPlan('ctx1', { title: 'План A', createdBy: 't' });
    const planB = await mgr.createPlan('ctx1', { title: 'План B', createdBy: 't' });

    await Promise.all([
      planA.addStep('Шаг A'),
      planA.addStep('Шаг A2'),
      planB.addStep('Шаг B'),
    ]);

    const a = await reload(planA.id);
    const b = await reload(planB.id);
    expect(a.steps.length).toBe(2);
    expect(b.steps.length).toBe(1);
    // Оба файла валидны и читаются fallback-логикой без .prev
    expect(fs.existsSync(`${planA.filePath}.prev`)).toBe(false);
    expect(fs.existsSync(`${planB.filePath}.prev`)).toBe(false);
  });

  it('параллельные save() ОДНОГО плана сериализуются — файл валиден, мусора нет', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Исходный', createdBy: 't' });
    await plan.addStep('Шаг 1');

    // Два независимых экземпляра одного и того же файла («два процесса»)
    const raw = JSON.parse(await readFile(plan.filePath, 'utf-8'));
    const copyA = Plan.fromJSON(raw, plan.filePath);
    const copyB = Plan.fromJSON(raw, plan.filePath);

    copyA.title = 'Заголовок от A';
    copyB.title = 'Заголовок от B';

    await Promise.all([copyA.save(), copyB.save()]);

    // Файл валидный JSON, заголовок — один из двух (last-write-wins), без потерь структуры
    const finalRaw = JSON.parse(await readFile(plan.filePath, 'utf-8'));
    expect(['Заголовок от A', 'Заголовок от B']).toContain(finalRaw.title);
    expect(finalRaw.steps.length).toBe(1);

    // Никаких temp-файлов и stale .prev после успеха
    expect(await listTempFiles(plan.filePath)).toHaveLength(0);
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(false);
  });
});

describe('Lock: тайм-аут и stale-локи', () => {
  it('чужой file-lock → явная ошибка с именем файла, а не вечное ожидание', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const lockPath = `${plan.filePath}.lock`;

    // «Другой процесс» держит лок
    const fh = await open(lockPath, 'wx');
    await fh.writeFile('other-pid\n');
    await fh.close();

    process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS = '200';

    await expect(plan.save()).rejects.toThrow(/File-lock timeout/);
    try {
      await plan.save();
      expect.unreachable('save() должна была упасть по тайм-ауту');
    } catch (e) {
      // В ошибке — имя конкретного lock-файла
      expect(e.message).toContain(lockPath);
    }

    await rm(lockPath, { force: true });
  });

  it('stale lock (держатель умер) отбирается — save() проходит', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const lockPath = `${plan.filePath}.lock`;

    // Лок возрастом 60с при stale-пороге 30с (default) → протухший
    const fh = await open(lockPath, 'wx');
    await fh.writeFile('dead-pid\n');
    await fh.close();
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);

    await expect(plan.addStep('После stale-лока')).resolves.toBeDefined();

    // Лок освобождён успешным save, данные на месте
    expect(fs.existsSync(lockPath)).toBe(false);
    const reloaded = await reload(plan.id);
    expect(reloaded.steps.length).toBe(1);
  });
});

describe('Backup: safe rotation .prev', () => {
  it('.prev удаляется после каждого успешного сохранения', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(false);

    await plan.addStep('Шаг 1');
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(false);

    await plan.setStepStatus(plan.steps[0].id, 'done');
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(false);

    JSON.parse(await readFile(plan.filePath, 'utf-8')); // валидный JSON
  });

  it('падение rename между бэкапом и заменой НЕ теряет основной файл', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Основной', createdBy: 't' });
    await plan.addStep('Шаг 1');

    const before = await readFile(plan.filePath, 'utf-8');

    // Финальный rename падает → основной файл должен остаться нетронутым
    h.failRename = true;
    await expect(plan.addStep('Шаг 2')).rejects.toThrow(/EIO/);

    // Основной файл — прежняя версия v1, валидный JSON
    const after = await readFile(plan.filePath, 'utf-8');
    expect(after).toBe(before);
    JSON.parse(after);

    // Temp-файл убран, .prev с предыдущей версией создан (rotation window)
    expect(await listTempFiles(plan.filePath)).toHaveLength(0);
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(true);
    const prevRaw = JSON.parse(await readFile(`${plan.filePath}.prev`, 'utf-8'));
    expect(prevRaw.steps.length).toBe(1);

    // Следующее успешное сохранение ротирует .prev и убирает его
    h.failRename = false;
    await plan.setStepTask(plan.steps[0].id, 'Шаг 1 (обновлён)');
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(false);
    const finalRaw = JSON.parse(await readFile(plan.filePath, 'utf-8'));
    expect(finalRaw.steps[0].task).toBe('Шаг 1 (обновлён)');
  });
});

describe('MEDIUM: attachTaskFile/attachResultFile/setPlan — валидация', () => {
  it('attachTaskFile/attachResultFile: пустой/не-строковый filePath → TypeError', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Шаг');

    await expect(plan.attachTaskFile(step.id, '')).rejects.toThrow(TypeError);
    await expect(plan.attachTaskFile(step.id, null)).rejects.toThrow(TypeError);
    await expect(plan.attachResultFile(step.id, '   ')).rejects.toThrow(TypeError);
    await expect(plan.attachResultFile(step.id, 42)).rejects.toThrow(TypeError);

    // Валидный вызов работает и сохраняется
    await plan.attachTaskFile(step.id, 'tasks/x.md');
    const reloaded = await reload(plan.id);
    const rStep = await reloaded.findStepById(step.id);
    expect(rStep.taskFiles).toHaveLength(1);
  });

  it('setPlan: неизвестный тип аргумента → TypeError (а не тихий no-op)', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Шаг');

    await expect(plan.setPlan(step.id, 42)).rejects.toThrow(TypeError);
    await expect(plan.setPlan(step.id, null)).rejects.toThrow(TypeError);
    await expect(plan.setPlan(step.id, { notAPlan: true })).rejects.toThrow(TypeError);
  });
});

describe('plansDir: явная опция / env вместо cwd-эвристики', () => {
  it('PLAN_MANAGER_CONTEXTS_ROOT задаёт корень contexts', async () => {
    const envRoot = join(tmpdir(), 'pm-env-root-' + process.pid);
    process.env.PLAN_MANAGER_CONTEXTS_ROOT = envRoot;
    try {
      const m = new PlanManager();
      expect(m.contextsRoot).toBe(envRoot);
      expect(m.plansDirFor('ctxX')).toBe(join(envRoot, 'ctxX', 'plans'));

      const plan = await m.createPlan('ctxX', { title: 'Env root', createdBy: 't' });
      expect(plan.filePath.startsWith(join(envRoot, 'ctxX', 'plans'))).toBe(true);
      fs.rmSync(envRoot, { recursive: true, force: true });
    } finally {
      delete process.env.PLAN_MANAGER_CONTEXTS_ROOT;
      fs.rmSync(envRoot, { recursive: true, force: true });
    }
  });

  it('явная опция contextsRoot имеет приоритет над env', () => {
    process.env.PLAN_MANAGER_CONTEXTS_ROOT = join(tmpdir(), 'pm-env-wins');
    try {
      const explicit = join(tmpdir(), 'pm-explicit-wins');
      const m = new PlanManager({ contextsRoot: explicit });
      expect(m.contextsRoot).toBe(explicit);
    } finally {
      delete process.env.PLAN_MANAGER_CONTEXTS_ROOT;
    }
  });

  it('default без env/опции — legacy-эвристика ROOT_DIR/contexts (обратимая совместимость)', () => {
    delete process.env.PLAN_MANAGER_CONTEXTS_ROOT;
    const m = new PlanManager();
    // Формула legacy: resolve(process.cwd(), '..') + '/contexts'
    expect(m.contextsRoot).toBe(pathResolve(process.cwd(), '..', 'contexts'));
  });
});