/**
 * Тесты PlanService (WP-10/C4): фасад должен работать поверх РЕАЛЬНОГО API
 * @multiagents/plan-manager (PlanManager + Plan/PlanStep), а не несуществующих
 * manager-делегатов. Все записи изолированы в tmpdir через опцию contextsRoot.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PlanService } from '../src/plan-service.js';

const CTX = 'aabbccdd';

let rootDir: string;
let svc: PlanService;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-svc-test-'));
  svc = new PlanService({ contextsRoot: rootDir });
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('PlanService — manager-level операции', () => {
  it('createPlan создаёт план на диске и возвращает объект Plan', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Тест', description: 'описание', createdBy: 'user' });

    expect(plan.id).toBeTruthy();
    expect(plan.title).toBe('Тест');
    expect(plan.status).toBe('planning');

    const file = path.join(rootDir, CTX, 'plans', `${plan.id}.json`);
    expect(fs.existsSync(file)).toBe(true);
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(data.title).toBe('Тест');
  });

  it('listPlans возвращает элементы списка с полями id/title/status', async () => {
    await svc.createPlan(CTX, { title: 'План 1', createdBy: 'u' });
    await svc.createPlan(CTX, { title: 'План 2', createdBy: 'u' });

    const plans = await svc.listPlans(CTX);
    expect(plans).toHaveLength(2);
    for (const p of plans) {
      expect(p.id).toBeTruthy();
      expect(typeof p.title).toBe('string');
    }
  });

  it('loadPlan возвращает null для несуществующего плана', async () => {
    const plan = await svc.loadPlan(CTX, 'no-such-plan-id');
    expect(plan).toBeNull();
  });

  it('deletePlan удаляет файл и кэш; повторный вызов — false', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Удаляемый', createdBy: 'u' });
    const file = path.join(rootDir, CTX, 'plans', `${plan.id}.json`);
    expect(fs.existsSync(file)).toBe(true);

    expect(await svc.deletePlan(CTX, plan.id)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    // Кэш вычищен
    expect(svc.getCachedPlan(plan.id)).toBeNull();
    // Повторное удаление — файл уже отсутствовал
    expect(await svc.deletePlan(CTX, plan.id)).toBe(false);
  });

  it('deletePlan (#20): сбой unlink .prev после успешного удаления → resolve(true), warn, кэш чист', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Prev-sboj', createdBy: 'u' });
    const plansDir = path.join(rootDir, CTX, 'plans');
    // .prev делаем ДИРЕКТОРИЕЙ: unlink на директорию всегда бросает не-ENOENT
    // ошибку (EISDIR на Linux / EPERM на macOS) — естественная симуляция IO-сбоя
    // без моков fs/promises (импорт в plan-service.js именованный, spy навязчив).
    fs.mkdirSync(`${plansDir}/${plan.id}.json.prev`);
    expect(fs.existsSync(`${plansDir}/${plan.id}.json.prev`)).toBe(true);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let result = false;
    let warned = false;
    try {
      // План УДАЛЁН → идемпотентный успех (true), а не 500 из-за .prev
      result = await svc.deletePlan(CTX, plan.id);
    } finally {
      // ВАЖНО: читать calls ДО mockRestore — restore сбрасывает историю вызовов
      warned = warnSpy.mock.calls.some((args) => String(args[0] ?? '').includes('.prev'));
      warnSpy.mockRestore();
    }

    expect(result).toBe(true);
    // Основной файл удалён, кэш чист; .prev-директория не мешала
    expect(fs.existsSync(path.join(plansDir, `${plan.id}.json`))).toBe(false);
    expect(svc.getCachedPlan(plan.id)).toBeNull();
    // Warn залогирован (unlink .prev не удался)
    expect(warned).toBe(true);
  });

  it('getManager возвращает PlanManager с contextsRoot из опций', () => {
    const mgr = svc.getManager();
    expect(mgr.contextsRoot).toBe(rootDir);
    expect(mgr.plansDirFor(CTX)).toBe(path.join(rootDir, CTX, 'plans'));
  });
});

describe('PlanService — step-level делегаты (реальный API Plan/PlanStep)', () => {
  it('Smoke: createPlan → addStep → setStepStatus → статус сохраняется на диск', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Смоук-план', createdBy: 'u' });
    const step = await svc.addStep(plan, 'Шаг один');
    expect(step.id).toBeTruthy();

    await svc.setStepStatus(plan, step.id, 'done');

    // Новый экземпляр сервиса (свой PlanManager, чистый кэш) читает с диска
    const fresh = new PlanService({ contextsRoot: rootDir });
    const reloaded = await fresh.loadPlan(CTX, plan.id);
    expect(reloaded).not.toBeNull();
    const found = await fresh.findStepById(reloaded!, step.id);
    expect(found).not.toBeNull();
    expect(found!.status).toBe('done');
  });

  it('addSubStep + findStepById находят вложенный шаг; состояние сохраняется', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Вложенность', createdBy: 'u' });
    const parent = await svc.addStep(plan, 'Родительский шаг');
    const sub = await svc.addSubStep(plan, parent.id, 'Подзадача');

    const nested = await svc.findStepById(plan, sub.id);
    expect(nested).not.toBeNull();
    expect(nested!.task).toBe('Подзадача');

    await svc.setStepStatus(plan, sub.id, 'in_progress');

    const fresh = new PlanService({ contextsRoot: rootDir });
    const reloaded = await fresh.loadPlan(CTX, plan.id);
    const reloadedSub = await fresh.findStepById(reloaded!, sub.id);
    expect(reloadedSub).not.toBeNull();
    expect(reloadedSub!.status).toBe('in_progress');
  });

  it('removeStep удаляет шаг из плана и сохраняет на диск', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Удаление шага', createdBy: 'u' });
    const step = await svc.addStep(plan, 'Временный шаг');
    await svc.removeStep(plan, step.id);

    expect(await svc.findStepById(plan, step.id)).toBeNull();

    const fresh = new PlanService({ contextsRoot: rootDir });
    const reloaded = await fresh.loadPlan(CTX, plan.id);
    expect(reloaded!.steps).toHaveLength(0);
  });

  it('getOverallProgress возвращает {done, total, percent} включая вложенные шаги', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Прогресс', createdBy: 'u' });
    const s1 = await svc.addStep(plan, 'Шаг 1');
    await svc.addStep(plan, 'Шаг 2');
    await svc.setStepStatus(plan, s1.id, 'done');

    const progress = await svc.getOverallProgress(plan);
    expect(progress.total).toBe(2);
    expect(progress.done).toBe(1);
    expect(progress.percent).toBe(50);
  });

  it('savePlan — явное сохранение плана на диск', async () => {
    const plan = await svc.createPlan(CTX, { title: 'Save', createdBy: 'u' });
    await svc.addStep(plan, 'Шаг для сохранения');
    // Мутируем напрямую и сохраняем через сервис
    plan.title = 'Изменённый заголовок';
    await svc.savePlan(plan);

    const raw = JSON.parse(
      fs.readFileSync(path.join(rootDir, CTX, 'plans', `${plan.id}.json`), 'utf-8')
    );
    expect(raw.title).toBe('Изменённый заголовок');
  });

  it('loadPlanByFile загружает план по прямому пути', async () => {
    const plan = await svc.createPlan(CTX, { title: 'По файлу', createdBy: 'u' });
    const filePath = path.join(rootDir, CTX, 'plans', `${plan.id}.json`);

    const byFile = await svc.loadPlanByFile(filePath);
    expect(byFile).not.toBeNull();
    expect(byFile!.id).toBe(plan.id);
  });
});
describe('PlanService — applyPlanEdit (WP-R3c/D4 транзакционный батч)', () => {
  it('делегат применяет батч одним save; ошибка посередине → zero-mutation', async () => {
    const plan = await svc.createPlan(CTX, { title: 'П', createdBy: 'u' });
    const s1 = await svc.addStep(plan, 'A');
    const s2 = await svc.addStep(plan, 'B');
    const file = path.join(rootDir, CTX, 'plans', `${plan.id}.json`);
    const before = fs.readFileSync(file, 'utf-8');

    // Успех: составной батч через делегат
    const res = await svc.applyPlanEdit(plan, {
      title: 'Новое',
      statusUpdates: [{ stepId: s1.id, status: 'done' }],
      addStep: { task: 'C' },
      removeStep: [s2.id],
    });
    expect(res.addedStepId).toBeTruthy();
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(raw.title).toBe('Новое');
    expect(raw.steps).toHaveLength(2); // s1(done) + добавленный C

    // Ошибка: unknown stepId в removeStep → откат, диск прежний
    const mid = fs.readFileSync(file, 'utf-8');
    await expect(
      svc.applyPlanEdit(plan, {
        title: 'Откатить',
        statusUpdates: [{ stepId: s1.id, status: 'in_progress' }],
        removeStep: [randomUUID()],
      }),
    ).rejects.toThrow(/STEP_NOT_FOUND/);
    expect(fs.readFileSync(file, 'utf-8')).toBe(mid);
    expect(plan.title).toBe('Новое');
  });
});
