/**
 * WP-D/M2: api/mistakes.ts — POST-создание сессии (in-flight кэш против race),
 * deprecated GET-алиас, константа flow-manager. Паттерн как в plans-api.test.ts:
 * express + реальный ContextStore поверх tmpdir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMistakesRouter } from '../src/api/mistakes';
import { ContextStore } from '../src/context-store';

let rootDir: string;
let contextsRoot: string;
let store: ContextStore;
let handle: { server: Server; baseUrl: string };

async function startTestApp(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use(createMistakesRouter(store));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

/** Сессии «работы над ошибками» лежат в flow-mistakes/ рядом с contexts/. */
function mistakesSessions(): string[] {
  const dir = path.join(path.dirname(contextsRoot), 'flow-mistakes');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((e) => fs.statSync(path.join(dir, e)).isDirectory());
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mistakes-api-test-'));
  contextsRoot = path.join(rootDir, 'contexts');
  store = new ContextStore(contextsRoot, 'orchestrator');
  handle = await startTestApp();
});

afterEach(() => {
  handle.server.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('WP-D: POST /api/mistakes/sessions — создание', () => {
  it('создаёт сессию (201) и повторный вызов возвращает found=true (200)', async () => {
    const ctx = store.create('Задача А');

    const first = await fetch(`${handle.baseUrl}/api/mistakes/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ analyzedCtxId: ctx.id }),
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    expect(firstBody.found).toBe(false);
    expect(firstBody.activeAgentId).toBe('flow-manager');

    const second = await fetch(`${handle.baseUrl}/api/mistakes/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ analyzedCtxId: ctx.id }),
    });
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.found).toBe(true);
    expect(secondBody.id).toBe(firstBody.id);
    expect(mistakesSessions()).toHaveLength(1);
  });

  it('race: два параллельных POST → одна сессия (in-flight кэш)', async () => {
    const ctx = store.create('Задача Б');
    const body = JSON.stringify({ analyzedCtxId: ctx.id });
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };

    const [a, b] = await Promise.all([
      fetch(`${handle.baseUrl}/api/mistakes/sessions`, opts),
      fetch(`${handle.baseUrl}/api/mistakes/sessions`, opts),
    ]);
    const [aBody, bBody] = await Promise.all([a.json(), b.json()]);

    // Одна и та же сессия: id совпадают, статусы {201, 200} в любом порядке
    expect(aBody.id).toBe(bBody.id);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(mistakesSessions()).toHaveLength(1);
  });

  it('невалидный analyzedCtxId → 400; неизвестный контекст → 404', async () => {
    const bad = await fetch(`${handle.baseUrl}/api/mistakes/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ analyzedCtxId: '../evil' }),
    });
    expect(bad.status).toBe(400);

    const missing = await fetch(`${handle.baseUrl}/api/mistakes/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ analyzedCtxId: 'deadbeef' }),
    });
    expect(missing.status).toBe(404);
  });
});

describe('WP-D: GET-алиас (deprecated) остаётся рабочим до переезда фронта', () => {
  it('GET /api/work-on-mistakes/sessions/:id — тот же контракт {id, found}', async () => {
    const ctx = store.create('Задача В');

    const created = await fetch(`${handle.baseUrl}/api/work-on-mistakes/sessions/${ctx.id}`);
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(createdBody.id).toBeTruthy();
    expect(createdBody.found).toBe(false);

    const again = await fetch(`${handle.baseUrl}/api/work-on-mistakes/sessions/${ctx.id}`);
    expect(again.status).toBe(200);
    const againBody = await again.json();
    expect(againBody.found).toBe(true);
    expect(againBody.id).toBe(createdBody.id);
    expect(mistakesSessions()).toHaveLength(1);
  });

  it('POST на work-on-mistakes-путь (текущий вызов фронта useFlowManagerApi) работает', async () => {
    const ctx = store.create('Задача Г');
    const res = await fetch(`${handle.baseUrl}/api/work-on-mistakes/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ analyzedCtxId: ctx.id }),
    });
    expect([200, 201]).toContain(res.status);
    expect((await res.json()).id).toBeTruthy();
  });
});