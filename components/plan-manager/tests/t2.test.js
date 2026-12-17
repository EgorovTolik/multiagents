/**
 * Тесты волны T2 — «plan-manager: multi-embedded rollback + fail-safe дыры»
 * (волна T2 плана итерации #4; зона: src/plan.js).
 *
 * #16 (iter4) — multi-embedded rollback applyEditBatch:
 *   два независимых embedded-контейнера (sub1/sub2) мутируются одним батчем.
 *   Сценарий A: ошибка в apply-фазе ПОСЛЕ касания обоих → оба откачены в
 *   памяти, диск побайтово цел, force-stale НЕ выставлен никому (save-фаза
 *   не начиналась), subsequent save персистит исходное состояние.
 *   Сценарий B: partial commit — embedded-save одного контейнера прошёл,
 *   второй не закоммичился → force-stale только у committed; uncommitted
 *   откачен без метки. Плюс факт-документация: если упал именно root-save
 *   (после цикла embedded) — force-stale у ВСЕХ коммитнувшихся.
 *
 * #5 (iter4) — orphan fail-safe: _nearestPlanContainer(owner) === null →
 *   кандидат в orphanCleanup НЕ пушится (conservative «do not delete»).
 *   Тест: spy на _nearestPlanContainer, возвращающий null для owner'а
 *   удаления + detached shared-ссылка (модель сломанной parentPlan-цепочки):
 *   pre-fix «?? found.owner» пушил PlanStep-owner → ownerSteps=[] в refscan
 *   → сирота удалялась при живой ссылке.
 *
 * #6 (iter4) — committed-классификация не должна зависеть от «save()
 *   вернулся»: throw ПОСЛЕ атомарного rename (например сбой в lock-release
 *   finally) → контейнер всё равно коммитил диск → нужен force-stale.
 *   Флаг-эвиденс _lastSaveCommitted выставляется в _saveLocked сразу после
 *   успешного rename; цикл батча читает его при throw.
 *
 * B#2 (iter4) — guard/comment re-parenting `step.parentPlan = owner` в
 *   _locateBatchTarget: идемпотентен когда owner — фактический контейнер
 *   списка; тест-ассерт идемпотентности (rollback + повторный locate).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'fs/promises';
import fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { PlanManager } from '../src/planmanager.js';
import { PlanStep } from '../src/planstep.js';
import { setLogger, resetLogger } from '../src/logger.js';

let rootDir;
let mgr;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-t2-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
  setLogger({
    warn: () => {}, // тишина в тестах
    debug: () => {},
    error: () => {},
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetLogger();
  await rm(rootDir, { recursive: true, force: true });
});

/** Путь к файлу корневого плана контекста ctx1. */
const planFile = (p) => join(rootDir, 'ctx1', 'plans', `${p.id}.json`);

/** Обернуть plan.save в счётчик вызовов (как в s1.test.js). */
function spySave(plan, counter) {
  const orig = plan.save.bind(plan);
  plan.save = async () => {
    counter.n++;
    return orig();
  };
  return counter;
}

/**
 * Структура multi-embedded: main → [c1(planFile=sub1), c2(planFile=sub2)];
 * sub1.steps=[a1], sub2.steps=[b1]. Возвращает все объекты + id шагов.
 */
async function setupTwoEmbedded() {
  const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
  const sub1 = await mgr.createPlan('ctx1', { title: 'Sub1', createdBy: 't' });
  const sub2 = await mgr.createPlan('ctx1', { title: 'Sub2', createdBy: 't' });
  const a1 = await sub1.addStep('a1');
  const b1 = await sub2.addStep('b1');
  const c1 = await main.addStep('container1');
  await main.setPlan(c1.id, sub1.filePath);
  const c2 = await main.addStep('container2');
  await main.setPlan(c2.id, sub2.filePath);
  return { main, sub1, sub2, a1, b1, c1, c2 };
}

// ---------------------------------------------------------------------------
// #16 (iter4): multi-embedded rollback
// ---------------------------------------------------------------------------

describe('T2 #16 A: ошибка apply-фазы после касания ДВУХ embedded — zero-mutation для обоих', () => {
  it('statusUpdates в sub1+sub2 + битый removeStep → STEP_NOT_FOUND; оба embedded откачены, диск цел, force-stale никому', async () => {
    const { main, sub1, sub2, a1, b1 } = await setupTwoEmbedded();
    const beforeMain = await readFile(planFile(main), 'utf-8');
    const beforeSub1 = await readFile(sub1.filePath, 'utf-8');
    const beforeSub2 = await readFile(sub2.filePath, 'utf-8');

    const mainSaves = { n: 0 };
    const sub1Saves = { n: 0 };
    const sub2Saves = { n: 0 };
    spySave(main, mainSaves);
    // Контейнеры грузятся лениво через owner.plan() — это те же кэшированные объекты
    spySave(sub1, sub1Saves);
    spySave(sub2, sub2Saves);

    // Порядок мутаций: a1 (owner=sub1) → b1 (owner=sub2) → битый id → throw.
    // К моменту STEP_NOT_FOUND оба контейнера уже в embedSnapshots/dirtyEmbedded.
    const err = await main
      .applyEditBatch({
        title: 'ZZZ должно быть откачено',
        statusUpdates: [
          { stepId: a1.id, status: 'done' },
          { stepId: b1.id, status: 'done' },
        ],
        removeStep: [randomUUID()], // → STEP_NOT_FOUND в фазе применения
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/^STEP_NOT_FOUND:/);

    // Диск побайтово цел (все три файла) — save-фаза не начиналась
    expect(await readFile(planFile(main), 'utf-8')).toBe(beforeMain);
    expect(await readFile(sub1.filePath, 'utf-8')).toBe(beforeSub1);
    expect(await readFile(sub2.filePath, 'utf-8')).toBe(beforeSub2);
    expect(mainSaves.n + sub1Saves.n + sub2Saves.n).toBe(0);

    // Память обоих embedded откачена (путь через контейнер → plan())
    expect(main.title).toBe('Main');
    const emb1 = await main.steps[0].plan();
    const emb2 = await main.steps[1].plan();
    expect(emb1).toBe(sub1);
    expect(emb2).toBe(sub2);
    expect((await emb1.detailed()).steps[0].status).toBe('pending');
    expect((await emb2.detailed()).steps[0].status).toBe('pending');

    // Force-stale НЕ выставлен никому: save-фаза не начиналась → диск не
    // тронут → откаченная память ≡ диск → метка была бы лишней (evict без
    // нужды + identity-churn кэша).
    expect(main._forceStale).toBe(false);
    expect(sub1._forceStale).toBe(false);
    expect(sub2._forceStale).toBe(false);
    expect(mgr.getCachedPlan(sub1.id, 'ctx1')).toBe(sub1);
    expect(mgr.getCachedPlan(sub2.id, 'ctx1')).toBe(sub2);

    // Subsequent save персистит ИСХОДНОЕ состояние обоих — мутации не ушли вглубь
    await sub1.applyEditBatch({ title: 'Sub1 v2' });
    await sub2.applyEditBatch({ title: 'Sub2 v2' });
    const d1 = JSON.parse(await readFile(sub1.filePath, 'utf-8'));
    const d2 = JSON.parse(await readFile(sub2.filePath, 'utf-8'));
    expect(d1.title).toBe('Sub1 v2');
    expect(d1.steps[0].status).toBe('pending');
    expect(d2.title).toBe('Sub2 v2');
    expect(d2.steps[0].status).toBe('pending');
  });
});

describe('T2 #16 B: partial commit между ДВУМЯ embedded — force-stale только у committed', () => {
  it('B1: sub1.save прошёл + sub2.save throw (до rename) → force-stale у sub1; sub2 откачен БЕЗ метки, его диск цел', async () => {
    const { main, sub1, sub2, a1, b1 } = await setupTwoEmbedded();
    const beforeSub2 = await readFile(sub2.filePath, 'utf-8');

    const mainSaves = { n: 0 };
    spySave(main, mainSaves);
    const sub1Saves = { n: 0 };
    spySave(sub1, sub1Saves);
    // sub2.save бросает ДО какой-либо IO (temp/rename не доехал) — симуляция
    // падения file-lock/serialизации внутри save.
    sub2.save = async () => {
      throw new Error('sub2 save boom');
    };

    await expect(
      main.applyEditBatch({
        statusUpdates: [
          { stepId: a1.id, status: 'done' },
          { stepId: b1.id, status: 'done' },
        ],
      }),
    ).rejects.toThrow('sub2 save boom');

    // ФАКТ семантики существующего кода: цикл dirtyEmbedded идёт в порядке
    // касания [sub1, sub2]; sub1 уже записан (partial-new disk), sub2.save
    // упал → в committedEmbedded только sub1; root-save даже НЕ вызывался
    // (ошибка случилась в самом embedded-цикле). «Root-save упал» из задачи
    // — частный случай того же правила: метка ставится не по позиции в
    // потоке ошибок, а по факту COMMIT'а конкретного файла (см. B2 ниже).
    expect(sub1Saves.n).toBe(1);
    expect(mainSaves.n).toBe(0);

    // sub1: диск partial-new, память откачена, force-stale → getCachedPlan evict'ит
    const d1 = JSON.parse(await readFile(sub1.filePath, 'utf-8'));
    expect(d1.steps[0].status).toBe('done'); // что РЕАЛЬНО на диске
    expect((await sub1.detailed()).steps[0].status).toBe('pending'); // память откачена
    expect(sub1._forceStale).toBe(true);
    expect(mgr.getCachedPlan(sub1.id, 'ctx1')).toBeNull();

    // sub2: НЕ коммитился → _forceStale не нужен (rolled-back память ≡ диск),
    // но память обязана быть откачена (cover): кэш остаётся валидным.
    expect(await readFile(sub2.filePath, 'utf-8')).toBe(beforeSub2);
    expect((await sub2.detailed()).steps[0].status).toBe('pending');
    expect(sub2._forceStale).toBe(false);
    expect(mgr.getCachedPlan(sub2.id, 'ctx1')).toBe(sub2);

    // Успешный save sub1 снимает метку; после evict'а запись возвращается в
    // кэш через loadPlan (save сам кэш не пополняет — сема́нтика _forget в
    // getCachedPlan), и getCachedPlan снова отдаёт объект.
    await sub1.save();
    expect(sub1._forceStale).toBe(false);
    const reloaded = await mgr.loadPlan('ctx1', sub1.id);
    // (после _forget'а loadPlan перечитает диск — объект может быть новым,
    // как в s1-тесте #4; важно, что getCachedPlan снова отдаёт запись)
    expect(mgr.getCachedPlan(sub1.id, 'ctx1')).toBe(reloaded);
  });

  it('B2 (факт-документация): оба embedded-save прошли + root-save throw → force-stale у ОБОИХ', async () => {
    const { main, sub1, sub2, a1, b1 } = await setupTwoEmbedded();

    // Оба embedded-save проходят; падает именно root-save (после цикла) —
    // тогда committedEmbedded = {sub1, sub2}: диски обоих partial-new при
    // откаченной памяти → метка нужна КАЖДОМУ коммитнувшемуся контейнеру.
    spySave(sub1, { n: 0 });
    spySave(sub2, { n: 0 });
    main.save = async () => {
      throw new Error('root save boom');
    };

    await expect(
      main.applyEditBatch({
        statusUpdates: [
          { stepId: a1.id, status: 'done' },
          { stepId: b1.id, status: 'done' },
        ],
      }),
    ).rejects.toThrow('root save boom');

    for (const s of [sub1, sub2]) {
      const d = JSON.parse(await readFile(s.filePath, 'utf-8'));
      expect(d.steps[0].status).toBe('done');
      expect((await s.detailed()).steps[0].status).toBe('pending'); // память откачена
      expect(s._forceStale).toBe(true);
      expect(mgr.getCachedPlan(s.id, 'ctx1')).toBeNull();
    }
    // Память root тоже откачена
    expect(main.title).toBe('Main');
    expect(main.steps.map((s) => s.task)).toEqual(['container1', 'container2']);
    // iter4 #6: stubbed root-save ничего не коммитил → root БЕЗ метки
    expect(main._lastSaveCommitted).toBe(false);
    expect(main._forceStale).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #5 (iter4): orphan fail-safe — owner не нормализуется → НЕ удалять файл
// ---------------------------------------------------------------------------

describe('T2 #5: _nearestPlanContainer === null для owner удаления → conservative skip (do not delete)', () => {
  it('spy-null для owner-а удаления: shared-ссылка (detached, модель сломанной parentPlan-цепочки) спасает файл', async () => {
    // Структура: main → i1(inline) → x(planFile=shared). Удаляем x из корня.
    // Соседняя живая ссылка y — PlanStep с planFile=shared, но ВНЕ дерева
    // (parentPlan=null, ни один скан root/owner его не видит). Это модель
    // failure-mode B#5: у удалённого шага raw owner — PlanStep i1, и если
    // нормализация owner-а даёт null (сломанная parentPlan-цепочка / depth-
    // guard), refscan по ownerSteps=[] пропускает embedded-ссылки → pre-fix
    // «?? found.owner» пушил PlanStep-owner и сирота удалялась при живой
    // ссылке. Post-fix: кандидат НЕ пушится → файл conservatively оставляем.
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared', createdBy: 't' });
    const i1 = await main.addStep('i1');
    const x = await i1.addStep('x');
    await main.setPlan(x.id, shared.filePath);

    // Detached живая ссылка y на тот же файл — вне корневых деревьев.
    const y = new PlanStep({ id: randomUUID(), task: 'y-ref', status: 'pending' });
    y.planFile = shared.filePath;
    y.parentPlan = null; // сломанная/отсутствующая цепочка — ровно тот случай,
    // при котором _nearestPlanContainer не поднимается до Plan.

    expect(fs.existsSync(shared.filePath)).toBe(true);

    // Spy: для owner'а удаления (i1 — inline PlanStep) нормализация даёт null;
    // остальные вызовы (touchContainer и пр.) идут как обычно.
    const origNpc = main._nearestPlanContainer.bind(main);
    vi.spyOn(main, '_nearestPlanContainer').mockImplementation((node) =>
      node === i1 ? null : origNpc(node),
    );

    await main.applyEditBatch({ removeStep: [x.id] });

    // x удалён из памяти root-плана…
    expect(main.steps[0]._steps.map((s) => s.id)).toEqual([]);
    // …но файл shared НЕ удалён: orphan-candidate пропущен (conservative skip),
    // т.к. живой detached-ссылкой y правит сломанная owner-цепочка.
    expect(fs.existsSync(shared.filePath)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #6 (iter4): committed-классификация — throw ПОСЛЕ rename всё ещё commit
// ---------------------------------------------------------------------------

describe('T2 #6: throw после атомарного rename → контейнер классифицируется как committed (force-stale)', () => {
  it('save бросает ПОСЛЕ rename (эмуляция сбоя lock-release/finally) → _lastSaveCommitted=true → force-stale', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const inner1 = await sub.addStep('i1');
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);

    // Эмуляция post-rename throw НА УРОВНЕ _saveLocked: сам _saveLocked
    // (rename + lock-release внутри) отрабатывает полностью, затем бросок —
    // как если бы упал шаг ПОСЛЕ успешного rename внутри _saveLocked.
    // Ограничение: точечная инъекция «между rename и finally» в реальный
    // _saveLocked без мока fs недоступна — флаг-эвиденс + wrapper покрывают
    // классификацию честно (реальный rename происходит, флаг ставится кодом fix).
    const origSL = sub._saveLocked.bind(sub);
    vi.spyOn(sub, '_saveLocked').mockImplementation(async () => {
      await origSL();
      throw new Error('post-rename boom');
    });

    await expect(
      main.applyEditBatch({ statusUpdates: [{ stepId: inner1.id, status: 'done' }] }),
    ).rejects.toThrow('post-rename boom');

    // Диск РЕАЛЬНО записан (rename состоялся)…
    const d = JSON.parse(await readFile(sub.filePath, 'utf-8'));
    expect(d.steps[0].status).toBe('done');
    // …память откачена…
    expect((await sub.detailed()).steps[0].status).toBe('pending');
    // …но save() бросил → pre-fix committedEmbedded остался бы пустым и
    // rolled-back память выглядела «fresh» (или evict'илась бы непоследовательно).
    // Post-fix: evidence-флаг _lastSaveCommitted (выставлен в _saveLocked
    // сразу после успешного rename) → force-stale.
    expect(sub._lastSaveCommitted).toBe(true);
    expect(sub._forceStale).toBe(true);
    expect(mgr.getCachedPlan(sub.id, 'ctx1')).toBeNull();
  });

  it('UNIT: save бросает ДО rename → флаг false → force-stale НЕ выставляется (диск цел)', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const inner1 = await sub.addStep('i1');
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);
    const beforeSub = await readFile(sub.filePath, 'utf-8');

    // Падение до rename (например захват file-lock): диска нет → метка не нужна.
    sub._saveLocked = async () => {
      throw new Error('pre-rename boom');
    };

    await expect(
      main.applyEditBatch({ statusUpdates: [{ stepId: inner1.id, status: 'done' }] }),
    ).rejects.toThrow('pre-rename boom');

    expect(await readFile(sub.filePath, 'utf-8')).toBe(beforeSub);
    expect(sub._lastSaveCommitted).toBe(false);
    expect(sub._forceStale).toBe(false);
    expect(mgr.getCachedPlan(sub.id, 'ctx1')).toBe(sub);
  });

  it('UNIT: успешный save выставляет _lastSaveCommitted=true; новая попытка save сбрасывает флаг', async () => {
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    await sub.addStep('i1');
    await sub.save();
    expect(sub._lastSaveCommitted).toBe(true);
    // Следующая попытка (до/без rename) начинает с чистого флага — save()
    // сбрасывает его на входе, чтобы stale-значение прошлой попытки не
    // коммитилось ложно.
    sub._saveLocked = async () => {
      throw new Error('boom');
    };
    await sub.save().catch(() => {});
    expect(sub._lastSaveCommitted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B#2 (iter4): идемпотентность re-parenting `step.parentPlan = owner`
// ---------------------------------------------------------------------------

describe('T2 B#2: re-parenting в _locateBatchTarget идемпотентен при rollback + повторном locate', () => {
  it('после failed-батча (rollback) повторный locate снова ставит parentPlan = фактический контейнер списка', async () => {
    // Структура: main → s1 → inline A1; embedded sub → i1 → inline deep.
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const s1 = await main.addStep('A');
    await main.addSubStep(s1.id, 'A1');
    const a1Id = (await main.findStepById(s1.id))._steps[0].id;
    const i1 = await sub.addStep('i1');
    await sub.addSubStep(i1.id, 'deep');
    const deepId = (await sub.findStepById(i1.id))._steps[0].id;
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);

    // Батч падает в apply-фазе после касания обеих веток → rollback.
    await expect(
      main.applyEditBatch({
        statusUpdates: [
          { stepId: a1Id, status: 'done' },
          { stepId: deepId, status: 'done' },
        ],
        removeStep: [randomUUID()],
      }),
    ).rejects.toThrow(/STEP_NOT_FOUND/);

    // Повторный locate: parentPlan deep-шага совпадает с фактическим
    // контейнером его списка (inline PlanStep i1 внутри embedded sub) —
    // re-parenting идемпотентен: owner обхода = контейнер списка.
    const foundDeep = await main._locateBatchTarget(deepId, main);
    expect(foundDeep).not.toBeNull();
    const deepStep = foundDeep.step;
    expect(deepStep.parentPlan).toBe((await main.findStepById(i1.id)));
    const foundA1 = await main._locateBatchTarget(a1Id, main);
    expect(foundA1.step.parentPlan).toBe(foundA1.owner);

    // Идемпотентность в лоб: повторный locate ТОГО ЖЕ шага тем же owner'ом —
    // parentPlan не «плавает» (edge non-idempotent только для shared-step
    // object'а в ДВУХ списках — задокументировано у строки в plan.js, #14).
    const firstParent = deepStep.parentPlan;
    await main._locateBatchTarget(deepId, main);
    expect(deepStep.parentPlan).toBe(firstParent);
  });
});