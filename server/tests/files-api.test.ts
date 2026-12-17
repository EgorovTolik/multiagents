/**
 * WP-D/H2: api/files.ts — SVG → attachment (stored XSS), symlink-escape
 * containment через realpath, `\` в именах превью. Паттерн как в plans-api.test.ts:
 * express + http-server поверх tmpdir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createFilesRouter } from '../src/api/files';
import type { ContextStore } from '../src/context-store';

const VALID_CTX = 'aabbccdd';

let rootDir: string;
let contextsDir: string;
let archivesDir: string;
let handle: { server: Server; baseUrl: string };

async function startTestApp(): Promise<{ server: Server; baseUrl: string }> {
  // store не используется маршрутами этого роутера (только dirSizeAsync)
  const app = express();
  app.use(createFilesRouter({} as ContextStore, rootDir, contextsDir, archivesDir));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-api-test-'));
  contextsDir = path.join(rootDir, 'contexts');
  archivesDir = path.join(rootDir, 'archives');
  fs.mkdirSync(contextsDir, { recursive: true });
  fs.mkdirSync(archivesDir, { recursive: true });
  fs.mkdirSync(path.join(contextsDir, VALID_CTX), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'previews'), { recursive: true });
  handle = await startTestApp();
});

afterEach(() => {
  handle.server.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('WP-D: SVG отдаётся attachment (stored XSS) — маршрут превью', () => {
  it('.svg → Content-Disposition: attachment + nosniff + CSP default-src none', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>';
    fs.writeFileSync(path.join(rootDir, 'previews', 'img.svg'), svg);

    const res = await fetch(`${handle.baseUrl}/api/previews/img.svg`);
    expect(res.status).toBe(200);
    const cd = res.headers.get('content-disposition') ?? '';
    expect(cd).toMatch(/^attachment/);
    expect(cd).toContain('img.svg');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
    // Тело — сам SVG (скачивается, не рендерится браузером inline)
    expect(await res.text()).toBe(svg);
  });

  it('raster остаётся inline (превью в чате не ломается)', async () => {
    fs.writeFileSync(path.join(rootDir, 'previews', 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const res = await fetch(`${handle.baseUrl}/api/previews/shot.png`);
    expect(res.status).toBe(200);
    // png — из imageExts → без attachment-заголовка (inline-view)
    expect(res.headers.get('content-disposition')).toBeNull();
  });
});

describe('WP-D: /api/files — download всегда attachment', () => {
  it('.svg из контекста скачивается, не инлайнится', async () => {
    fs.writeFileSync(path.join(contextsDir, VALID_CTX, 'img.svg'), '<svg/>');
    const res = await fetch(`${handle.baseUrl}/api/files?ctx=${VALID_CTX}&path=img.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition') ?? '').toMatch(/^attachment/);
  });
});

describe('WP-D: symlink escape containment', () => {
  it('симлинк внутри контекста наружу → 404', async () => {
    // Жертва вне contextsDir
    const secret = path.join(rootDir, 'secret.txt');
    fs.writeFileSync(secret, 'TOP SECRET');
    // Симлинк внутри ctxDir на внешнюю цель
    fs.symlinkSync(secret, path.join(contextsDir, VALID_CTX, 'leak.txt'));

    const res = await fetch(`${handle.baseUrl}/api/files?ctx=${VALID_CTX}&path=leak.txt`);
    expect(res.status).toBe(404);
  });

  it('обычный файл внутри контекста по-прежнему скачивается', async () => {
    fs.writeFileSync(path.join(contextsDir, VALID_CTX, 'ok.txt'), 'data');
    const res = await fetch(`${handle.baseUrl}/api/files?ctx=${VALID_CTX}&path=ok.txt`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data');
  });
});

describe('WP-D: имена превью', () => {
  it('имя с \\ → 400', async () => {
    const res = await fetch(`${handle.baseUrl}/api/previews/${encodeURIComponent('..\\secret')}`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('имя с .. → 400; с / → 400', async () => {
    expect((await fetch(`${handle.baseUrl}/api/previews/${encodeURIComponent('../x')}`)).status).toBe(400);
    // %2F декодируется в :name — тоже должно отклоняться
    expect((await fetch(`${handle.baseUrl}/api/previews/a%2Fb`)).status).toBe(400);
  });

  it('симлинк превью наружу → 404 (realpath-guard)', async () => {
    const secret = path.join(rootDir, 'p-secret.txt');
    fs.writeFileSync(secret, 'TOP SECRET');
    fs.symlinkSync(secret, path.join(rootDir, 'previews', 'leak.png'));

    const res = await fetch(`${handle.baseUrl}/api/previews/leak.png`);
    expect(res.status).toBe(404);
  });

  it('валидное превью отдаётся', async () => {
    fs.writeFileSync(path.join(rootDir, 'previews', 'ok.png'), Buffer.from([0x89, 0x50]));
    const res = await fetch(`${handle.baseUrl}/api/previews/ok.png`);
    expect(res.status).toBe(200);
  });
});