/**
 * Тесты WP-R3a («Subplan lifecycle & depth hardening»).
 *
 * Покрытые находки (docs/code-review-rerun-2026-12-17.md, секция WP-R3a
 * в todo/re-review-fixes-plan.md + решение D5):
 * - #11 (D5): shared subplan — удаление шага с planFile стирает файл только
 *   при отсутствии ОСТАЛЬНЫХ ссылок в дереве (resolved-path сравнение);
 *   удалённый сирота — по-прежнему удаляется;
 * - #12: findStepById при цикле planFile A→B→A бросает nestingDepthError
 *   (маркер isNestingDepthError), а не возвращает null (консистентно с
 *   countSteps/detailed);
 * - #13: embedded-подпланы грузятся через менеджер-владельца (прокинутый от
 *   корня рекурсии), а не глобальный singleton — изолированные менеджеры
 *   (custom contextsRoot) не дублируют cache entries;
 * - #31: getCachedPlan со staleness-check — устаревшая запись выбрасывается,
 *   отдаётся null (re-read делает вызывающий через loadPlan);
 * - #30: corrupt-restore при занятом live-локе — данные из .prev отдаются
 *   без исключения; восстановление откладывается (файл + .prev целы) и
 *   completes после освобождения лока;
 * - #29: releaseFileLock TOCTOU — осознанно принятый risk, задокументирован
 *   в коде (тест на гонку lock-stealing не обязателен).
 *
 * Все записи изолированы в tmpdir через contextsRoot.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, copyFile, open } from 'fs/promises';
import fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PlanManager } from '../src/planmanager.js';
import { setLogger, resetLogger } from '../src/logger.js';

let rootDir;
let mgr;
/** Счётчик warn из логгера компонента. */
let warns;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'plan-r3a-test-'));
  mgr = new PlanManager({ contextsRoot: rootDir });
  warns = [];
  setLogger({
    warn: (...args) => warns.push(args),
    debug: () => {}, // тишина в тестах
    error: (...args) => warns.push(args)
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS;
  resetLogger();
  await rm(rootDir, { recursive: true, force: true });
});

describe('R3a/#11 (D5): shared subplan deletion', () => {
  it('два шага на один planFile: удалить один → второй цел и файл на месте; удалить оба → файл удалён', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared subplan', createdBy: 't' });

    // Два независимых шага ссылаются на ОДИН файл подплана через setPlan
    const s1 = await main.addStep('шаг 1');
    await main.setPlan(s1.id, shared.filePath);
    const s2 = await main.addStep('шаг 2');
    await main.setPlan(s2.id, shared.filePath);

    expect(fs.existsSync(shared.filePath)).toBe(true);

    // Удаляем первый — файл обязан ВЫЖИТЬ (на него ссылается s2)
    expect(await main.removeStep(s1.id)).toBe(true);
    expect(fs.existsSync(shared.filePath)).toBe(true);
    expect(fs.existsSync(`${shared.filePath}.prev`)).toBe(false);

    // Второй шаг не пострадал: его embedded-план грузится и цел
    const reloadedMain = await mgr.loadPlanByFile(main.filePath);
    const rS2 = await reloadedMain.findStepById(s2.id);
    expect(rS2).not.toBeNull();
    const embedded = await rS2.plan();
    expect(embedded).not.toBeNull();
    expect(embedded.title).toBe('Shared subplan');

    // Удаляем второй — теперь ссылок нет → файл-сирота удаляется
    expect(await main.removeStep(s2.id)).toBe(true);
    expect(fs.existsSync(shared.filePath)).toBe(false);
  });

  it('одиночная ссылка (сирота) — файл по-прежнему удаляется', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    const s = await main.addStep('шаг');
    await main.setPlan(s.id, sub.filePath);

    expect(await main.removeStep(s.id)).toBe(true);
    expect(fs.existsSync(sub.filePath)).toBe(false);
  });

  it('ссылка из inline-подшага тоже блокирует удаление; после удаления подшага — файл чистится', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared', createdBy: 't' });

    // Прямая ссылка на уровне корня + ссылка из inline-ПОДШАГА другого шага
    const s1 = await main.addStep('шаг 1');
    await main.setPlan(s1.id, shared.filePath);
    const s2 = await main.addStep('шаг 2');
    const child = await main.addSubStep(s2.id, 'вложенный шаг со своей ссылкой');
    await main.setPlan(child.id, shared.filePath);

    // Удаляем s1 — child всё ещё ссылается → файл цел
    expect(await main.removeStep(s1.id)).toBe(true);
    expect(fs.existsSync(shared.filePath)).toBe(true);

    // Удаляем inline-подшаг — ссылок не осталось → файл удаляется
    expect(await main.removeStep(child.id)).toBe(true);
    expect(fs.existsSync(shared.filePath)).toBe(false);
  });

  it('удаление шага внутри embedded-подплана со shared-ссылкой соседа тоже бережёт файл', async () => {
    // Структура: main → container(planFile=shared) и main → solo(planFile=shared),
    // удаление происходит из глубины (через рекурсию PlanStep.removeStep).
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const shared = await mgr.createPlan('ctx1', { title: 'Shared', createdBy: 't' });

    const inner = await shared.addStep('целевой шаг внутри подплана');
    const container = await main.addStep('контейнер');
    await main.setPlan(container.id, shared.filePath);
    const solo = await main.addStep('сосед');
    await main.setPlan(solo.id, shared.filePath);

    // Удаление целевого шага из embedded-подплана НЕ должно удалять файл
    // shared — на него ссылается соседний шаг solo.
    expect(await main.removeStep(inner.id)).toBe(true);
    expect(fs.existsSync(shared.filePath)).toBe(true);
  });
});

describe('R3a/#12: depth guard пробрасывается из findStepById', () => {
  /** Файл плана с одним шагом, ссылающимся на другой файл плана. */
  const cyclicPlanJson = (id, title, planFile) => JSON.stringify({
    id, title, createdBy: 't', status: 'planning',
    steps: [{ id: `${id}-s1`, task: 'x', status: 'pending', planFile }]
  });

  it('цикл A→B→A: findStepById бросает nestingDepthError (маркер), а не null', async () => {
    const cycDir = join(rootDir, 'cycle');
    fs.mkdirSync(cycDir, { recursive: true });
    const aPath = join(cycDir, 'a.json');
    const bPath = join(cycDir, 'b.json');
    await writeFile(aPath, cyclicPlanJson('plan-a', 'A', bPath), 'utf-8');
    await writeFile(bPath, cyclicPlanJson('plan-b', 'B', aPath), 'utf-8');

    const pa = await mgr.loadPlanByFile(aPath);
    expect(pa).not.toBeNull();

    // Ложный поиск по циклу: раньше — тихий null («не найден»), теперь —
    // surfacing ошибки с маркером (отличимость от STEP_NOT_FOUND).
    const err = await pa.findStepById('missing-id').catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(/вложенност|цикл/.test(err.message)).toBe(true);
    expect(err.isNestingDepthError).toBe(true);

    // Реально существующий шаг цикла находится до срабатывания guard'а
    // (прямая проверка на уровне A/B) — регрессия «throw везде».
    const found = await pa.findStepById('plan-b-s1');
    expect(found).not.toBeNull();
  });

  it('обычный промах поиска во встроенном подплане — по-прежнему null (не throw)', async () => {
    const main = await mgr.createPlan('ctx1', { title: 'Main', createdBy: 't' });
    const sub = await mgr.createPlan('ctx1', { title: 'Sub', createdBy: 't' });
    await sub.addStep('inner');
    await main.addPlan(sub);

    // Глубокий, но НЕ циклический обход: miss → null, ошибки нет
    expect(await main.findStepById('no-such-step')).toBeNull();
  });
});

describe('R3a/#13: isolated manager для embedded subplans', () => {
  it('embedded-подплан грузится через менеджер-владельца; singleton не используется', async () => {
    // Изолированный менеджер с custom contextsRoot
    const iso = new PlanManager({ contextsRoot: rootDir });
    const main = await iso.createPlan('ctxIso', { title: 'Main', createdBy: 't' });
    const sub = await iso.createPlan('ctxIso', { title: 'Sub', createdBy: 't' });
    const step = await main.addPlan(sub);

    // Сбрасываем кэш _plan, чтобы plan() реально грузил подплан с диска
    step._plan = null;

    // Singleton «отравлен»: если plan() обратится к нему — тест упадёт
    const spy = vi.spyOn(PlanManager, 'getInstance').mockImplementation(() => {
      throw new Error('singleton PlanManager.getInstance() не должен вызываться при наличии владельца');
    });

    const loaded = await step.plan();
    expect(spy).not.toHaveBeenCalled();
    expect(loaded).not.toBeNull();
    expect(loaded.title).toBe('Sub');
    // Тот же объект, что и в кэше менеджера-владельца (нет дублей cache entries)
    expect(await iso.loadPlanByFile(step.planFile)).toBe(loaded);
  });

  it('десериализованные шаги несут ссылку на менеджер-владельца (рекурсивно)', async () => {
    const iso = new PlanManager({ contextsRoot: rootDir });
    const main = await iso.createPlan('ctxIso', { title: 'Main', createdBy: 't' });
    const sub = await iso.createPlan('ctxIso', { title: 'Sub', createdBy: 't' });
    await sub.addStep('inner');
    const container = await main.addPlan(sub);

    // Перечитываем «чистым» менеджером-владельцем — шаги из fromJSON должны
    // наследовать владельца (иначе deep-embedded уехал бы в singleton)
    const fresh = new PlanManager({ contextsRoot: rootDir });
    const rMain = await fresh.loadPlanByFile(main.filePath);
    const rContainer = await rMain.findStepById(container.id);
    expect(rContainer._ownerManager).toBe(fresh);

    // И загрузка его embedded-подплана идёт через fresh, без singleton
    const spy = vi.spyOn(PlanManager, 'getInstance').mockImplementation(() => {
      throw new Error('singleton не должен использоваться');
    });
    rContainer._plan = null;
    const embedded = await rContainer.plan();
    expect(spy).not.toHaveBeenCalled();
    expect(embedded.title).toBe('Sub');
  });

  it('шаг без владельца — fallback на singleton (обратная совместимость)', async () => {
    // Автономный шаг, собранный вручную: plan() грузит через getInstance()
    const { PlanStep } = await import('../src/planstep.js');
    const orphanDir = join(rootDir, 'orphan');
    fs.mkdirSync(orphanDir, { recursive: true });
    const subPath = join(orphanDir, 'sub.json');
    await writeFile(subPath, JSON.stringify({
      id: 'orphan-sub', title: 'Orphan sub', createdBy: 't', status: 'planning', steps: []
    }), 'utf-8');

    const step = new PlanStep({ id: 'orphan-step', task: 'x', status: 'pending', planFile: subPath });
    expect(step._ownerManager).toBeNull();
    const loaded = await step.plan();
    expect(loaded).not.toBeNull();
    expect(loaded.title).toBe('Orphan sub');
  });
});

describe('R3a/#31: getCachedPlan staleness-check', () => {
  it('свежий кэш — тот же объект (identity сохраняется)', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    await plan.addStep('шаг');
    expect(mgr.getCachedPlan(plan.id, 'ctx1')).toBe(plan);
  });

  it('внешнее изменение файла → getCachedPlan отдаёт null и выбрасывает запись; loadPlan перечитывает', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'orig', createdBy: 't' });

    // «Другой процесс» правит файл напрямую
    const raw = JSON.parse(await readFile(plan.filePath, 'utf-8'));
    raw.title = 'Внешняя правка';
    await writeFile(plan.filePath, JSON.stringify(raw, null, 2), 'utf-8');

    // Синхронный getter устаревание детектит → null (раньше — possibly-stale объект)
    expect(mgr.getCachedPlan(plan.id, 'ctx1')).toBeNull();
    // Запись выброшена из кэша
    expect(warns.some(a => String(a[0] || '').includes('устарел'))).toBe(true);

    // Фактический re-read — работа loadPlan: свежие данные с диска
    const fresh = await mgr.loadPlan('ctx1', plan.id);
    expect(fresh).not.toBeNull();
    expect(fresh.title).toBe('Внешняя правка');
    expect(mgr.getCachedPlan(plan.id, 'ctx1')).toBe(fresh);
  });

  it('исчезнувший файл → null (кэш призрачный)', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'P', createdBy: 't' });
    fs.rmSync(plan.filePath, { force: true });
    expect(mgr.getCachedPlan(plan.id, 'ctx1')).toBeNull();
    expect(mgr.getCachedPlan(plan.id)).toBeNull(); // legacy-ветка тоже
  });

  it('legacy-вызов без ctxId пропускает устаревшие записи и находит свежую', async () => {
    // Один planId в двух контекстах: A изменён externally, B цел
    const pA = await mgr.createPlan('ctxA', { title: 'A', createdBy: 't' });
    const dirB = join(rootDir, 'ctxB', 'plans');
    fs.mkdirSync(dirB, { recursive: true });
    const raw = JSON.parse(await readFile(pA.filePath, 'utf-8'));
    await writeFile(join(dirB, `${pA.id}.json`), JSON.stringify(raw), 'utf-8');
    const fromB = await mgr.loadPlan('ctxB', pA.id);

    const rawA = JSON.parse(await readFile(pA.filePath, 'utf-8'));
    rawA.title = 'A-stale';
    await writeFile(pA.filePath, JSON.stringify(rawA, null, 2), 'utf-8');

    // Legacy-поиск: устаревшая запись ctxA выбрасывается, находится свежая ctxB
    expect(mgr.getCachedPlan(pA.id)).toBe(fromB);
    expect(mgr.getCachedPlan(pA.id, 'ctxA')).toBeNull();
  });
});

describe('R3a/#30: corrupt-restore при занятом live-локе', () => {
  it('held lock → данные из .prev отдаются без исключения; restore откладывается и completes после освобождения', async () => {
    const plan = await mgr.createPlan('ctx1', { title: 'Восстановимый', createdBy: 't' });
    await plan.addStep('шаг v1');

    // Бэкап актуальной версии + повреждение основного файла
    await copyFile(plan.filePath, `${plan.filePath}.prev`);
    await writeFile(plan.filePath, '{{{ этот файл повреждён', 'utf-8');

    // «Живой writer» держит .lock (свежий mtime → stale-отбор не сработает)
    const lockPath = `${plan.filePath}.lock`;
    const fh = await open(lockPath, 'wx');
    await fh.writeFile('999999:live-writer\n');
    await fh.close();

    // Короткий restore-тайм-аут, чтобы тест не ждал секунды
    process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS = '150';

    // Загрузка ПОВРЕЖДЁННОГО плана при занятом лока: раньше — исключение
    // по тайм-ауту лока вместо данных; теперь — serving из .prev
    mgr.removeCachedPlan(plan.id);
    const loaded = await mgr.loadPlanByFile(plan.filePath);
    expect(loaded).not.toBeNull();
    expect(loaded.title).toBe('Восстановимый');
    expect(loaded.steps.length).toBe(1);

    // Основной файл ещё бит (восстановление отложено), .prev сохранён
    expect(await readFile(plan.filePath, 'utf-8')).toContain('повреждён');
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(true);

    // Writer освободил лок → следующая загрузка выполняет восстановление
    fs.rmSync(lockPath, { force: true });
    mgr.removeCachedPlan(plan.id);
    const loaded2 = await mgr.loadPlanByFile(plan.filePath);
    expect(loaded2).not.toBeNull();
    expect(loaded2.title).toBe('Восстановимый');

    // Файл восстановлен валидным JSON, .prev убран (rotation)
    const repaired = JSON.parse(await readFile(plan.filePath, 'utf-8'));
    expect(repaired.title).toBe('Восстановимый');
    expect(repaired.steps).toHaveLength(1);
    expect(fs.existsSync(`${plan.filePath}.prev`)).toBe(false);
  });

  it('бэкап читается ОДИН раз (parse и восстановление используют один буфер)', async () => {
    // Косвенная проверка: после успешного restore контент файла совпадает с
    // бэкапом (байт в байт) — двойное чтение теоретически могло разойтись при
    // конкурентной записи; здесь фиксируем single-read контракт поведения.
    const plan = await mgr.createPlan('ctx1', { title: 'SingleRead', createdBy: 't' });
    await plan.addStep('s');
    await copyFile(plan.filePath, `${plan.filePath}.prev`);
    const prevContent = await readFile(`${plan.filePath}.prev`, 'utf-8');
    await writeFile(plan.filePath, '{{{ битый', 'utf-8');

    mgr.removeCachedPlan(plan.id);
    const loaded = await mgr.loadPlanByFile(plan.filePath);
    expect(loaded.title).toBe('SingleRead');
    expect(await readFile(plan.filePath, 'utf-8')).toBe(prevContent);
  });
});