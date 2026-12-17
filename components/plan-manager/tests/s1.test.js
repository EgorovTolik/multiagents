/**
 * Тесты WP-S1 — «plan-manager: целостность батча» (Wave S1 плана итерации #3).
 *
 * Дефект 1 (#3/R1, MEDIUM) — rollback applyEditBatch на PlanStep-owner'ах:
 * _locateBatchTarget передаёт PlanStep как owner inline-ветки, touchContainer
 * кладёт его в embedSnapshots/dirtyEmbedded → save() PlanStep делегируется
 * вверх по parent-цепочке («один save на файл» ломался), а catch-rollback
 * звал несуществующий PlanStep._restoreInPlace → TypeError маскировал
 * STEP_NOT_FOUND (Case A); embedded-мутация могла остаться в памяти при
 * чистом диске (Case B). Фикс D-S1: owner нормализуется до nearest Plan
 * (_nearestPlanContainer) — снапшотятся/Save'ятся только Plan-контейнеры.
 *
 * Дефект 2 (#4) — snapshot-masking после partial commit: embedded-save прошёл,
 * root-save упал → кэш отдавал rolled-back memory как «fresh» поверх более
 * свежего диска. Фикс: force-stale-метка _forceStale на затронутых embedded.
 *
 * #14 — re-parenting в _locateBatchTarget: решение «оставить» (+комментарий
 * в коде): идемпотентен в норме и нужен для parentPlan-walk нормализации.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'fs/promises';
import fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { PlanManager } from '../src/planmanager.js';
import { setLogger, resetLogger } from '../src/logger.js';

let rootDir;
let mgr;

/** Счётчик warn из логгера компонента (глушим вывод). */
let warns;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-s1-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
  warns = [];
  setLogger({
    warn: (...args) => warns.push(args),
    debug: () => {}, // тишина в тестах
    error: (...args) => warns.push(args),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetLogger();
  await rm(rootDir, { recursive: true, force: true });
});

/** Путь к файлу плана контекста ctx1. */
const planFile = (p) => join(rootDir, 'ctx1', 'plans', `${p.id}.json`);

/** Обернуть plan.save в счётчик вызовов. */
function spySave(plan, counter) {
  const orig = plan.save.bind(plan);
  plan.save = async () => {
    counter.n++;
    return orig();
  };
  return counter;
}

describe('S1 (#3/R1 Case A): rollback на inline-owner под корнем — STEP_NOT_FOUND, не TypeError', () => {
  it('statusUpdate глубокого nested-inline шага + битый removeStep → STEP_NOT_FOUND; root восстановлен', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const s1 = await main.addStep('A');
    // Глубокий inline-вложенный шаг: A → A1 (owner списка — PlanStep s1)
    await main.addSubStep(s1.id, 'A1');
    const a1Id = (await main.findStepById(s1.id))._steps[0].id;

    const before = await readFile(planFile(main), 'utf-8');
    const saves = { n: 0 };
    spySave(main, saves);

    // До фикса catch-rollback звал embedSnapshots-элемент PlanStep'а →
    // «TypeError: plan._restoreInPlace is not a function» маскировал
    // STEP_NOT_FOUND (API отдавал 500 вместо 404).
    const err = await main
      .applyEditBatch({
        title: 'ZZZ должно быть откачено',
        statusUpdates: [{ stepId: a1Id, status: 'done' }],
        removeStep: [randomUUID()], // битый id → STEP_NOT_FOUND в фазе применения
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/^STEP_NOT_FOUND:/);
    expect(String(err.message)).not.toMatch(/TypeError|_restoreInPlace/);

    // Root восстановлен: ни память, ни диск не содержат мутаций
    expect(main.title).toBe('Main');
    expect(saves.n).toBe(0); // до save-фазы дело не дошло
    expect(await readFile(planFile(main), 'utf-8')).toBe(before);
    const detailed = await main.detailed();
    expect(detailed.steps[0].steps[0].status).toBe('pending');

    // Перечитывание через менеджер — тот же объект, то же состояние
    const reloaded = await mgr.loadPlan('ctx1', main.id);
    expect(reloaded).toBe(main);
    expect((await reloaded.detailed()).steps[0].steps[0].status).toBe('pending');
  });
});

describe('S1 (#3/R1 Case B): rollback глубокого шага во embedded-подплане', () => {
  /** Структура: main → container(planFile=sub); sub → i1 → inline deep. */
  async function setupEmbeddedDeep() {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const i1 = await sub.addStep('i1');
    await sub.addSubStep(i1.id, 'deep'); // owner списка deep — PlanStep i1 внутри embedded
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);
    const deepId = (await sub.findStepById(i1.id))._steps[0].id;
    return { main, sub, i1, container, deepId };
  }

  it('update глубокого шага embedded + битый remove → откат embedded-памяти; subsequent save не персистит мутацию', async () => {
    const { main, sub, deepId } = await setupEmbeddedDeep();
    const beforeSub = await readFile(sub.filePath, 'utf-8');
    const beforeMain = await readFile(planFile(main), 'utf-8');

    await expect(
      main.applyEditBatch({
        title: 'ZZZ',
        statusUpdates: [{ stepId: deepId, status: 'done' }], // owner — PlanStep i1 (inline в embedded)
        removeStep: [randomUUID()],
      }),
    ).rejects.toThrow(/STEP_NOT_FOUND/);

    // Диск побайтово цел (оба файла) — save-фаза не начиналась
    expect(await readFile(sub.filePath, 'utf-8')).toBe(beforeSub);
    expect(await readFile(planFile(main), 'utf-8')).toBe(beforeMain);

    // Память embedded откачена: путь через контейнер → plan() → detailed.
    // После отката step-объекты пересобраны — берём свежий контейнер из root-дерева.
    const container = main.steps[0];
    expect(container.task).toBe('container');
    const emb = await container.plan();
    expect(emb).toBe(sub); // тот же кэшированный объект
    expect((await emb.detailed()).steps[0].steps[0].status).toBe('pending');

    // Последующий save персистит исходное состояние — мутация НЕ ушла вглубь
    const subSaves = { n: 0 };
    spySave(sub, subSaves);
    await sub.applyEditBatch({ title: 'Sub v2' });
    expect(subSaves.n).toBe(1);
    const subData = JSON.parse(await readFile(sub.filePath, 'utf-8'));
    expect(subData.title).toBe('Sub v2');
    expect(subData.steps[0].steps[0].status).toBe('pending');
  });
});

describe('S1 (#4): snapshot-masking после partial commit — force-stale', () => {
  async function setupEmbedded() {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const inner1 = await sub.addStep('i1');
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);
    return { main, sub, inner1, container };
  }

  it('embedded save прошёл + root save throw → память откачена, embedded force-stale; getCachedPlan evict\'ит, loadPlan читает диск', async () => {
    const { main, sub, inner1 } = await setupEmbedded();

    // Spy на embedded: его save ПРОХОДИТ (partial commit — файл пишется)
    const subSaves = { n: 0 };
    spySave(sub, subSaves);
    // Root save падает
    main.save = async () => {
      throw new Error('root save boom');
    };

    await expect(
      main.applyEditBatch({ statusUpdates: [{ stepId: inner1.id, status: 'done' }] }),
    ).rejects.toThrow('root save boom');

    // Embedded save реально прошёл (диск partial-new — задокументированный multi-file долг)
    expect(subSaves.n).toBe(1);
    const subDisk = JSON.parse(await readFile(sub.filePath, 'utf-8'));
    expect(subDisk.steps[0].status).toBe('done');

    // Память embedded откачена из снапшота
    expect((await sub.detailed()).steps[0].status).toBe('pending');

    // Force-stale: кэш НЕ выдаёт rolled-back memory как «fresh» поверх диска
    expect(sub._forceStale).toBe(true);
    expect(mgr.getCachedPlan(sub.id, 'ctx1')).toBeNull();

    // loadPlan перечитывает диск → отдаёт частичное НОВОЕ состояние диска,
    // а не rolled-back memory (assert: кэш не маскирует divergence)
    const fresh = await mgr.loadPlan('ctx1', sub.id);
    expect(fresh).not.toBe(sub);
    const freshDetailed = await fresh.detailed();
    expect(freshDetailed.steps[0].status).toBe('done'); // что РЕАЛЬНО на диске

    // Успешный save снимает force-stale-метку — запись снова валидна для кэша
    await fresh.save();
    expect(fresh._forceStale).toBe(false);
    expect(mgr.getCachedPlan(sub.id, 'ctx1')).toBe(fresh);
  });

  it('rollback ДО save-фазы (ошибка применения) → force-stale зря не выставляется', async () => {
    const { main, sub } = await setupEmbedded();
    await expect(
      main.applyEditBatch({
        statusUpdates: [{ stepId: randomUUID(), status: 'done' }], // embedded вообще не мутирован
      }),
    ).rejects.toThrow(/STEP_NOT_FOUND/);
    expect(sub._forceStale).toBe(false);
    expect(mgr.getCachedPlan(sub.id, 'ctx1')).toBe(sub);
  });
});

describe('S1 (#3/R1): mixed-структура — ровно один save на Plan-файл, dirtyEmbedded без PlanStep', () => {
  it('root-inline + embedded-мутации в одном батче → main.save=1, sub.save=1; всё применено', async () => {
    // Структура: main → [s1(→inline A1), s2(planFile=sub: i1→inline i1a), s3(будет удалён)]
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const s1 = await main.addStep('A');
    await main.addSubStep(s1.id, 'A1');
    const a1Id = (await main.findStepById(s1.id))._steps[0].id;
    const s2 = await main.addStep('container');
    await main.setPlan(s2.id, sub.filePath);
    const i1 = await sub.addStep('i1');
    await sub.addSubStep(i1.id, 'i1a');
    const i1aId = (await sub.findStepById(i1.id))._steps[0].id;
    const s3 = await main.addStep('B');

    const mainSaves = { n: 0 };
    const subSaves = { n: 0 };
    spySave(main, mainSaves);
    // embedded грузится лениво через owner.plan() — это ТОТ ЖЕ кэшированный объект
    spySave(sub, subSaves);

    await main.applyEditBatch({
      title: 'Merged',
      statusUpdates: [
        { stepId: a1Id, status: 'done' },   // inline-глубина под корнем
        { stepId: i1aId, status: 'done' },  // inline-глубина внутри embedded
      ],
      addStep: { task: 'Z' },
      removeStep: [s3.id],
    });

    // «Один save на файл»: до фикса PlanStep-ownery давали redundant saves
    // (PlanStep.save → parentPlan.save вверх по цепочке) — здесь было бы >1.
    expect(mainSaves.n).toBe(1);
    expect(subSaves.n).toBe(1);

    // Корневой файл: title, A1 done, порядок [s1, s2, Z] (s3 удалён, Z добавлен)
    const mainData = JSON.parse(await readFile(planFile(main), 'utf-8'));
    expect(mainData.title).toBe('Merged');
    expect(mainData.steps.map((x) => x.task)).toEqual(['A', 'container', 'Z']);
    expect(mainData.steps[0].steps[0].status).toBe('done');

    // Embedded-файл: i1a done
    const subData = JSON.parse(await readFile(sub.filePath, 'utf-8'));
    expect(subData.steps[0].steps[0].status).toBe('done');

    // Память консистентна с диском
    const md = await main.detailed();
    expect(md.steps.map((s) => s.task)).toEqual(['A', 'container', 'Z']);
    const sd = await sub.detailed();
    expect(sd.steps[0].steps[0].status).toBe('done');
  });

  it('orphan-refscan видит shared-ссылку внутри embedded-дерева (owner-нормализация для scan)', async () => {
    // sub → i1 → inline-глубина [x(planFile=shared), y(planFile=shared)].
    // Батч из КОРНЯ удаляет x. Raw owner — PlanStep i1; до фикса orphan-скан
    // для не-Plan owner'а шёл по ПУСТОМУ ownerSteps + дерево корня → ссылка
    // y ВНУТРИ embedded терялась и файл shared стирались при живой ссылке.
    // После нормализации owner=sub → скан дерева sub находит y → файл живёт.
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const i1 = await sub.addStep('i1');
    const x = await i1.addStep('x');
    const y = await i1.addStep('y');
    await sub.setPlan(x.id, shared.filePath);
    await sub.setPlan(y.id, shared.filePath);
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);

    // Удаляем x (inline-глубина embedded) — y всё ещё ссылается на shared
    await main.applyEditBatch({ removeStep: [x.id] });
    expect(fs.existsSync(shared.filePath)).toBe(true);

    // Удаляем y — ссылок не осталось → сирота стирается
    await main.applyEditBatch({ removeStep: [y.id] });
    expect(fs.existsSync(shared.filePath)).toBe(false);
  });
});