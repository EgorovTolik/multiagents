/**
 * Тесты роутера api/training.ts (WP-18): разделение перегруженного роута
 * GET /api/training/sessions/:sessionId на детали сессии (строгий isValidCtxId,
 * паттерн WP-1 — /^[0-9a-f]{8}$/) и список сессий агента
 * GET /api/training/agents/:agentId/sessions. Стек — стабы store/runner/registry.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTrainingRouter } from '../src/api/training';
import type { ContextStore } from '../src/context-store';
import type { AgentRunner } from '../src/runner';
import type { AgentRegistry } from '../src/registry';

interface TrainingMeta {
  id: string;
  name: string;
  createdAt: number;
  trainingAgentId?: string;
  completed?: boolean;
}

const AGENTS = [
  { id: 'flow-manager', name: 'Flow Manager' },
  { id: 'empty-agent', name: 'Empty Agent' },
];

function makeStoreStub(trainings: TrainingMeta[]) {
  const map = new Map<string, TrainingMeta>(trainings.map((t) => [t.id, t]));
  return {
    trainings: map,
    getTraining: (id: string) => map.get(id),
    listTraining: () => [...map.values()],
    list: () => [],
    save: () => {},
    create: () => ({}),
    applySkills: () => {},
  } as unknown as ContextStore & { trainings: Map<string, TrainingMeta> };
}

function makeRegistryStub() {
  return {
    list: async () => AGENTS.map((a) => ({ ...a })),
    get: (id: string) => AGENTS.find((a) => a.id === id),
  } as unknown as AgentRegistry;
}

async function startTestApp(store: ContextStore): Promise<{ server: Server; baseUrl: string }> {
  const runnerStub = {
    getActives: () => [],
    abort: () => {},
    disposeContext: () => {},
  } as unknown as AgentRunner;

  const app = express();
  app.use(express.json());
  app.use(createTrainingRouter(store, runnerStub, makeRegistryStub(), () => {}));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

let handle: { server: Server; baseUrl: string };

beforeEach(async () => {
  handle = await startTestApp(makeStoreStub([
    { id: 'aabbccdd', name: 'Старая сессия', createdAt: 100, trainingAgentId: 'flow-manager', completed: true },
    { id: '11223344', name: 'Новая сессия', createdAt: 300, trainingAgentId: 'flow-manager' },
    { id: 'eeff0011', name: 'Чужой контекст без агента', createdAt: 200 },
  ]));
});

afterEach(() => {
  handle.server.close();
});

describe('GET /api/training/sessions/:sessionId', () => {
  it('не-hex id (agentId) → 400 — агентская ветка больше не часть этого роута', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions/flow-manager`);
    expect(res.status).toBe(400);
  });

  it('короткий hex → 400 (строгая валидация [0-9a-f]{8})', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions/deadbee`);
    expect(res.status).toBe(400);
  });

  it('валидный hex, но сессии нет → 404', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions/deadbeef`);
    expect(res.status).toBe(404);
  });

  it('валидный hex не-обучающего контекста → 400', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions/eeff0011`);
    expect(res.status).toBe(400);
  });

  it('200 с деталями существующей обучающей сессии', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions/11223344`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: '11223344',
      name: 'Новая сессия',
      createdAt: 300,
      agentId: 'flow-manager',
      completed: false,
    });
  });
});

describe('GET /api/training/agents/:agentId/sessions', () => {
  it('агент с сессиями → список, отсортированный по createdAt desc', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/agents/flow-manager/sessions`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((s: TrainingMeta) => s.id)).toEqual(['11223344', 'aabbccdd']);
    expect(body[0].createdAt).toBeGreaterThan(body[1].createdAt);
  });

  it('агент без сессий → пустой массив', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/agents/empty-agent/sessions`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('неизвестный агент → 404', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/agents/no-such-agent/sessions`);
    expect(res.status).toBe(404);
  });
});

describe('GET /api/training/sessions', () => {
  it('200 со всеми обучающими сессиями по createdAt desc (не-обучающие контексты отфильтрованы)', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((s: TrainingMeta) => s.id)).toEqual(['11223344', 'aabbccdd']);
  });
});

describe('PUT /api/training/sessions/:sessionId/rename — строгая валидация после разделения', () => {
  it('agentId вместо sessionId → 400', async () => {
    const res = await fetch(`${handle.baseUrl}/api/training/sessions/flow-manager/rename`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Новое имя' }),
    });
    expect(res.status).toBe(400);
  });
});