/**
 * WP-A: AgentRegistry.delete — валидация id до rmSync(recursive) (триггерится
 * LLM-тулом makeDeleteAgentTool); PUT /api/agents/:id — merge-семантика
 * частичного апдейта + JSON-ошибка вместо HTML 500 при fs-throw.
 * Паттерн как в plans-api.test.ts: express + реальный AgentRegistry поверх tmpdir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAgentsRouter } from '../src/api/agents';
import { AgentRegistry } from '../src/registry';

let rootDir: string;
let agentsDir: string;
let registry: AgentRegistry;
let handle: { server: Server; baseUrl: string };

/** Соседняя директория agentsDir — жертва для проверки «ФС не тронута». */
const EVIL_DIR = 'evil';

async function startTestApp(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use(createAgentsRouter(registry, agentsDir, () => {}));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function seedEvilDir() {
  fs.mkdirSync(path.join(rootDir, EVIL_DIR), { recursive: true });
  fs.writeFileSync(path.join(rootDir, EVIL_DIR, 'marker.txt'), 'do-not-touch');
}

function expectEvilIntact() {
  expect(fs.existsSync(path.join(rootDir, EVIL_DIR, 'marker.txt'))).toBe(true);
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-api-test-'));
  agentsDir = path.join(rootDir, 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  registry = new AgentRegistry(agentsDir);
  handle = await startTestApp();
});

afterEach(() => {
  handle.server.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('AgentRegistry.delete — валидация id (до rmSync)', () => {
  it('traversal id → ошибка, соседняя директория цела', () => {
    seedEvilDir();
    expect(() => registry.delete('../evil')).toThrow(/Некорректный ID агента/);
    expectEvilIntact();
  });

  it('id со слэшем / точками → ошибка', () => {
    seedEvilDir();
    expect(() => registry.delete('a/b')).toThrow(/Некорректный ID агента/);
    expect(() => registry.delete('.')).toThrow(/Некорректный ID агента/);
    expect(() => registry.delete('..')).toThrow(/Некорректный ID агента/);
    expectEvilIntact();
  });

  it('пустой id → ошибка', () => {
    expect(() => registry.delete('')).toThrow(/Некорректный ID агента/);
  });

  it('системный агент по-прежнему защищён', () => {
    expect(() => registry.delete('orchestrator')).toThrow(/системным/);
  });

  it('валидный id удаляет агента', () => {
    registry.create({ name: 'doomed', description: '', systemPrompt: 'P' });
    expect(registry.get('doomed')).toBeTruthy();
    registry.delete('doomed');
    expect(registry.get('doomed')).toBeUndefined();
    expect(fs.existsSync(path.join(agentsDir, 'doomed'))).toBe(false);
  });

  it('PUT /api/agents/:id с traversal id → 404, ФС не тронута', async () => {
    seedEvilDir();
    const res = await fetch(`${handle.baseUrl}/api/agents/${encodeURIComponent('../evil')}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'x' }),
    });
    expect(res.status).toBe(404);
    expectEvilIntact();
  });
});

describe('PUT /api/agents/:id — merge-семантика частичного апдейта', () => {
  /** Агент со всеми полями config.json + неизвестный ключ. */
  function seedAgent() {
    registry.create({
      name: 'merge-test',
      description: 'old desc',
      systemPrompt: 'PROMPT V1',
      rules: [{ name: 'r1', content: 'RULE' }],
    });
    const cfgPath = path.join(agentsDir, 'merge-test', 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          name: 'merge-test',
          description: 'old desc',
          model: 'prov/model-x',
          thinkingLevel: 'high',
          disabledTools: ['read'],
          forgetSessionAfterStep: true,
          unknownKey: { keep: true },
        },
        null,
        2,
      ),
    );
    return cfgPath;
  }

  async function put(body: unknown) {
    const res = await fetch(`${handle.baseUrl}/api/agents/merge-test`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res;
  }

  async function detail() {
    const res = await fetch(`${handle.baseUrl}/api/agents/merge-test/detail`);
    expect(res.status).toBe(200);
    return res.json();
  }

  it('частичный апдейт {description} сохраняет disabledTools/model/thinkingLevel/unknown-ключи/AGENT.md/rules', async () => {
    seedAgent();
    const res = await put({ description: 'new desc' });
    expect(res.status).toBe(200);

    const d = await detail();
    expect(d.name).toBe('merge-test');
    expect(d.description).toBe('new desc');
    expect(d.disabledTools).toEqual(['read']);
    expect(d.model).toBe('prov/model-x');
    expect(d.thinkingLevel).toBe('high');
    expect(d.forgetSessionAfterStep).toBe(true);
    expect(d.systemPrompt).toBe('PROMPT V1');
    expect(d.rules).toHaveLength(1);

    // Неизвестный ключ пережил перезапись config.json
    const cfg = JSON.parse(fs.readFileSync(path.join(agentsDir, 'merge-test', 'config.json'), 'utf8'));
    expect(cfg.unknownKey).toEqual({ keep: true });
  });

  it('пустое тело {} ничего не затирает', async () => {
    seedAgent();
    const res = await put({});
    expect(res.status).toBe(200);

    const d = await detail();
    expect(d.description).toBe('old desc');
    expect(d.model).toBe('prov/model-x');
    expect(d.systemPrompt).toBe('PROMPT V1');
    expect(d.disabledTools).toEqual(['read']);
  });

  it('disabledTools дедуплицируются при явной передаче', async () => {
    seedAgent();
    const res = await put({ disabledTools: ['a', 'b', 'a'] });
    expect(res.status).toBe(200);
    const d = await detail();
    expect(d.disabledTools).toEqual(['a', 'b']);
  });

  it('model: null явно сбрасывает модель; undefined — сохраняет', async () => {
    seedAgent();
    await put({ model: null });
    let d = await detail();
    expect(d.model).toBeNull();
    let cfg = JSON.parse(fs.readFileSync(path.join(agentsDir, 'merge-test', 'config.json'), 'utf8'));
    expect(cfg.model).toBeUndefined();

    // Второй апдейт без model — thinkingLevel и остальное живо
    await put({ thinkingLevel: 'low' });
    d = await detail();
    expect(d.model).toBeNull();
    expect(d.thinkingLevel).toBe('low');
    expect(d.disabledTools).toEqual(['read']);
  });

  it('fs-throw (AGENT.md — директория) → JSON 500, а не HTML', async () => {
    registry.create({ name: 'fs-fail', description: '', systemPrompt: 'P' });
    const agentMd = path.join(agentsDir, 'fs-fail', 'AGENT.md');
    fs.rmSync(agentMd);
    fs.mkdirSync(agentMd); // writeFileSync сюда кинет EISDIR

    const res = await fetch(`${handle.baseUrl}/api/agents/fs-fail`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'x' }),
    });
    expect(res.status).toBe(500);
    // Раньше здесь был HTML 500 от Express-default; теперь — нормализованный JSON.
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(typeof body.message).toBe('string');
    expect(body.message.length).toBeGreaterThan(0);
  });
});