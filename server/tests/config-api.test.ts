import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createConfigRouter, maskApiKeys, mergeProviders, validateConfigValues, MASKED_API_KEY } from '../src/api/config';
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
// ─── WP-B: валидация значений, authToken, SSRF-проверка url ─────────────────

describe('PUT /api/config — валидация значений (WP-B/M5)', () => {
  let dir: string;
  let configPath: string;
  let handle: { server: Server; baseUrl: string };

  const put = (body: unknown) =>
    fetch(`${handle.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-test-'));
    configPath = writeConfig(dir, { model: 'prov-a/model-x', port: 3000 });
    handle = await startTestApp(configPath);
  });

  afterEach(() => {
    handle.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('port вне 1–65535 / не-целый → 400 с именем поля', async () => {
    for (const bad of [-1, 0, 70000, 3.5, '3000']) {
      const res = await put({ port: bad });
      expect(res.status, `port=${bad}`).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect((body.details as Record<string, string>).port).toBeTruthy();
    }
  });

  it('maxHandoffs/maxRecoveries < 0 или дробные → 400; stallTimeoutMs <= 0 / maxUploadSizeMb <= 0 → 400', async () => {
    for (const bad of [{ maxHandoffs: -1 }, { maxHandoffs: 1.5 }, { maxRecoveries: -2 }, { stallTimeoutMs: 0 }, { stallTimeoutMs: -100 }, { maxUploadSizeMb: 0 }, { maxUploadSizeMb: -5 }]) {
      const res = await put(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('recoveryMode: только enum; мусор → 400 (раньше молча coerce в router_agent)', async () => {
    const res = await put({ recoveryMode: 'magic' });
    expect(res.status).toBe(400);
    const ok = await put({ recoveryMode: 'orchestrator_check' });
    expect(ok.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.recoveryMode).toBe('orchestrator_check');
  });

  it('валидные значения сохраняются в config.json', async () => {
    const res = await put({ port: 4000, maxHandoffs: 3, maxRecoveries: 5, stallTimeoutMs: 60000, maxUploadSizeMb: 25, model: 'p/m' });
    expect(res.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.port).toBe(4000);
    expect(saved.maxHandoffs).toBe(3);
    expect(saved.stallTimeoutMs).toBe(60000);
    expect(saved.maxUploadSizeMb).toBe(25);
    expect(saved.model).toBe('p/m');
  });

  it('несколько ошибок одновременно — все поля в details', async () => {
    const res = await put({ port: -1, stallTimeoutMs: 0 });
    expect(res.status).toBe(400);
    const details = ((await res.json()) as { details: Record<string, string> }).details;
    expect(Object.keys(details).sort()).toEqual(['port', 'stallTimeoutMs']);
  });
});

describe('PUT/GET /api/config — authToken (WP-B/C1)', () => {
  let dir: string;
  let configPath: string;
  let handle: { server: Server; baseUrl: string };

  const put = (body: unknown) =>
    fetch(`${handle.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-test-'));
    configPath = writeConfig(dir, { port: 3000, authToken: 'existing-token-123' });
    handle = await startTestApp(configPath);
  });

  afterEach(() => {
    handle.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('GET маскирует authToken как apiKey', async () => {
    const res = await fetch(`${handle.baseUrl}/api/config`);
    const body = await res.text();
    expect(body).not.toContain('existing-token-123');
    expect(JSON.parse(body).authToken).toBe(MASKED_API_KEY);
  });

  it('PUT с masked "***" сохраняет текущий токен', async () => {
    const res = await put({ authToken: MASKED_API_KEY });
    expect(res.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).authToken).toBe('existing-token-123');
  });

  it('PUT с новым токеном (>=8 символов) сохраняет; короткий → 400', async () => {
    const short = await put({ authToken: 'abc' });
    expect(short.status).toBe(400);
    const ok = await put({ authToken: 'brand-new-token-456' });
    expect(ok.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).authToken).toBe('brand-new-token-456');
  });

  it('PUT с пустой строкой очищает authToken', async () => {
    const res = await put({ authToken: '' });
    expect(res.ok).toBe(true);
    expect('authToken' in JSON.parse(fs.readFileSync(configPath, 'utf8'))).toBe(false);
  });
});

describe('PUT /api/config — SSRF-проверка url провайдеров (WP-B/kling#5)', () => {
  let dir: string;
  let configPath: string;
  let handle: { server: Server; baseUrl: string };

  const put = (body: unknown) =>
    fetch(`${handle.baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-test-'));
    configPath = writeConfig(dir, { port: 3000 });
    handle = await startTestApp(configPath);
  });

  afterEach(() => {
    handle.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('metadata/link-local/private literal → 400 с причиной', async () => {
    for (const url of ['http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/', 'http://192.168.1.1:8080']) {
      const res = await put({ providers: { evil: { url, apiKey: 'x' } } });
      expect(res.status, url).toBe(400);
      const body = await res.json();
      expect(body.message).toContain('evil');
    }
    // конфиг не изменён отклонённым PUT'ом
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).providers).toBeUndefined();
  });

  it('схема не http/https → 400', async () => {
    const res = await put({ providers: { bad: { url: 'ftp://host.example:21', apiKey: 'x' } } });
    expect(res.status).toBe(400);
  });

  it('loopback-провайдер (localhost:44221) проходит и сохраняется', async () => {
    const res = await put({ providers: { 'eac-mac-ai': { url: 'http://localhost:44221', apiKey: 'sk-x' } } });
    expect(res.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.providers['eac-mac-ai'].url).toBe('http://localhost:44221');
  });
});

describe('validateConfigValues (unit)', () => {
  it('пустой body → нет ошибок; граничные значения валидны', () => {
    expect(Object.keys(validateConfigValues({}))).toHaveLength(0);
    expect(Object.keys(validateConfigValues({ port: 1, maxHandoffs: 0, stallTimeoutMs: 1, maxUploadSizeMb: 0.5, recoveryMode: 'router_agent' }))).toHaveLength(0);
  });
});

// ─── WP-R3d (N10): internals 500-ошибок — только в лог, не в тело ответа ──
describe('PUT /api/config — битый config.json (WP-R3d/N10)', () => {
  it('500: generic-сообщение без details.cause со String(e) (internals — только серверный лог)', async () => {
    // configPath указывает на несуществующий файл — readFileSync кинет ENOENT с путём
    const missing = path.join(os.tmpdir(), `cfg-missing-${process.pid}-${Date.now()}`, 'config.json');
    const handle = await startTestApp(missing);
    try {
      const res = await fetch(`${handle.baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'prov-a/m' }),
      });
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.code).toBe('INTERNAL_ERROR');
      expect(body.message).toContain('config.json');
      // internals раньше утекали в details.cause: ни пути, ни errno, ни cause
      expect(body.details).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('ENOENT');
      expect(JSON.stringify(body)).not.toContain(missing);
    } finally {
      handle.server.close();
    }
  });
});
