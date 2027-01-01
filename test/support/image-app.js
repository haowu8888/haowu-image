import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../../src/config.js';
import { openDatabase } from '../../src/db/connection.js';
import { migrate } from '../../src/db/migrate.js';
import { createApp } from '../../src/app.js';

const quiet = { info() {}, warn() {}, error() {} };
export const PNG = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#ff6a3d' } }).png().toBuffer();

/** 假的生图接口：bad.test 永远 500，good.test 返回一张 PNG；记下每次请求 */
export function fakeImageFetch(calls) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, body: init.body });
    if (u.startsWith('https://bad.test')) return new Response('{"error":{"message":"upstream busy"}}', { status: 500 });
    if (u.startsWith('https://unsafe.test')) return new Response('{"error":{"message":"rejected by safety system"}}', { status: 400 });
    if (u.startsWith('https://good.test') && u.endsWith('/models')) return Response.json({ data: [{ id: 'img-1' }] });
    if (u.startsWith('https://good.test')) return Response.json({ data: [{ b64_json: PNG.toString('base64') }] });
    throw new Error(`unexpected fetch ${u}`);
  };
}

export async function startApp(env, fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'xy-test-'));
  const config = loadConfig({ PORT: '3999', DATA_DIR: dir, ADMIN_EMAILS: 'admin@x.test', ...env });
  const db = openDatabase(':memory:');
  migrate(db);
  const app = createApp({ db, config, fetchImpl, log: quiet });
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  config.appOrigin = base;
  app.start();
  return {
    db, app, base, config,
    async close() {
      app.stop();
      await new Promise((r) => server.close(r));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

export function client(base) {
  let cookie = '';
  async function req(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers: { origin: base, cookie, ...(body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body)
    });
    for (const c of res.headers.getSetCookie()) if (c.startsWith('xy_session=')) cookie = c.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, data: type.includes('json') ? await res.json() : await res.arrayBuffer() };
  }
  return {
    req,
    get: (p) => req('GET', p),
    post: (p, b) => req('POST', p, b ?? {}),
    async login(email) {
      const r = await req('POST', '/auth/dev', { email });
      assert.equal(r.status, 200);
    }
  };
}

export async function waitFor(c, id) {
  for (let i = 0; i < 100; i += 1) {
    const r = await c.post('/api/generations/status', { ids: [id] });
    const g = r.data.items[0];
    if (g && (g.status === 'done' || g.status === 'failed')) return g;
    await new Promise((res) => setTimeout(res, 30));
  }
  throw new Error('任务没结束');
}

export function addProvider(db, baseUrl, models) {
  db.prepare("INSERT INTO providers (name, base_url, api_key, models, created_at, updated_at) VALUES (?, ?, 'k', ?, '', '')")
    .run(baseUrl, baseUrl, models);
}
