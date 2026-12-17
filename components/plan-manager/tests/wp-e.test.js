/**
 * Тесты WP-E («plan-manager: корректность»).
 *
 * Покрытые находки (docs/code-review-report-2026-12-17.md, Приложение 4):
 * - M1: Plan.addPlan() реально сохраняет подплан на диск (subplans/ без коллизий);
 * - M2: guard циклов planFile A→B→A (depth-limit вместо stack overflow);
 * - M3: releaseFileLock с owner-check (pid+токен) — чужой лок не удаляется;
 * - M4: ключ кэша ctxId+planId + mtime-проверка устаревания (lost update);
 * - M6: поле version в JSON + миграция v0→v1 при загрузке;
 * - M7: удаление шага с planFile убирает файл подплана-сироты;
 *   WP-R3a (#11/D5): shared subplan (два шага на один файл) — файл цел,
 *   пока есть живая ссылка (покрыто в r3a.test.js);
 * - M7/M8: getInstance(options) после создания — предупреждение; mutex
 *   timeout не пускает следующего ждавшего внутрь работающего держателя.
 *
 * Все записи изолированы в tmpdir через contextsRoot.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'fs/promises';
import fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { PlanManager } from '../src/planmanager.js';
import { Plan, runExclusive, acquireFileLock, releaseFileLock } from '../src/plan.js';
import { getLogger, setLogger } from '../src/logger.js';

let rootDir;
let mgr;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-wpe-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
});

afterEach(async () => {
  delete process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS;
  await rm(rootDir, { recursive: true, force: true });
});

describe('M1: addPlan сохраняет подплан на диск', () => {
  it('Plan без filePath → сохраняется в <plans>/subplans/, step.plan() работает после перезагрузки', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = new Plan({ id: randomUUID(), title: 'Подплан', createdBy: 't' });

    const step = await plan.addPlan(sub);

    // Раскладка: поддиректория subplans/, НЕ корень plans/ (иначе коллизия
    // с корневыми планами контекста, которые читает listPlans)
    expect(step.planFile).toBeTruthy();
    expect(step.planFile).toContain(join('subplans'));
    expect(fs.existsSync(step.planFile)).toBe(true);

    // listPlans не видит внешний подплан как корневой план контекста
    const items = await mgr.listPlans('ctx1');
    expect(items.find(i => i.id === sub.id)).toBeUndefined();

    // Перезагрузка «чистым» менеджером → step.plan() загружает подплан с диска
    const mgr2 = new PlanManager({ contextsRoot: rootDir });
    const reloaded = await mgr2.loadPlan('ctx1', plan.id);
    const rStep = await reloaded.findStepById(step.id);
    expect(rStep).not.toBeNull();
    const embedded = await rStep.plan();
    expect(embedded).not.toBeNull();
    expect(embedded.title).toBe('Подплан');
  });

  it('Plan с существующим filePath → используется как есть (без копии)', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });

    const step = await plan.addPlan(sub);

    expect(step.planFile).toBe(sub.filePath);
    expect(fs.existsSync(step.planFile)).toBe(true);
    expect(step._plan).toBe(sub);
  });
});

describe('M2: guard циклов planFile A→B→A', () => {
  /** Файл плана с одним шагом, ссылающимся на другой файл плана. */
  const cyclicPlanJson = (id, title, planFile) => JSON.stringify({
    id,
    title,
    createdBy: 't',
    status: 'planning',
    steps: [{ id: `${id}-s1`, task: 'x', status: 'pending', planFile }]
  });

  it('countSteps/detailed/findStepById бросают явную ошибку при цикле A→B→A', async () => {
    const cycDir = join(rootDir, 'cycle');
    await mkdir(cycDir, { recursive: true });
    const aPath = join(cycDir, 'a.json');
    const bPath = join(cycDir, 'b.json');
    await writeFile(aPath, cyclicPlanJson('plan-a', 'A', bPath), 'utf-8');
    await writeFile(bPath, cyclicPlanJson('plan-b', 'B', aPath), 'utf-8');

    const pm = new PlanManager({ contextsRoot: rootDir });
    const pa = await pm.loadPlanByFile(aPath);
    expect(pa).not.toBeNull();

    // Рекурсивные обходы упираются в предел глубины и бросают явную ошибку
    await expect(pa.countSteps()).rejects.toThrow(/вложенност|цикл/);
    await expect(pa.detailed()).rejects.toThrow(/вложенност|цикл/);

    // WP-R3a (#12): findStepById больше НЕ глотает depth-guard в «не найден» —
    // пробрасывает nestingDepthError (маркер isNestingDepthError) наверх,
    // консистентно с countSteps/detailed; БЕЗ stack overflow.
    const cycleErr = await pa.findStepById('missing-id').catch(e => e);
    expect(cycleErr).toBeInstanceOf(Error);
    expect(/вложенност|цикл/.test(cycleErr.message)).toBe(true);
    expect(cycleErr.isNestingDepthError).toBe(true);
  });
});

describe('M3: releaseFileLock с проверкой владельца', () => {
  it('перезаписанный «чужой» лок НЕ удаляется при release; свой — удаляется', async () => {
    const lockPath = join(rootDir, 'owner-check.lock');

    const token = await acquireFileLock(lockPath, 1000, 30000);
    expect(fs.existsSync(lockPath)).toBe(true);

    // «Другой процесс» отобрал лок как stale и записал свой токен
    await writeFile(lockPath, '999999:foreign-token\n', 'utf-8');

    await releaseFileLock(lockPath, token);
    // Чужой свежий лок цел — иначе два писателя окажутся внутри лока
    expect(fs.existsSync(lockPath)).toBe(true);

    await rm(lockPath, { force: true });

    // Штатный путь: свой лок удаляется по совпадению токена
    const token2 = await acquireFileLock(lockPath, 1000, 30000);
    await releaseFileLock(lockPath, token2);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('release без токена — legacy-поведение (безусловное удаление)', async () => {
    const lockPath = join(rootDir, 'legacy-release.lock');
    await acquireFileLock(lockPath, 1000, 30000);
    await writeFile(lockPath, 'who-cares\n', 'utf-8');
    await releaseFileLock(lockPath); // без токена
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

describe('M4: кэш ctxId+planId и mtime-проверка устаревания', () => {
  it('один planId в двух контекстах — разные записи кэша; legacy-вызовы по planId работают', async () => {
    const pA = await mgr.createPlan('ctxA', { title: 'A', createdBy: 't' });

    // Файл с ТЕМ ЖЕ id во втором контексте, но другим заголовком
    const dirB = join(rootDir, 'ctxB', 'plans');
    await mkdir(dirB, { recursive: true });
    const rawB = JSON.parse(await readFile(pA.filePath, 'utf-8'));
    rawB.title = 'B-копия';
    await writeFile(join(dirB, `${pA.id}.json`), JSON.stringify(rawB), 'utf-8');

    const fromA = await mgr.loadPlan('ctxA', pA.id);
    const fromB = await mgr.loadPlan('ctxB', pA.id);

    // Разные записи кэша (раньше ключ был только planId → коллизия)
    expect(fromA).not.toBe(fromB);
    expect(fromA.title).toBe('A');
    expect(fromB.title).toBe('B-копия');
    expect(fromB.filePath).toContain(join('ctxB'));

    // Точный доступ по ctxId
    expect(mgr.getCachedPlan(pA.id, 'ctxA')).toBe(fromA);
    expect(mgr.getCachedPlan(pA.id, 'ctxB')).toBe(fromB);

    // Удаление одного контекста не трогает другой
    mgr.removeCachedPlan(pA.id, 'ctxB');
    expect(mgr.getCachedPlan(pA.id, 'ctxB')).toBeNull();
    expect(mgr.getCachedPlan(pA.id, 'ctxA')).toBe(fromA);

    // Legacy: getCachedPlan/removeCachedPlan по одному planId
    expect(mgr.getCachedPlan(pA.id)).toBeTruthy();
    mgr.removeCachedPlan(pA.id);
    expect(mgr.getCachedPlan(pA.id)).toBeNull();
  });

  it('внешний процесс изменил файл → loadPlan перечитывает с диска (lost update)', async () => {
    const p = await mgr.createPlan('ctxC', { title: 'orig', createdBy: 't' });
    const cached = await mgr.loadPlan('ctxC', p.id); // кэш горячий

    await new Promise(r => setTimeout(r, 5)); // различимость mtime
    const raw = JSON.parse(await readFile(p.filePath, 'utf-8'));
    raw.title = 'внешнее изменение';
    await writeFile(p.filePath, JSON.stringify(raw), 'utf-8');

    const fresh = await mgr.loadPlan('ctxC', p.id);
    expect(fresh).not.toBe(cached);
    expect(fresh.title).toBe('внешнее изменение');
  });
});

describe('M6: версия схемы JSON-плана', () => {
  it('сохранённый план содержит version: 1', async () => {
    const p = await mgr.createPlan('ctx1', { title: 'V', createdBy: 't' });
    const raw = JSON.parse(await readFile(p.filePath, 'utf-8'));
    expect(raw.version).toBe(1);
  });

  it('файл v0 (без version) мигрирует при загрузке; ре-сейв пишет version', async () => {
    const legacyDir = join(rootDir, 'ctxLegacy', 'plans');
    await mkdir(legacyDir, { recursive: true });
    const legacyPath = join(legacyDir, 'legacy1.json');
    await writeFile(legacyPath, JSON.stringify({
      id: 'legacy1',
      title: 'L',
      createdBy: 't',
      status: 'planning',
      steps: [{ id: 's1', task: 'x', status: 'pending' }]
    }), 'utf-8');

    const loaded = await mgr.loadPlan('ctxLegacy', 'legacy1');
    expect(loaded).not.toBeNull();
    expect(loaded.version).toBe(1); // точка миграции v0 → v1

    await loaded.addStep('новый шаг');
    const raw2 = JSON.parse(await readFile(legacyPath, 'utf-8'));
    expect(raw2.version).toBe(1);
    expect(raw2.steps.length).toBe(2);
  });
});

describe('M7: сироты подпланов', () => {
  it('удаление вложенного шага с planFile удаляет файл подплана', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const parent = await plan.addStep('Родитель');

    const subB = new Plan({ id: randomUUID(), title: 'B', createdBy: 't' });
    subB.filePath = join(rootDir, 'orphan-b.json');
    await subB.save();

    const nested = await plan.addSubStep(parent.id, 'Вложенный');
    await plan.setPlan(nested.id, subB);
    expect(fs.existsSync(subB.filePath)).toBe(true);

    await plan.removeStep(nested.id);
    expect(fs.existsSync(subB.filePath)).toBe(false);
  });
});

describe('M7/M8: singleton и mutex timeout', () => {
  it('getInstance с другим contextsRoot после создания — тот же экземпляр + предупреждение', () => {
    const warns = [];
    const origWarn = getLogger().warn;
    setLogger({ warn: (...args) => warns.push(args.join(' ')) });
    try {
      const i1 = PlanManager.getInstance();
      const i2 = PlanManager.getInstance({ contextsRoot: join(tmpdir(), `wp-e-other-${process.pid}`) });
      expect(i2).toBe(i1); // не пересоздаём — осиротели бы кэши
      expect(warns.some(w => w.includes('contextsRoot'))).toBe(true);
    } finally {
      setLogger({ warn: origWarn });
    }
  });

  it('M8: тайм-аут ждающего не пускает следующего внутрь ещё работающего держателя', async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const key = `wp-e-mutex-order-${randomUUID()}`;
    const order = [];

    process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS = '60';
    const holder = runExclusive(key, async () => {
      order.push('holder-start');
      await sleep(250);
      order.push('holder-end');
    });
    await sleep(20); // держатель гарантированно внутри

    // Ждающий №1 не дождётся и упадёт по тайм-ауту...
    await expect(runExclusive(key, async () => { order.push('waiter1'); })).rejects.toThrow(/timeout/i);

    // ...но ждающий №2 (с большим тайм-аутом) должен войти ТОЛЬКО после
    // фактического завершения держателя, а не сразу за освободившимся №1.
    process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS = '2000';
    const waiter2 = runExclusive(key, async () => {
      order.push('waiter2-start');
      await sleep(5);
      order.push('waiter2-end');
    });

    await holder;
    await waiter2;

    expect(order).toEqual(['holder-start', 'holder-end', 'waiter2-start', 'waiter2-end']);
  });
});