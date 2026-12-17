/**
 * Тесты WP-R3c — транзакционность PUT /api/plans/:planId (rerun #9 / D4).
 *
 * Контракт: все операции (statusUpdates/addStep/removeStep/title/...) применяются
 * под одним exclusive-локом + один save; ошибка ЛЮБОЙ операции → zero-mutation —
 * план на диске не изменён и in-memory состояние консистентно (последующий GET
 * отдаёт исход), broadcast plan_updated не эмитится.
 *
 * Гарнизон как в plans-api.test.ts: реальный PlanService поверх tmpdir
 * contextsRoot, express-приложение, мок broadcast → wsEvents.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPlansRouter } from '../src/api/plans';
import { PlanService } from '../src/plan-service.js';
import type { AgentRunner } from '../src/runner';

const VALID_CTX = 'aabbccdd';

let rootDir: string;
let planService: PlanService;
let storeStub: ReturnType<typeof makeStoreStub>;
let handle: { server: Server; baseUrl: string };
let wsEvents: Array<{ type: string; ctxId?: string; planId?: string }>;

function makeStoreStub() {
  const metas = new Map<string, { activePlanId?: string }>();
  metas.set(VALID_CTX, {});
  return {
    metas,
    get: (ctxId: string) => metas.get(ctxId),
    getActivePlanId: (meta: { activePlanId?: string }) => meta?.activePlanId,
    save: (_meta: unknown) => {},
  };
}

async function startTestApp(): Promise<{ server: Server; baseUrl: string }> {
  const runnerStub = {
    getContextStore: () => storeStub,
    getPlanService: () => planService,
  } as unknown as AgentRunner;

  const app = express();
  app.use(express.json());
  app.use(createPlansRouter(runnerStub, (msg) => wsEvents.push(msg as never)));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-put-tx-test-'));
  planService = new PlanService({ contextsRoot: rootDir });
  storeStub = makeStoreStub();
  wsEvents = [];
  handle = await startTestApp();
});

afterEach(() => {
  handle.server.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

const planFile = (planId: string) => path.join(rootDir, VALID_CTX, 'plans', `${planId}.json`);
const readPlanJson = (planId: string) => JSON.parse(fs.readFileSync(planFile(planId), 'utf-8'));

function put(planId: string, body: unknown) {
  return fetch(`${handle.baseUrl}/api/plans/${planId}?ctxId=${VALID_CTX}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Обернуть live-план save() в счётчик (батч вызывает this.save() внутри). */
function wrapSaveCount(plan: import('@multiagents/plan-manager').Plan): { n: number } {
  const counter = { n: 0 };
  const orig = plan.save.bind(plan);
  plan.save = async () => {
    counter.n++;
    return orig();
  };
  return counter;
}

describe('WP-R3c: PUT /api/plans — успешный составной батч', () => {
  it('statusUpdates×2 + addStep + removeStep + title за один запрос → всё применено, ОДИН save, один broadcast', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Старое', createdBy: 'u' });
    const s1 = await planService.addStep(plan, 'A');
    const s2 = await planService.addStep(plan, 'B');
    const s3 = await planService.addStep(plan, 'C');

    // loadValidatedPlan вернёт ТОТ ЖЕ кэшированный объект (identity) — spy ловит
    const saves = wrapSaveCount(plan);
    wsEvents.length = 0;

    const res = await put(plan.id, {
      title: 'Новое имя',
      description: 'новое описание',
      status: 'approved',
      statusUpdates: [
        { stepId: s1.id, status: 'done' },
        { stepId: s2.id, status: 'in_progress' },
      ],
      addStep: { task: 'D', index: 1 },
      removeStep: [s3.id],
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.addedStepId).toBeTruthy();
    // Ответ содержит полное итоговое состояние
    expect(body.plan.title).toBe('Новое имя');
    expect(body.plan.steps.map((s: any) => s.id)).toEqual([s1.id, body.addedStepId, s2.id]);

    // РОВНО ОДИН save корневого плана и ОДИН broadcast на весь батч
    expect(saves.n).toBe(1);
    expect(wsEvents.filter((e) => e.type === 'plan_updated')).toHaveLength(1);
    expect(wsEvents).toContainEqual({ type: 'plan_updated', ctxId: VALID_CTX, planId: plan.id });

    // Диск — одно финальное состояние
    const data = readPlanJson(plan.id);
    expect(data.title).toBe('Новое имя');
    expect(data.description).toBe('новое описание');
    expect(data.status).toBe('approved');
    expect(data.steps[0].status).toBe('done');
    expect(data.steps[2].status).toBe('in_progress');
  });

  it('GET после успешного батча отдаёт применённое состояние (персистенс на диск)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const s1 = await planService.addStep(plan, 'A');
    const s2 = await planService.addStep(plan, 'B');

    const res = await put(plan.id, {
      statusUpdates: [{ stepId: s1.id, status: 'done' }],
      removeStep: [s2.id],
    });
    expect(res.status).toBe(200);

    const get = await fetch(`${handle.baseUrl}/api/plans/${plan.id}?ctxId=${VALID_CTX}`);
    const detailed = await get.json();
    expect(detailed.steps).toHaveLength(1);
    expect(detailed.steps[0].status).toBe('done');

    // Персистенс: перечитываем с диска напрямую
    const data = readPlanJson(plan.id);
    expect(data.steps).toHaveLength(1);
    expect(data.steps[0].status).toBe('done');
  });
});

describe('WP-R3c: PUT /api/plans — zero-mutation при ошибке посередине', () => {
  it('вторая statusUpdate падает (stub-throw) → диск не изменён, GET отдаёт исход, broadcast нет', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Старое', createdBy: 'u' });
    const s1 = await planService.addStep(plan, 'A');
    const s2 = await planService.addStep(plan, 'B');

    // Симуляция отказа ПОСЕРЕДИНЕ: первая update пройдёт, вторая упадёт при
    // записи статуса (setter бросает). Превалидация существующих шагов — раньше.
    Object.defineProperty(s2, 'status', {
      configurable: true,
      get: () => 'pending',
      set: () => {
        throw new Error('boom: симуляция mid-batch отказа');
      },
    });

    const beforeJson = fs.readFileSync(planFile(plan.id), 'utf-8');
    wsEvents.length = 0;

    const res = await put(plan.id, {
      title: 'Должно ли быть?',
      statusUpdates: [
        { stepId: s1.id, status: 'done' },
        { stepId: s2.id, status: 'blocked' },
      ],
    });

    // Ошибка — единый контракт {code, message}
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(typeof body.message).toBe('string');

    // Broadcast НЕ эмитится (план не коммичен)
    expect(wsEvents.filter((e) => e.type === 'plan_updated')).toHaveLength(0);

    // Диск побайтово не изменён
    expect(fs.readFileSync(planFile(plan.id), 'utf-8')).toBe(beforeJson);
    const data = readPlanJson(plan.id);
    expect(data.title).toBe('Старое');
    expect(data.steps[0].status).toBe('pending');

    // In-memory консистентен: последующий GET отдаёт ИСХОДНОЕ состояние
    const get = await fetch(`${handle.baseUrl}/api/plans/${plan.id}?ctxId=${VALID_CTX}`);
    expect(get.status).toBe(200);
    const detailed = await get.json();
    expect(detailed.title).toBe('Старое');
    expect(detailed.steps.map((s: any) => s.status)).toEqual(['pending', 'pending']);
    // Шаги на месте (removeStep в батче не было — ничего не splice'нуто зря)
    expect(detailed.steps.map((s: any) => s.id)).toEqual([s1.id, s2.id]);

    // План по-прежнему жив и редактируем: повторный PUT с валидным телом — успех
    const okRes = await put(plan.id, { statusUpdates: [{ stepId: s1.id, status: 'done' }] });
    expect(okRes.status).toBe(200);
  });

  it('падение save-фазы (IO) → 500, диск цел, GET отдаёт исход (память откачена)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Старое', createdBy: 'u' });
    await planService.addStep(plan, 'A');
    const beforeJson = fs.readFileSync(planFile(plan.id), 'utf-8');

    plan.save = async () => {
      throw new Error('disk full');
    };
    wsEvents.length = 0;

    const res = await put(plan.id, { title: 'Новое имя', description: 'описание' });
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe('INTERNAL_ERROR');
    expect(wsEvents.filter((e) => e.type === 'plan_updated')).toHaveLength(0);

    // Диск не тронут; память откачена — GET консистентен с диском
    expect(fs.readFileSync(planFile(plan.id), 'utf-8')).toBe(beforeJson);
    const get = await fetch(`${handle.baseUrl}/api/plans/${plan.id}?ctxId=${VALID_CTX}`);
    const detailed = await get.json();
    expect(detailed.title).toBe('Старое');
    expect(detailed.description ?? '').not.toBe('описание');
  });

  it('removeStep с несуществующим id после валидных operations → 404, частичной мутации нет (превалидация)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const s1 = await planService.addStep(plan, 'A');
    const beforeJson = fs.readFileSync(planFile(plan.id), 'utf-8');

    const res = await put(plan.id, {
      title: 'X',
      statusUpdates: [{ stepId: s1.id, status: 'done' }],
      removeStep: [randomUUID()],
    });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('NOT_FOUND');
    expect(fs.readFileSync(planFile(plan.id), 'utf-8')).toBe(beforeJson);
  });
});