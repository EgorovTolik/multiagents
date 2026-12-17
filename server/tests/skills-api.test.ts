/**
 * WP-A: роутер api/skills.ts — traversal id (%2F-декод Express) должен давать
 * 400 (VALIDATION_ERROR) и НЕ трогать ФС за пределами skillsDir.
 * Паттерн как в plans-api.test.ts / config-api.test.ts: express + реальный
 * SkillRegistry поверх tmpdir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSkillsRouter } from '../src/api/skills';
import { SkillRegistry } from '../src/skill-registry';

let rootDir: string;
let skillsDir: string;
let registry: SkillRegistry;
let handle: { server: Server; baseUrl: string };

/** Соседняя директория skillsDir — жертва для проверки «ФС не тронута». */
const OUTSIDE_DIR = 'outside';
const OUTSIDE_MARKER = 'secret.txt';

async function startTestApp(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use(createSkillsRouter(registry, () => {}));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-api-test-'));
  skillsDir = path.join(rootDir, 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  // Жертва рядом с skillsDir: id вида ../outside не должен ни читаться, ни удаляться
  fs.mkdirSync(path.join(rootDir, OUTSIDE_DIR), { recursive: true });
  fs.writeFileSync(path.join(rootDir, OUTSIDE_DIR, OUTSIDE_MARKER), 'do-not-touch');
  registry = new SkillRegistry(skillsDir);
  handle = await startTestApp();
});

afterEach(() => {
  handle.server.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** id-переменная для traversal-запросов: '../outside' → '..%2Foutside' в URL. */
const TRAVERSAL_ID = encodeURIComponent(`../${OUTSIDE_DIR}`);

function expectOutsideIntact() {
  expect(fs.existsSync(path.join(rootDir, OUTSIDE_DIR, OUTSIDE_MARKER))).toBe(true);
  expect(fs.readFileSync(path.join(rootDir, OUTSIDE_DIR, OUTSIDE_MARKER), 'utf8')).toBe('do-not-touch');
}

describe('traversal id в skills-роутере → 400, ФС не тронута', () => {
  it('GET /api/skills/:id/detail — 400 на ../outside', async () => {
    const res = await fetch(`${handle.baseUrl}/api/skills/${TRAVERSAL_ID}/detail`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
    expectOutsideIntact();
  });

  it('PUT /api/skills/:id — 400 на ../outside, ничего не записано', async () => {
    const res = await fetch(`${handle.baseUrl}/api/skills/${TRAVERSAL_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'evil', body: 'x' }),
    });
    expect(res.status).toBe(400);
    expectOutsideIntact();
    // За пределами skillsDir не должно появиться новых директорий/файлов навыка
    expect(fs.existsSync(path.join(rootDir, OUTSIDE_DIR, 'SKILL.md'))).toBe(false);
  });

  it('DELETE /api/skills/:id — 400 на ../outside, директория-жертва цела (rmSync не вызван)', async () => {
    const res = await fetch(`${handle.baseUrl}/api/skills/${TRAVERSAL_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    expectOutsideIntact();
  });

  it('двухуровневый traversal ../../ — тоже 400', async () => {
    const res = await fetch(`${handle.baseUrl}/api/skills/${encodeURIComponent('../../etc')}/detail`);
    expect(res.status).toBe(400);
    expectOutsideIntact();
  });
});

describe('валидные id — поведение сохранено', () => {
  it('create → get detail → delete', async () => {
    const created = await fetch(`${handle.baseUrl}/api/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'ok-skill', name: 'OK', description: 'd', body: 'B' }),
    });
    expect(created.status).toBe(200);

    const detail = await fetch(`${handle.baseUrl}/api/skills/ok-skill/detail`);
    expect(detail.status).toBe(200);

    const del = await fetch(`${handle.baseUrl}/api/skills/ok-skill`, { method: 'DELETE' });
    expect(del.status).toBe(200);

    const afterDel = await fetch(`${handle.baseUrl}/api/skills/ok-skill/detail`);
    expect(afterDel.status).toBe(404);
  });

  it('GET detail валидного, но неизвестного id — 404', async () => {
    const res = await fetch(`${handle.baseUrl}/api/skills/no-such-skill/detail`);
    expect(res.status).toBe(404);
  });

  it('PUT неизвестного навыка — 404', async () => {
    const res = await fetch(`${handle.baseUrl}/api/skills/no-such-skill`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'X', body: 'b' }),
    });
    expect(res.status).toBe(404);
  });
});