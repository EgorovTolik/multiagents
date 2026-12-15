/**
 * Тесты роутеров api/plans.ts (WP-10): 400/404/200 на валидных ctxId
 * (паттерн WP-1 — /^[0-9a-f]{8}$/), реальный PlanService поверх tmpdir contextsRoot.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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

// Стек контекстов для стаба store: validCtx всегда «существует»
function makeStoreStub() {
  const metas = new Map<string, { activePlanId?: string }>();
  metas.set(VALID_CTX, {});
  return {
    metas,
    get: (ctxId: string) => metas.get(ctxId),
    getActivePlanId: (meta: { activePlanId?: string }) => meta?.activePlanId,
  };
}

async function startTestApp(): Promise<{ server: Server; baseUrl: string }> {
  const runnerStub = {
    getContextStore: () => storeStub,
    getPlanService: () => planService,
  } as unknown as AgentRunner;

  const app = express();
  app.use(express.json());
  app.use(createPlansRouter(runnerStub));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-api-test-'));
  planService = new PlanService({ contextsRoot: rootDir });
  storeStub = makeStoreStub();
  handle = await startTestApp();
});

afterEach(() => {
  handle.server.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('GET /api/plans/:planId', () => {
  it('400 без ctxId', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans/whatever`);
    expect(res.status).toBe(400);
  });

  it('400 на невалидный ctxId (path traversal)', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans/whatever?ctxId=${encodeURIComponent('../../etc')}`);
    expect(res.status).toBe(400);
  });

  it('404 для несуществующего плана при валидном ctxId', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans/no-such-id?ctxId=${VALID_CTX}`);
    expect(res.status).toBe(404);
  });

  it('200 с detailed-представлением существующего плана', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'API-план', createdBy: 'u' });
    await planService.addStep(plan, 'Шаг A');

    const res = await fetch(`${handle.baseUrl}/api/plans/${plan.id}?ctxId=${VALID_CTX}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(plan.id);
    expect(body.title).toBe('API-план');
    expect(Array.isArray(body.steps)).toBe(true);
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0].task).toBe('Шаг A');
  });
});

describe('POST /api/plans', () => {
  it('400 без ctxId/title', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it('400 на невалидный ctxId', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ctxId: '../evil', title: 'X' }),
    });
    expect(res.status).toBe(400);
  });

  it('201 создаёт план и пишет его на диск', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ctxId: VALID_CTX, title: 'Новый план', createdBy: 'tester' }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.plan.id).toBeTruthy();
    expect(body.plan.title).toBe('Новый план');

    const file = path.join(rootDir, VALID_CTX, 'plans', `${body.plan.id}.json`);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('GET /api/contexts/:ctxId/plans', () => {
  it('400 на невалидный ctxId', async () => {
    const res = await fetch(`${handle.baseUrl}/api/contexts/bad-id/plans`);
    expect(res.status).toBe(400);
  });

  it('404 для неизвестного контекста', async () => {
    const res = await fetch(`${handle.baseUrl}/api/contexts/11223344/plans`);
    expect(res.status).toBe(404);
  });

  it('200 со списком планов контекста', async () => {
    await planService.createPlan(VALID_CTX, { title: 'План A', createdBy: 'u' });
    await planService.createPlan(VALID_CTX, { title: 'План B', createdBy: 'u' });

    const res = await fetch(`${handle.baseUrl}/api/contexts/${VALID_CTX}/plans`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plans).toHaveLength(2);
    expect(body.plans.map((p: any) => p.title).sort()).toEqual(['План A', 'План B']);
  });

  it('200 с пустым списком без планов', async () => {
    const res = await fetch(`${handle.baseUrl}/api/contexts/${VALID_CTX}/plans`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plans).toEqual([]);
  });
});

describe('GET /api/contexts/:ctxId/active-plan', () => {
  it('400 на невалидный ctxId', async () => {
    const res = await fetch(`${handle.baseUrl}/api/contexts/zz/active-plan`);
    expect(res.status).toBe(400);
  });

  it('404 для неизвестного контекста', async () => {
    const res = await fetch(`${handle.baseUrl}/api/contexts/11223344/active-plan`);
    expect(res.status).toBe(404);
  });

  it('200 {planId: null} если активный план не задан', async () => {
    const res = await fetch(`${handle.baseUrl}/api/contexts/${VALID_CTX}/active-plan`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ planId: null });
  });

  it('200 с планом, когда activePlanId установлен и план существует', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Активный', createdBy: 'u' });
    storeStub.metas.get(VALID_CTX)!.activePlanId = plan.id;

    const res = await fetch(`${handle.baseUrl}/api/contexts/${VALID_CTX}/active-plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.planId).toBe(plan.id);
    expect(body.plan.title).toBe('Активный');
  });

  it('200 {planId: null} если активный план указан, но файл исчез', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Призрак', createdBy: 'u' });
    storeStub.metas.get(VALID_CTX)!.activePlanId = plan.id;
    await planService.deletePlan(VALID_CTX, plan.id);

    const res = await fetch(`${handle.baseUrl}/api/contexts/${VALID_CTX}/active-plan`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ planId: null });
  });
});