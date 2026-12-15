import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createConfigRouter, maskApiKeys, mergeProviders, MASKED_API_KEY } from '../src/api/config';
import { resolveBindHost, DEFAULT_BIND_HOST } from '../src/bind-host';
import type { AgentRunner } from '../src/runner';

const SECRET_A = 'sk-super-secret-provider-a';
const SECRET_B = 'sk-another-secret-key-b';

function writeConfig(dir: string, cfg: unknown): string {
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  return p;
}

async function startTestApp(configPath: string): Promise<{ server: Server; baseUrl: string }> {
  const runnerStub = { updateSystemConfig: () => {} } as unknown as AgentRunner;
  const modelsCache: Record<string, { models: string[]; fetchedAt: number }> = {};
  const app = express();
  app.use(express.json());
  app.use(createConfigRouter(runnerStub, configPath, modelsCache, () => {}));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('GET /api/config — маскирование apiKey', () => {
  let dir: string;
  let configPath: string;
  let handle: { server: Server; baseUrl: string };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-test-'));
    configPath = writeConfig(dir, {
      model: 'prov-a/model-x',
      port: 3000,
      providers: {
        'prov-a': { url: 'http://a.local:1111', apiKey: SECRET_A },
        'prov-b': { url: 'http://b.local:2222', apiKey: SECRET_B },
        'prov-empty': { url: 'http://c.local:3333', apiKey: '' },
      },
      apiKeys: { 'legacy-prov': 'sk-legacy-secret' },
    });
    handle = await startTestApp(configPath);
  });

  afterEach(() => {
    handle.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('не содержит реальных apiKey (ни providers.*, ни legacy apiKeys)', async () => {
    const res = await fetch(`${handle.baseUrl}/api/config`);
    const body = await res.text();
    expect(res.ok).toBe(true);
    expect(body).not.toContain(SECRET_A);
    expect(body).not.toContain(SECRET_B);
    expect(body).not.toContain('sk-legacy-secret');
    const data = JSON.parse(body);
    expect(data.providers['prov-a'].apiKey).toBe(MASKED_API_KEY);
    expect(data.providers['prov-b'].apiKey).toBe(MASKED_API_KEY);
    expect(data.providers['prov-empty'].apiKey).toBe('');
    expect(data.apiKeys['legacy-prov']).toBe(MASKED_API_KEY);
    // остальные поля не задеты
    expect(data.model).toBe('prov-a/model-x');
    expect(data.port).toBe(3000);
    expect(data.providers['prov-a'].url).toBe('http://a.local:1111');
  });

  it('PUT с masked "***" сохраняет прежний ключ', async () => {
    const res = await fetch(`${handle.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'prov-a/model-x',
        providers: {
          'prov-a': { url: 'http://a.local:1111', apiKey: MASKED_API_KEY },
          'prov-b': { url: 'http://b.local:2222', apiKey: '' },
        },
      }),
    });
    expect(res.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.providers['prov-a'].apiKey).toBe(SECRET_A);
    expect(saved.providers['prov-b'].apiKey).toBe(SECRET_B);
  });

  it('PUT с новым ключом заменяет старый', async () => {
    const res = await fetch(`${handle.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providers: {
          'prov-a': { url: 'http://a.local:1111', apiKey: 'sk-brand-new-key' },
        },
      }),
    });
    expect(res.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.providers['prov-a'].apiKey).toBe('sk-brand-new-key');
  });

  it('PUT для нового провайдера с пустым ключом не пишет маркер "***"', async () => {
    const res = await fetch(`${handle.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providers: {
          'prov-new': { url: 'http://new.local:4444', apiKey: MASKED_API_KEY },
        },
      }),
    });
    expect(res.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.providers['prov-new'].apiKey).toBe('');
  });
});

describe('maskApiKeys / mergeProviders (unit)', () => {
  it('maskApiKeys не мутирует исходный объект', () => {
    const src = { providers: { p: { url: 'u', apiKey: 'real' } }, apiKeys: { l: 'real2' } };
    const masked = maskApiKeys(src as Record<string, unknown>);
    expect((src.providers.p as { apiKey: string }).apiKey).toBe('real');
    expect((masked.providers as Record<string, { apiKey: string }>).p.apiKey).toBe(MASKED_API_KEY);
  });

  it('mergeProviders сохраняет существующий ключ при masked/пустом и заменяет при новом', () => {
    const existing = { p1: { url: 'u1', apiKey: 'secret' } };
    const merged = mergeProviders(
      {
        p1: { url: 'u1', apiKey: MASKED_API_KEY },
        p2: { url: 'u2', apiKey: '' },
        p3: { url: 'u3', apiKey: 'fresh' },
      },
      existing,
    );
    expect(merged.p1.apiKey).toBe('secret');
    expect(merged.p2.apiKey).toBe(''); // нет existing — остаётся пустым, не маркером
    expect(merged.p3.apiKey).toBe('fresh');
  });
});

describe('resolveBindHost — host из config.json', () => {
  it('по умолчанию 127.0.0.1', () => {
    expect(resolveBindHost({})).toBe(DEFAULT_BIND_HOST);
    expect(resolveBindHost({ host: '' })).toBe(DEFAULT_BIND_HOST);
    expect(resolveBindHost({ host: '   ' })).toBe(DEFAULT_BIND_HOST);
    expect(resolveBindHost({ host: 42 })).toBe(DEFAULT_BIND_HOST);
  });

  it('явный host применяется (например 0.0.0.0 для LAN)', () => {
    expect(resolveBindHost({ host: '0.0.0.0' })).toBe('0.0.0.0');
    expect(resolveBindHost({ host: ' 192.168.1.5 ' })).toBe('192.168.1.5');
  });
});