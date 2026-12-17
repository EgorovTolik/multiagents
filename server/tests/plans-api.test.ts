/**
 * Тесты роутеров api/plans.ts (WP-10): 400/404/200 на валидных ctxId
 * (паттерн WP-1 — /^[0-9a-f]{8}$/), реальный PlanService поверх tmpdir contextsRoot.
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
/** WP-D: собранные WS-события роутера планов (мок broadcast). */
let wsEvents: Array<{ type: string; ctxId?: string; planId?: string }>;

// Стек контекстов для стаба store: validCtx всегда «существует»
function makeStoreStub() {
  const metas = new Map<string, { activePlanId?: string }>();
  metas.set(VALID_CTX, {});
  return {
    metas,
    get: (ctxId: string) => metas.get(ctxId),
    getActivePlanId: (meta: { activePlanId?: string }) => meta?.activePlanId,
    // WP-R3b: роутер DELETE вызывает save() после сброса активной ссылки;
    // стаб мутирует общие объекты metas по ссылке — достаточно no-op.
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
  // WP-D: роутер планов получает broadcast (second arg) — пишем в wsEvents
  app.use(createPlansRouter(runnerStub, (msg) => wsEvents.push(msg as never)));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-api-test-'));
  planService = new PlanService({ contextsRoot: rootDir });
  storeStub = makeStoreStub();
  wsEvents = [];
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
    // WP-A: planId валидируется по UUID-формату — берём валидный, но несуществующий
    const res = await fetch(`${handle.baseUrl}/api/plans/${randomUUID()}?ctxId=${VALID_CTX}`);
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

// ─── WP-R3b (#28): REST DELETE /api/plans/:planId — явный пользовательский путь удаления ──
describe('WP-R3b: DELETE /api/plans/:planId', () => {
  function del(planId: string, ctxId?: string | null) {
    const qs = ctxId === undefined || ctxId === null ? '' : `?ctxId=${encodeURIComponent(ctxId)}`;
    return fetch(`${handle.baseUrl}/api/plans/${planId}${qs}`, { method: 'DELETE' });
  }

  it('400 без ctxId (конвенция query-параметра, как у GET/PUT)', async () => {
    const res = await del(randomUUID(), null);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('400 на невалидный ctxId и на не-UUID planId', async () => {
    expect((await del(randomUUID(), '../evil')).status).toBe(400);
    expect((await del('not-a-uuid', VALID_CTX)).status).toBe(400);
  });

  it('200 {ok:true, planId}: файл удалён, активная ссылка очищена, plan_deleted эмитится', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Удаляемый', createdBy: 'u' });
    const file = path.join(rootDir, VALID_CTX, 'plans', `${plan.id}.json`);
    expect(fs.existsSync(file)).toBe(true);
    storeStub.metas.get(VALID_CTX)!.activePlanId = plan.id;
    wsEvents.length = 0;

    const res = await del(plan.id, VALID_CTX);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, planId: plan.id });

    // Файл удалён с диска
    expect(fs.existsSync(file)).toBe(false);
    // Активная ссылка контекста сброшена (стаб мутирует объект по ссылке)
    expect(storeStub.getActivePlanId(storeStub.metas.get(VALID_CTX)!)).toBeUndefined();
    // Broadcast plan_deleted ВСЕГДА при удалении активного плана (#28)
    expect(wsEvents).toContainEqual({ type: 'plan_deleted', ctxId: VALID_CTX, planId: plan.id });
  });

  it('неактивный план: активная ссылка не тронута, но plan_deleted всё равно эмитится (#28)', async () => {
    const active = await planService.createPlan(VALID_CTX, { title: 'Активный', createdBy: 'u' });
    const other = await planService.createPlan(VALID_CTX, { title: 'Простой', createdBy: 'u' });
    storeStub.metas.get(VALID_CTX)!.activePlanId = active.id;
    wsEvents.length = 0;

    const res = await del(other.id, VALID_CTX);
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(rootDir, VALID_CTX, 'plans', `${other.id}.json`))).toBe(false);
    // Ссылка на активный план intact
    expect(storeStub.getActivePlanId(storeStub.metas.get(VALID_CTX)!)).toBe(active.id);
    // REST-клиенты ждут событие синхронизации — даже когда удалённый план не был активным
    expect(wsEvents.some((e) => e.type === 'plan_deleted' && e.planId === other.id)).toBe(true);
  });

  it('404 {code:"NOT_FOUND"} для несуществующего плана (валидный UUID)', async () => {
    const res = await del(randomUUID(), VALID_CTX);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('NOT_FOUND');
  });

  it('повторное удаление того же плана → 404 (идемпотентность на уровне файла)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Один раз', createdBy: 'u' });
    expect((await del(plan.id, VALID_CTX)).status).toBe(200);
    expect((await del(plan.id, VALID_CTX)).status).toBe(404);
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
describe('WP-A: валидация planId / IDOR через %2F', () => {
  const OTHER_CTX = '11223344'; // валидный hex, но не в стубе store

  it('400 на traversal planId (%2F-декод)', async () => {
    const res = await fetch(
      `${handle.baseUrl}/api/plans/${encodeURIComponent('../otherctx/plans/x')}?ctxId=${VALID_CTX}`,
    );
    expect(res.status).toBe(400);
    // WP-D: единый формат ошибок — ErrorObject {code, message}
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.message).toMatch(/ID плана/);
  });

  it('400 на planId не-UUID формата', async () => {
    const res = await fetch(`${handle.baseUrl}/api/plans/not-a-uuid?ctxId=${VALID_CTX}`);
    expect(res.status).toBe(400);
  });

  it('IDOR: ../../<чужой-ctx>/plans/<uuid> не читает чужой план', async () => {
    const victimPlan = await planService.createPlan(OTHER_CTX, { title: 'Чужой план', createdBy: 'u' });

    // Атака: сырой planId с %2F-декодом, ctxId атакующего валиден
    const attackId = encodeURIComponent(`../../${OTHER_CTX}/plans/${victimPlan.id}`);
    const res = await fetch(`${handle.baseUrl}/api/plans/${attackId}?ctxId=${VALID_CTX}`);
    expect(res.status).toBe(400);
    // План жертвы не утёк в ответе
    const text = await res.text();
    expect(text).not.toContain('Чужой план');

    // Санити: легитимный запрос к плану жертвы работает
    const legit = await fetch(`${handle.baseUrl}/api/plans/${victimPlan.id}?ctxId=${OTHER_CTX}`);
    expect(legit.status).toBe(200);
    const body = await legit.json();
    expect(body.title).toBe('Чужой план');
  });

  it('PUT /api/plans/:planId — 400 на битый planId', async () => {
    const res = await fetch(
      `${handle.baseUrl}/api/plans/${encodeURIComponent('../../etc/passwd')}?ctxId=${VALID_CTX}`,
      { method: 'PUT' },
    );
    expect(res.status).toBe(400);
  });
});

// ─── WP-D: PUT /api/plans/:planId — реальный endpoint влияния пользователя ──
describe('WP-D: PUT /api/plans/:planId — мутации через делегаты PlanService', () => {
  function put(planId: string, body: unknown) {
    return fetch(`${handle.baseUrl}/api/plans/${planId}?ctxId=${VALID_CTX}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('404 для несуществующего плана (валидный UUID)', async () => {
    const res = await put(randomUUID(), { title: 'X' });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('NOT_FOUND');
  });

  it('400 на пустое тело (no-op не считается успехом)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const res = await put(plan.id, {});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('обновляет title и персистит на диск + broadcast plan_updated', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'Старое', createdBy: 'u' });
    wsEvents.length = 0;

    const res = await put(plan.id, { title: 'Новое имя' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.plan.title).toBe('Новое имя');

    // Broadcast через тот же механизм, что и тулы планирования
    expect(wsEvents).toContainEqual({ type: 'plan_updated', ctxId: VALID_CTX, planId: plan.id });

    // Персистенс: перечитываем план с диска
    const reread = await fetch(`${handle.baseUrl}/api/plans/${plan.id}?ctxId=${VALID_CTX}`);
    expect((await reread.json()).title).toBe('Новое имя');
  });

  it('statusUpdates меняет статус шага (setStepStatus) и виден после перезагрузки', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const step = await planService.addStep(plan, 'Шаг A');

    const res = await put(plan.id, { statusUpdates: [{ stepId: step.id, status: 'done' }] });
    expect(res.status).toBe(200);
    expect(res.json ? true : true).toBe(true);

    const fresh = await planService.loadPlan(VALID_CTX, plan.id);
    const detailed = await fresh!.detailed();
    expect(detailed.steps[0].status).toBe('done');
  });

  it('addStep добавляет шаг и возвращает addedStepId', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    await planService.addStep(plan, 'A');

    const res = await put(plan.id, { addStep: { task: 'B' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.addedStepId).toBeTruthy();
    expect(body.plan.steps).toHaveLength(2);
  });

  it('removeStep удаляет шаги (string и массив)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const s1 = await planService.addStep(plan, 'A');
    const s2 = await planService.addStep(plan, 'B');

    const res1 = await put(plan.id, { removeStep: s1.id });
    expect(res1.status).toBe(200);
    expect((await res1.json()).plan.steps.map((s: any) => s.id)).toEqual([s2.id]);

    const res2 = await put(plan.id, { removeStep: [s2.id] });
    expect(res2.status).toBe(200);
    expect((await res2.json()).plan.steps).toHaveLength(0);
  });

  it('400 на невалидный статус в statusUpdates', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const step = await planService.addStep(plan, 'A');

    const res = await put(plan.id, { statusUpdates: [{ stepId: step.id, status: 'weird' }] });
    expect(res.status).toBe(400);
    // Ничего не мутировано (валидация до мутаций)
    const fresh = await planService.loadPlan(VALID_CTX, plan.id);
    expect((await fresh!.detailed()).steps[0].status).toBe('pending');
  });

  it('404 на неизвестный stepId в statusUpdates — частичной мутации нет', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const s1 = await planService.addStep(plan, 'A');

    // Первый элемент валиден, второй — чужой шаг: апдейт целиком отклонён
    const res = await put(plan.id, {
      title: 'Должно ли быть?',
      statusUpdates: [
        { stepId: s1.id, status: 'done' },
        { stepId: randomUUID(), status: 'done' },
      ],
    });
    expect(res.status).toBe(404);
    const fresh = await planService.loadPlan(VALID_CTX, plan.id);
    const detailed = await fresh!.detailed();
    expect(detailed.title).toBe('П');
    expect(detailed.steps[0].status).toBe('pending');
  });

  it('400 на traversal stepId', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const res = await put(plan.id, { statusUpdates: [{ stepId: '../../etc', status: 'done' }] });
    expect(res.status).toBe(400);
  });
});

// ─── WP-D: POST статуса шага — клиентский путь для чекбоксов PlanEditorModal ──
describe('WP-D: POST /api/contexts/:ctxId/plans/:planId/steps/:stepId/status', () => {
  function postStatus(ctxId: string, planId: string, stepId: string, body: unknown) {
    return fetch(
      `${handle.baseUrl}/api/contexts/${encodeURIComponent(ctxId)}/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepId)}/status`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    );
  }

  it('валидный статус → 200, шаг обновлён, broadcast plan_updated', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const step = await planService.addStep(plan, 'A');
    wsEvents.length = 0;

    const res = await postStatus(VALID_CTX, plan.id, step.id, { status: 'in_progress' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, stepId: step.id, status: 'in_progress' });
    expect(wsEvents).toContainEqual({ type: 'plan_updated', ctxId: VALID_CTX, planId: plan.id });

    const fresh = await planService.loadPlan(VALID_CTX, plan.id);
    expect((await fresh!.detailed()).steps[0].status).toBe('in_progress');
  });

  it('невалидный статус → 400 (allowlist)', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const step = await planService.addStep(plan, 'A');
    for (const bad of ['weird', 'DONE', '', null, 42]) {
      const res = await postStatus(VALID_CTX, plan.id, step.id, { status: bad });
      expect(res.status).toBe(400);
    }
  });

  it('чужой planId (UUID другого контекста) → 404, чужой план не мутирован', async () => {
    const otherCtx = '11223344';
    storeStub.metas.set(otherCtx, {});
    const victimPlan = await planService.createPlan(otherCtx, { title: 'Жертва', createdBy: 'u' });
    const victimStep = await planService.addStep(victimPlan, 'A');

    // Атакующий знает UUID чужого плана/шага — но ctxId свой
    const res = await postStatus(VALID_CTX, victimPlan.id, victimStep.id, { status: 'done' });
    expect(res.status).toBe(404);

    // Контракт: план жертвы в своём контексте читаем легитимно и не тронут
    const victim = await planService.loadPlan(otherCtx, victimPlan.id);
    expect((await victim!.detailed()).steps[0].status).toBe('pending');
  });

  it('несуществующий шаг → 404', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    const res = await postStatus(VALID_CTX, plan.id, randomUUID(), { status: 'done' });
    expect(res.status).toBe(404);
  });

  it('битый ctxId / planId → 400', async () => {
    const plan = await planService.createPlan(VALID_CTX, { title: 'П', createdBy: 'u' });
    expect((await postStatus('../evil', plan.id, 'x', { status: 'done' })).status).toBe(400);
    expect((await postStatus(VALID_CTX, 'not-a-uuid', 'x', { status: 'done' })).status).toBe(400);
  });
});
