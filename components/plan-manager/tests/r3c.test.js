/**
 * Тесты WP-R3c — транзакционный батч правок Plan.applyEditBatch
 * (rerun #9 / решение D4 в todo/re-review-fixes-plan.md).
 *
 * Покрыто:
 * - успешный составной батч (title/description/status + statusUpdates +
 *   addStep + removeStep) → всё применено, ОДИН save корневого плана;
 * - zero-mutation при ошибке посередине: STEP_NOT_FOUND после частичных
 *   мутаций → откат памяти из снапшотов, диск не тронут, save'ов нет;
 * - откат при падении save-фазы (память консистентна с диском);
 * - embedded-контейнеры: мутация внутри подплана сохраняется; ошибка батча
 *   откатывает и embedded (диск + память), идентичность объектов сохранена;
 * - removeStep внутри батча сохраняет семантику R3a #11/D5 (refscan
 *   shared-subplan'ов) — файл стирается только когда ссылок не осталось;
 * - удаление шага внутри embedded-подплана через батч.
 *
 * Все записи изолированы в tmpdir через contextsRoot.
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
  rootDir = await mkdtemp(join(tmpdir(), 'plan-r3c-test-'));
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

/** Путь к файлу корневого плана. */
const planFile = (p) => join(rootDir, 'ctx1', 'plans', `${p.id}.json`);

/** Обернуть plan.save в счётчик вызовов (батч вызывает this.save()). */
function spySave(plan, counter) {
  const orig = plan.save.bind(plan);
  plan.save = async () => {
    counter.n++;
    return orig();
  };
  return counter;
}

describe('R3c: успешный составной батч — один save', () => {
  it('title+description+status+statusUpdates×2+addStep+removeStep → всё применено, root save ровно 1', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const s1 = await main.addStep('A');
    const s2 = await main.addStep('B');
    const s3 = await main.addStep('C');

    const saves = { n: 0 };
    spySave(main, saves);

    const res = await main.applyEditBatch({
      title: 'Новое имя',
      description: 'описание цели',
      status: 'approved',
      statusUpdates: [
        { stepId: s1.id, status: 'done' },
        { stepId: s2.id, status: 'in_progress' },
      ],
      addStep: { task: 'D', index: 1 },
      removeStep: [s3.id],
    });

    expect(res.addedStepId).toBeTruthy();
    // ОДИН save корневого плана на весь батч
    expect(saves.n).toBe(1);

    // Диск: одно финальное состояние
    const data = JSON.parse(await readFile(planFile(main), 'utf-8'));
    expect(data.title).toBe('Новое имя');
    expect(data.description).toBe('описание цели');
    expect(data.status).toBe('approved');
    // Порядок: [s1, added(index 1), s2] — s3 удалён
    expect(data.steps.map((x) => x.id)).toEqual([s1.id, res.addedStepId, s2.id]);
    expect(data.steps[0].status).toBe('done');
    expect(data.steps[2].status).toBe('in_progress');
    expect(data.steps[1].task).toBe('D');
  });

  it('батч без мутационных полей — всё равно один save (коммит текущего состояния)', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    await main.addStep('A');
    const saves = { n: 0 };
    spySave(main, saves);
    const res = await main.applyEditBatch({});
    expect(res).toEqual({ addedStepId: null });
    expect(saves.n).toBe(1);
  });
});

describe('R3c: zero-mutation при ошибке посередине', () => {
  it('STEP_NOT_FOUND на второй statusUpdate после успешной первой → откат памяти, диск цел, save-ов нет', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const s1 = await main.addStep('A');
    await main.addStep('B');

    const before = await readFile(planFile(main), 'utf-8');
    const saves = { n: 0 };
    spySave(main, saves);

    // Первый update валиден, второй — чужой stepId: мутация падает посередине
    await expect(
      main.applyEditBatch({
        title: 'Должно быть откачено',
        status: 'approved',
        statusUpdates: [
          { stepId: s1.id, status: 'done' },
          { stepId: randomUUID(), status: 'done' },
        ],
        removeStep: [s1.id],
      }),
    ).rejects.toThrow(/STEP_NOT_FOUND/);

    // Ни одного save — диск побайтово тот же
    expect(saves.n).toBe(0);
    expect(await readFile(planFile(main), 'utf-8')).toBe(before);

    // In-memory состояние откачено (идентичность объекта Plan сохранена —
    // последующее чтение того же кэшированного объекта даёт исход)
    expect(main.title).toBe('Main');
    expect(main.status).toBe('planning');
    const detailed = await main.detailed();
    expect(detailed.steps.map((s) => s.task)).toEqual(['A', 'B']);
    expect(detailed.steps[0].status).toBe('pending');

    // Перечитывание через менеджер — тот же объект, то же состояние
    const reloaded = await mgr.loadPlan('ctx1', main.id);
    expect(reloaded).toBe(main);
    expect((await reloaded.detailed()).steps[0].status).toBe('pending');
  });

  it('падение save-фазы (IO-ошибка) → память откачена и консистентна с диском', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const s1 = await main.addStep('A');
    const before = await readFile(planFile(main), 'utf-8');

    main.save = async () => {
      throw new Error('disk full');
    };

    await expect(
      main.applyEditBatch({
        title: 'Новое имя',
        statusUpdates: [{ stepId: s1.id, status: 'done' }],
      }),
    ).rejects.toThrow('disk full');

    // Откат сработал: ни память, ни диск не содержат мутаций
    expect(main.title).toBe('Main');
    expect((await main.detailed()).steps[0].status).toBe('pending');
    expect(await readFile(planFile(main), 'utf-8')).toBe(before);
  });
});

describe('R3c: embedded-контейнеры в батче', () => {
  /** Структура: main → container(planFile=sub.filePath); sub имеет шаги. */
  async function setupEmbedded() {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const inner1 = await sub.addStep('i1');
    const inner2 = await sub.addStep('i2');
    const container = await main.addStep('container');
    await main.setPlan(container.id, sub.filePath);
    return { main, sub, inner1, inner2, container };
  }

  it('успех: statusUpdate внутри embedded → сохранены ОБА файла; root save = 1', async () => {
    const { main, sub, inner1 } = await setupEmbedded();

    const mainSaves = { n: 0 };
    const subSaves = { n: 0 };
    spySave(main, mainSaves);
    // embedded грузится лениво через owner.plan() — это ТОТ ЖЕ кэшированный
    // объект, что вернула createPlan (ключ кэша ctx1::id по pathHint)
    spySave(sub, subSaves);

    await main.applyEditBatch({ statusUpdates: [{ stepId: inner1.id, status: 'done' }] });

    expect(mainSaves.n).toBe(1);
    expect(subSaves.n).toBe(1);
    const subData = JSON.parse(await readFile(sub.filePath, 'utf-8'));
    expect(subData.steps[0].status).toBe('done');
    expect(subData.steps[1].status).toBe('pending');
  });

  it('ошибка после мутации embedded → откат обоих файлов (диск+память)', async () => {
    const { main, sub, inner1 } = await setupEmbedded();
    const beforeMain = await readFile(planFile(main), 'utf-8');
    const beforeSub = await readFile(sub.filePath, 'utf-8');

    await expect(
      main.applyEditBatch({
        title: 'ZZZ',
        statusUpdates: [
          { stepId: inner1.id, status: 'done' }, // мутирует embedded...
          { stepId: randomUUID(), status: 'done' }, // ...и падает здесь
        ],
      }),
    ).rejects.toThrow(/STEP_NOT_FOUND/);

    // Диск побайтово цел
    expect(await readFile(planFile(main), 'utf-8')).toBe(beforeMain);
    expect(await readFile(sub.filePath, 'utf-8')).toBe(beforeSub);

    // Память откачена: и корень, и embedded (тот же кэшированный объект)
    expect(main.title).toBe('Main');
    const subFresh = await mgr.loadPlanByFile(sub.filePath);
    expect(subFresh).toBe(sub);
    expect((await subFresh.detailed()).steps[0].status).toBe('pending');
    const mainDetailed = await main.detailed();
    expect(mainDetailed.steps[0].task).toBe('container');
  });

  it('removeStep шага внутри embedded-подплана через батч (семантика сохранена)', async () => {
    const { main, sub, inner2 } = await setupEmbedded();

    await main.applyEditBatch({ title: 'T', removeStep: [inner2.id] });

    // Файл подплана обновлён:.inner2 удалён, inner1 цел
    const subData = JSON.parse(await readFile(sub.filePath, 'utf-8'));
    expect(subData.steps.map((s) => s.task)).toEqual(['i1']);
    // Корневой план тоже закоммичен (title применён)
    const mainData = JSON.parse(await readFile(planFile(main), 'utf-8'));
    expect(mainData.title).toBe('T');
    // Память консистентна
    const detailed = await sub.detailed();
    expect(detailed.steps.map((s) => s.id)).toHaveLength(1);
  });
});

describe('R3c: refscan shared-subplan внутри батча (R3a #11/D5)', () => {
  it('удаление одного из двух шагов на общий planFile — файл ВЫЖИВает; удаление второго — стирается', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared', createdBy: 't' });

    const s1 = await main.addStep('шаг 1');
    await main.setPlan(s1.id, shared.filePath);
    const s2 = await main.addStep('шаг 2');
    await main.setPlan(s2.id, shared.filePath);
    expect(fs.existsSync(shared.filePath)).toBe(true);

    // Батч удаляет только s1 → на файл всё ещё ссылается s2 → файл цел
    await main.applyEditBatch({ removeStep: [s1.id] });
    expect(fs.existsSync(shared.filePath)).toBe(true);
    expect(warns.some((w) => String(w[0]).includes('shared subplan'))).toBe(false); // debug, не warn

    // Батч удаляет s2 → ссылок нет → сирота стирается
    await main.applyEditBatch({ removeStep: [s2.id] });
    expect(fs.existsSync(shared.filePath)).toBe(false);
  });

  it('один батч с удалением обоих шагов на общий файл → файл стирается (scan после всех splice)', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared', createdBy: 't' });
    const s1 = await main.addStep('шаг 1');
    await main.setPlan(s1.id, shared.filePath);
    const s2 = await main.addStep('шаг 2');
    await main.setPlan(s2.id, shared.filePath);

    await main.applyEditBatch({ removeStep: [s1.id, s2.id] });
    expect(fs.existsSync(shared.filePath)).toBe(false);
  });
});