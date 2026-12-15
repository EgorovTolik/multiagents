/**
 * Тесты персистентности (WP-8).
 * Проверяют, что состояние шагов РЕАЛЬНО пишется на диск:
 * после мутации + перечитывания файла новым экземпляром PlanManager
 * изменения должны быть видны (singleton-кэш PlanManager маскировал баги
 * C5/C4 в in-memory тестах).
 *
 * Все записи изолированы во временной директории (tmpdir) через опцию
 * contextsRoot у PlanManager — ничего не пишется в components/contexts/.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { PlanManager } from '../src/planmanager.js';
import { PlanStep } from '../src/planstep.js';

let rootDir;
let mgr;

/** Перечитать план с диска принудительно (сброс кэша менеджера). */
async function reload(planId) {
  mgr.removeCachedPlan(planId);
  const plan = await mgr.loadPlan('ctx1', planId);
  expect(plan).not.toBeNull();
  return plan;
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-persistence-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe('C5: состояние шага сохраняется на диск', () => {
  it('setStepStatus → перезагрузка из файла → статус сохранён', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Шаг');
    expect(step.status).toBe('pending');

    await plan.setStepStatus(step.id, 'done');

    const reloaded = await reload(plan.id);
    const found = await reloaded.findStepById(step.id);
    expect(found).not.toBeNull();
    expect(found.status).toBe('done');
  });

  it('setStepTask → перезагрузка из файла → описание сохранено', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Исходное описание');

    await plan.setStepTask(step.id, 'Новое описание');

    const reloaded = await reload(plan.id);
    const found = await reloaded.findStepById(step.id);
    expect(found.task).toBe('Новое описание');
  });

  it('addSubStep (inline) → перезагрузка из файла → подшаг на месте', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Родительский шаг');
    const sub = await plan.addSubStep(step.id, 'Подзадача');

    const reloaded = await reload(plan.id);
    const parentReloaded = await reloaded.findStepById(step.id);
    const subs = await parentReloaded.steps();
    expect(subs.length).toBe(1);
    expect(subs[0].task).toBe('Подзадача');
    expect(subs[0].id).toBe(sub.id);
  });

  it('статус вложенного inline-подшага сохраняется на диск', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Родительский шаг');
    const sub = await plan.addSubStep(step.id, 'Подзадача');

    const reloaded = await reload(plan.id);
    await reloaded.setStepStatus(sub.id, 'done');

    const reloaded2 = await reload(plan.id);
    const found = await reloaded2.findStepById(sub.id);
    expect(found).not.toBeNull();
    expect(found.status).toBe('done');
  });

  it('removeStep (inline подшаг) → файл обновлён на диске', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Родительский шаг');
    await plan.addSubStep(step.id, 'Удаляемая подзадача');

    // удаляем подшаг через родительский план
    const parent = await plan.findStepById(step.id);
    const subId = parent._steps[0].id;

    // перед удалением подшаг ДОЛЖЕН быть на диске (иначе тест пустой)
    const preRemove = await reload(plan.id);
    const preParent = await preRemove.findStepById(step.id);
    expect((await preParent.steps()).length).toBe(1);

    await plan.removeStep(subId);

    const reloaded = await reload(plan.id);
    const parentReloaded = await reloaded.findStepById(step.id);
    expect(parentReloaded).not.toBeNull();
    const subs = await parentReloaded.steps();
    expect(subs.length).toBe(0);
  });

  it('removeStep верхнеуровневого шага → файл обновлён на диске', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    await plan.addStep('Шаг 1');
    const step2 = await plan.addStep('Шаг 2');

    await plan.removeStep(step2.id);

    const reloaded = await reload(plan.id);
    expect(reloaded.steps.length).toBe(1);
    expect(await reloaded.findStepById(step2.id)).toBeNull();
  });
});

describe('C4: parentPlan у вложенных шагов после десериализации', () => {
  it('вложенный шаг: parentPlan — родительский PlanStep, а не Plan', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const step = await plan.addStep('Родительский шаг');
    await plan.addSubStep(step.id, 'Дочерний подшаг');

    const reloaded = await reload(plan.id);
    // Напрямую из структуры, без findStepById (он нормализует ссылки сам)
    const top = reloaded.steps[0];
    expect(top.parentPlan).toBe(reloaded);
    const child = top._steps[0];
    expect(child).toBeInstanceOf(PlanStep);
    expect(child.parentPlan).toBe(top); // НЕ reloaded (Plan)
  });

  it('двухуровневая вложенность: цепочка parentPlan корректна', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    const top = await plan.addStep('Верхний шаг');
    const mid = await plan.addSubStep(top.id, 'Средний шаг');
    await plan.addSubStep(mid.id, 'Нижний шаг');

    const reloaded = await reload(plan.id);
    const rTop = reloaded.steps[0];
    expect(rTop.parentPlan).toBe(reloaded);
    const rMid = rTop._steps[0];
    expect(rMid.parentPlan).toBe(rTop);
    const rBottom = rMid._steps[0];
    expect(rBottom.parentPlan).toBe(rMid);
  });
});

describe('использование tmpdir', () => {
  it('планы пишутся в contextsRoot, а не в components/contexts', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Isolated', createdBy: 't' });
    const expectedPath = join(rootDir, 'ctx1', 'plans', `${plan.id}.json`);
    // План читается именно оттуда (loadPlan этого менеджера)
    mgr.removeCachedPlan(plan.id);
    const loaded = await mgr.loadPlan('ctx1', plan.id);
    expect(loaded).not.toBeNull();
    expect(loaded.filePath).toBe(expectedPath);
  });
});