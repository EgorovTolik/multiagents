/**
 * Тесты WP-R1c («plan-manager: регрессии removeStep и _diskSnapshot»).
 *
 * Покрытые находки (todo/re-review-fixes-plan.md, секция WP-R1c):
 * - Баг 1a: Plan.removeStep возвращает true на обоих путях (direct-hit и
 *   «удалено из подшагов/embedded-плана») — раньше undefined ломало цикл
 *   поиска, и удаление шага внутри embedded subplan давало ложный
 *   STEP_NOT_FOUND у корня, хотя шаг уже был удалён и сохранён;
 * - Баг 1b (error-masking, rerun #10): PlanStep.removeStep глотал ЛЮБУЮ
 *   ошибку embedded-удаления в false — теперь только STEP_NOT_FOUND считается
 *   «нормальным ходом поиска», IO/save/depth-guard пробрасываются с контекстом;
 * - Баг 2: Plan.save() обновляет _diskSnapshot после успешной записи →
 *   повторный loadPlan/loadPlanByFile не считает собственный save «внешним
 *   изменением» (нет ложного re-read/warn-спама и identity-churn), при этом
 *   РЕАЛЬНОЕ внешнее изменение по-прежнему детектируется.
 *
 * Все записи изолированы в tmpdir через contextsRoot.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, stat } from 'fs/promises';
import fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { PlanManager } from '../src/planmanager.js';
import { Plan } from '../src/plan.js';
import { setLogger, resetLogger } from '../src/logger.js';

let rootDir;
let mgr;
/** Счётчик warn из логгера компонента (для проверки absence warn-спама). */
let warns;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-r1c-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
  warns = [];
  // Подменяем warn (catch'им «устарел — перечитываю») и debug (тишина в тестах)
  setLogger({
    warn: (...args) => warns.push(args),
    debug: () => {}
  });
});

afterEach(async () => {
  resetLogger();
  await rm(rootDir, { recursive: true, force: true });
});

const staleWarns = () => warns.filter(a => String(a[0] || '').includes('устарел'));

describe('R1c/Баг 1: removeStep булев возврат по всем уровням рекурсии', () => {
  it('удаление шага из embedded-подплана → true на всех уровнях рекурсии; файл подплана обновлён', async () => {
    // Цепочка вложенности (3 уровня plan-рекурсии):
    //   main → stepOuter(planFile=sub1) → stepInner+embedded sub2 → target
    // В sub1 лежит и inline-шаг (вторая ветка обхода), чтобы проверка не
    // проходила «по случайности».
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub1 = await mgr.createPlan('ctx1', { title: 'Sub1', createdBy: 't' });
    const sub2 = await mgr.createPlan('ctx1', { title: 'Sub2', createdBy: 't' });

    await sub1.addStep('Внутренний шаг');                          // inline-шаг в sub1
    const stepWithSub2 = await sub1.addPlan(sub2);                // embedded sub2 в sub1
    expect(fs.existsSync(stepWithSub2.planFile)).toBe(true);
    // target — самый глубокий шаг: живёт внутри sub2 (файл на диске)
    const target = await sub2.addStep('target task');
    // sub2 уже встроен в sub1 через stepWithSub2; сам sub1 — в main
    await main.addPlan(sub1);

    // Удаление через КОРЕНЬ: main → PlanStep.removeStep(embedded sub1)
    //   → Plan.removeStep(sub1) → PlanStep.findStep... нет: direct-hit в sub1?
    // target не в sub1 directly; sub1.removeStep идёт в embedded sub2 → там direct-hit.
    const result = await main.removeStep(target.id);
    expect(result).toBe(true);

    // Файл sub2 на диске обновлён (target удалён), сам sub2-план цел
    const sub2Json = JSON.parse(await readFile(stepWithSub2.planFile, 'utf-8'));
    expect(sub2Json.steps.find(s => s.id === target.id)).toBeUndefined();

    // Файл main на диске: шаг-контейнер с sub1 остался
    const mainJson = JSON.parse(await readFile(main.filePath, 'utf-8'));
    expect(mainJson.steps.length).toBe(1);
  });

  it('удаление inline-подшага во встроенном подплане → true; родительский файл сохранён', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const inner = await sub.addStep('inner');
    const step = await main.addPlan(sub);

    expect(await main.removeStep(inner.id)).toBe(true);

    const subJson = JSON.parse(await readFile(step.planFile, 'utf-8'));
    expect(subJson.steps).toHaveLength(0);
    // Идентичность кэшированного объекта plan-менеджера не «взорвалась»
    expect(await mgr.loadPlan('ctx1', sub.id)).not.toBeNull();
  });

  it('STEP_NOT_FOUND по-прежнему бросается для реально отсутствующего шага (включая поиск по embedded)', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    await sub.addStep('inner');
    await main.addPlan(sub);

    await expect(main.removeStep(randomUUID())).rejects.toThrow(/STEP_NOT_FOUND/);
    // И ушами: embedded-план не должен «съедать» остальные ветки обхода
    const other = await main.addStep('другой шаг верхнего уровня');
    await main.addPlan(await mgr.createPlan('ctx1', { title: 'Sub2', createdBy: 't' }));
    expect(await main.removeStep(other.id)).toBe(true);
  });

  it('error-masking: save/IO-ошибка внутри embedded-удаления пробрасывается, а не глотается в false', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const target = await sub.addStep('target');
    const container = await main.addPlan(sub);

    // Навязываем ошибку записи на ВСТРОЕННЫЙ план (кэшированный объект _plan):
    // splice уже удалит target из памяти, но save упадёт → ошибка должна
    // дойти до вызывающего (раньше catch превращал её в false, и корень
    // бросал misleading STEP_NOT_FOUND).
    const cachedSub = await container.plan();
    expect(cachedSub).toBeTruthy();
    cachedSub.save = async () => {
      const err = new Error('имитация IO-ошибки при сохранении подплана');
      err.code = 'EACCES';
      throw err;
    };

    await expect(main.removeStep(target.id)).rejects.toThrow(/имитация IO-ошибки|Sub|subplans/i);
  });

  it('error-masking: ошибка save верхнего уровня тоже не маскируется STEP_NOT_FOUND', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const s = await plan.addStep('шаг');
    plan.save = async () => {
      throw Object.assign(new Error('диск кончился'), { code: 'ENOSPC' });
    };
    await expect(plan.removeStep(s.id)).rejects.toThrow(/диск кончился/);
  });
});

describe('R1c/Баг 2: _diskSnapshot актуален после save()', () => {
  it('после plan.save() повторный loadPlan НЕ перечитывает с диска и НЕ warn-ит', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    await plan.addStep('шаг 1');            // внутри save() снапшот обновляется
    await plan.save();                       // явный повторный save

    const warnsBefore = staleWarns().length;
    const again = await mgr.loadPlan('ctx1', plan.id);
    expect(again).toBe(plan);                // тот же кэшированный объект (identity)
    expect(staleWarns().length).toBe(warnsBefore);

    // Снапшот совпадает с текущим stat файла
    const st = await stat(plan.filePath);
    expect(plan._diskSnapshot.mtimeMs).toBe(st.mtimeMs);
    expect(plan._diskSnapshot.size).toBe(st.size);
  });

  it('loadPlanByFile после save() тоже возвращает кэш без re-read/warn', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    await plan.addStep('шаг 1');

    const byFile = await mgr.loadPlanByFile(plan.filePath);
    expect(byFile).toBe(plan);
    expect(staleWarns()).toHaveLength(0);
  });

  it('реальное внешнее изменение файла по-прежнему детектируется (регрессия-страховка)', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    await plan.addStep('шаг 1');

    // «Другой процесс» дописывает файл (size/mtime меняются)
    const raw = JSON.parse(await readFile(plan.filePath, 'utf-8'));
    raw.title = 'Внешнее изменение';
    await writeFile(plan.filePath, JSON.stringify(raw, null, 2), 'utf-8');

    const reloaded = await mgr.loadPlan('ctx1', plan.id);
    expect(reloaded).not.toBe(plan);         // кэш выброшен, перечитан с диска
    expect(reloaded.title).toBe('Внешнее изменение');
    expect(staleWarns().length).toBeGreaterThan(0); // warn «устарел» уместен здесь
  });

  it('embedded-подплан: save через родителя обновляет снапшот и подплана тоже', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    await sub.addStep('inner');
    const step = await main.addPlan(sub);

    // План-менеджер видит sub по file:: ключу (поддиректория subplans/ не стандартная)
    const cachedSub = await mgr.loadPlanByFile(step.planFile);
    expect(cachedSub._diskSnapshot).not.toBeNull();

    // Save встроенного подплана должен обновить его снапшот
    await cachedSub.save();
    const st = await stat(step.planFile);
    expect(cachedSub._diskSnapshot.mtimeMs).toBe(st.mtimeMs);

    // Повторный loadPlanByFile — без warn и тот же объект
    const again = await mgr.loadPlanByFile(step.planFile);
    expect(again).toBe(cachedSub);
    expect(staleWarns()).toHaveLength(0);
  });
});
