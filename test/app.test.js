import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';

const quiet = { info() {}, warn() {}, error() {} };
const PNG = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#ff6a3d' } }).png().toBuffer();

/** 假的生图接口：bad.test 永远 500，good.test 返回一张 PNG；记下每次请求 */
function fakeImageFetch(calls) {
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

async function startApp(env, fetchImpl) {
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

function client(base) {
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

async function waitFor(c, id) {
  for (let i = 0; i < 100; i += 1) {
    const r = await c.post('/api/generations/status', { ids: [id] });
    const g = r.data.items[0];
    if (g && (g.status === 'done' || g.status === 'failed')) return g;
    await new Promise((res) => setTimeout(res, 30));
  }
  throw new Error('任务没结束');
}

function addProvider(db, baseUrl, models) {
  db.prepare("INSERT INTO providers (name, base_url, api_key, models, created_at, updated_at) VALUES (?, ?, 'k', ?, '', '')")
    .run(baseUrl, baseUrl, models);
}

test('并发批次逐张轮换接口和模型，下一批接着轮换', async (t) => {
  const calls = [];
  const app = await startApp({}, fakeImageFetch(calls));
  t.after(() => app.close());
  addProvider(app.db, 'https://good.test/a', 'a1,a2');
  addProvider(app.db, 'https://good.test/b', 'b1');
  addProvider(app.db, 'https://good.test/c', 'c1');
  const c = client(app.base);
  await c.login('round-robin@x.test');
  for (const count of [4, 2]) {
    const r = await c.post('/api/generations', { prompt: '山间日出', count });
    assert.equal(r.status, 201);
    const done = await Promise.all(r.data.items.map(({ id }) => waitFor(c, id)));
    assert.ok(done.every((item) => item.status === 'done'));
  }
  assert.deepEqual(calls.map(({ body }) => JSON.parse(body).model), ['a1', 'b1', 'c1', 'a2', 'b1', 'c1']);
});

test('限制为一次尝试时，首张失败退款，下一张从另一个接口开始', async (t) => {
  const calls = [];
  const app = await startApp({}, fakeImageFetch(calls));
  t.after(() => app.close());
  addProvider(app.db, 'https://bad.test/v1', 'a1,a2');
  addProvider(app.db, 'https://good.test/v1', 'b1');
  const admin = client(app.base);
  await admin.login('admin@x.test');
  const { limits } = (await admin.get('/api/admin/settings')).data;
  const result = await admin.req('PUT', '/api/admin/settings', { limits: { ...limits, maxAttempts: 1 } });
  assert.equal(result.status, 200);
  const submit = async () => {
    const r = await admin.post('/api/generations', { prompt: '星空' });
    assert.equal(r.status, 201);
    return waitFor(admin, r.data.items[0].id);
  };
  assert.equal((await submit()).refunded, true);
  assert.equal((await submit()).status, 'done');
  assert.deepEqual(calls.map(({ body }) => JSON.parse(body).model), ['a1', 'b1']);
});

describe('本地钱包模式', () => {
  let t;
  const calls = [];
  before(async () => {
    t = await startApp({}, fakeImageFetch(calls));
    addProvider(t.db, 'https://bad.test/v1', 'm1');
    addProvider(t.db, 'https://good.test/v1', 'img-1');
  });
  after(() => t.close());

  test('失败的接口自动换下一个，出图后扣 2 积分、生成三种尺寸', async () => {
    const c = client(t.base);
    await c.login('a@x.test');
    const r = await c.post('/api/generations', { prompt: '一只猫', styleId: 'photo', ratio: '3:4', count: 1 });
    assert.equal(r.status, 201);
    assert.equal(r.data.balance, 48);
    const g = await waitFor(c, r.data.items[0].id);
    assert.equal(g.status, 'done');
    assert.equal(g.width, 64);
    const attempts = t.db.prepare('SELECT provider, ok FROM attempts WHERE generation_id = ? ORDER BY id').all(g.id);
    assert.deepEqual(attempts.map((a) => [a.provider, a.ok]), [['bad.test', 0], ['good.test', 1]]);
    const sent = JSON.parse(calls.find((x) => x.url.startsWith('https://good.test')).body);
    assert.equal(sent.size, '1536x2048');
    assert.match(sent.prompt, /^一只猫\n\nPhotorealistic/);
    assert.match(sent.prompt, /fictional adults/);
    for (const v of ['t', 'p', 'o']) assert.equal((await c.get(`/img/${g.id}/${v}`)).status, 200);
  });

  test('私有作品别人看不到，公开后进广场，管理员隐藏后撤下', async () => {
    const owner = client(t.base);
    await owner.login('b@x.test');
    const r = await owner.post('/api/generations', { prompt: '海边日落', count: 1 });
    const g = await waitFor(owner, r.data.items[0].id);
    const anon = client(t.base);
    assert.equal((await anon.get(`/img/${g.id}/t`)).status, 404);
    assert.equal((await owner.req('PATCH', `/api/generations/${g.id}`, { isPublic: true })).status, 200);
    assert.equal((await anon.get(`/img/${g.id}/t`)).status, 200);
    assert.ok((await anon.get('/api/gallery')).data.items.some((x) => x.id === g.id));
    assert.equal((await anon.post(`/api/gallery/${g.id}/like`)).status, 401);
    assert.deepEqual((await owner.post(`/api/gallery/${g.id}/like`)).data, { liked: true, likes: 1 });

    const admin = client(t.base);
    await admin.login('admin@x.test');
    assert.equal((await admin.req('PATCH', `/api/admin/generations/${g.id}`, { hidden: true })).status, 200);
    assert.equal((await anon.get(`/img/${g.id}/t`)).status, 404);
    assert.ok(!(await anon.get('/api/gallery')).data.items.some((x) => x.id === g.id));
    assert.equal((await owner.get(`/img/${g.id}/t`)).status, 200);
  });

  test('积分不够返回 402，不留下任务', async () => {
    const c = client(t.base);
    await c.login('poor@x.test');
    const before = t.db.prepare('SELECT COUNT(*) AS n FROM generations').get().n;
    t.db.prepare("UPDATE users SET balance = 3 WHERE email = 'poor@x.test'").run();
    const r = await c.post('/api/generations', { prompt: '两张图', count: 2 });
    assert.equal(r.status, 402);
    assert.equal(r.data.error.code, 'INSUFFICIENT_POINTS');
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM generations').get().n, before);
    assert.equal(t.db.prepare("SELECT balance FROM users WHERE email = 'poor@x.test'").get().balance, 3);
  });

  test('改图：上传参考图走 /images/edits，按改图价格扣费', async () => {
    const c = client(t.base);
    await c.login('edit@x.test');
    const up = await c.req('POST', '/api/uploads', PNG, { 'content-type': 'image/png' });
    assert.equal(up.status, 200);
    const r = await c.post('/api/generations', { prompt: '换成蓝色', refIds: [up.data.id] });
    assert.equal(r.data.balance, 47);
    const g = await waitFor(c, r.data.items[0].id);
    assert.equal(g.status, 'done');
    assert.ok(calls.some((x) => x.url === 'https://good.test/v1/images/edits'));
    const other = client(t.base);
    await other.login('other@x.test');
    assert.equal((await other.post('/api/generations', { prompt: 'x', refIds: [up.data.id] })).status, 400);
  });

  test('普通用户进不了后台；跨站请求被拒', async () => {
    const c = client(t.base);
    await c.login('c@x.test');
    assert.equal((await c.get('/api/admin/overview')).status, 403);
    assert.equal((await c.post('/api/admin/providers/models', { baseUrl: 'https://good.test/v1', apiKey: 'k' })).status, 403);
    assert.equal((await c.req('POST', '/api/generations', { prompt: 'x' }, { origin: 'https://evil.test' })).status, 403);

    const admin = client(t.base);
    await admin.login('admin@x.test');
    const lookup = await admin.post('/api/admin/providers/models', { baseUrl: 'https://good.test/v1', apiKey: 'k' });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.data.ok, true);
    assert.deepEqual(lookup.data.models, ['img-1']);
    assert.deepEqual(lookup.data.imageModels, ['img-1']);

    // 静态文件支持 ETag / 304
    const first = await fetch(`${t.base}/admin`);
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const second = await fetch(`${t.base}/admin`, { headers: { 'if-none-match': etag } });
    assert.equal(second.status, 304);
  });
});

describe('全部接口失败', () => {
  let t;
  before(async () => {
    t = await startApp({}, fakeImageFetch([]));
    addProvider(t.db, 'https://bad.test/v1', 'm1,m2');
    addProvider(t.db, 'https://unsafe.test/v1', 'm3');
  });
  after(() => t.close());

  test('失败后退费，错误提示翻成中文', async () => {
    const c = client(t.base);
    await c.login('d@x.test');
    const r = await c.post('/api/generations', { prompt: 'x', count: 2 });
    assert.equal(r.data.balance, 46);
    const g = await waitFor(c, r.data.items[0].id);
    const second = await waitFor(c, r.data.items[1].id);
    assert.equal(g.status, 'failed');
    assert.match(g.error, /安全审核/);
    assert.equal(second.error, g.error);
    assert.equal(second.refunded, true);
    assert.equal(g.refunded, true);
    assert.equal(t.db.prepare("SELECT balance FROM users WHERE email = 'd@x.test'").get().balance, 50);

    // 我的作品支持搜索筛选与一键清理失败记录
    const beforeMine = (await c.get('/api/generations')).data;
    assert.equal(beforeMine.counts.failed, 2);
    const searched = (await c.get('/api/generations?q=不存在的词')).data;
    assert.equal(searched.items.length, 0);
    assert.equal(searched.counts.failed, 2);

    const cleared = await c.req('DELETE', '/api/generations/failed');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.removed, 2);
    const afterMine = (await c.get('/api/generations')).data;
    assert.equal(afterMine.items.length, 0);
    assert.equal(afterMine.counts.failed, 0);
  });
});

describe('通行证模式', () => {
  let t;
  const passCalls = [];
  let passBalance = 5;
  before(async () => {
    const images = fakeImageFetch([]);
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (!u.startsWith('https://pass.test')) return images(url, init);
      const body = init.body ? JSON.parse(init.body) : {};
      passCalls.push({ path: new URL(u).pathname, body, auth: init.headers.authorization });
      const path = new URL(u).pathname;
      if (path === '/oauth/token') return Response.json({ user: { id: 77, email: 'p@x.test', displayName: '小P' }, balance: passBalance });
      if (path === '/api/apps/v1/wallet/consume') {
        if (passBalance < body.amount) return Response.json({ error: { code: 'INSUFFICIENT_POINTS', message: '余额不足', balance: passBalance, need: body.amount } }, { status: 402 });
        passBalance -= body.amount;
        return Response.json({ balance: passBalance });
      }
      if (path === '/api/apps/v1/wallet/refund') return Response.json({ balance: passBalance });
      if (path.startsWith('/api/apps/v1/users/')) return Response.json({ user: { id: 77 }, balance: passBalance });
      return Response.json({ error: { message: 'no' } }, { status: 404 });
    };
    t = await startApp({ PASS_URL: 'https://pass.test', PASS_CLIENT_ID: 'image', PASS_CLIENT_SECRET: 's3cret' }, fetchImpl);
    addProvider(t.db, 'https://good.test/v1', 'img-1');
  });
  after(() => t.close());

  test('单点登录换用户，扣费走通行证且 idemKey 是任务 ID', async () => {
    assert.equal((await client(t.base).post('/auth/dev', { email: 'x@x.test' })).status, 404);
    const login = await fetch(`${t.base}/auth/login?return=/explore`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    const to = new URL(login.headers.get('location'));
    assert.equal(to.origin + to.pathname, 'https://pass.test/oauth/authorize');
    const state = to.searchParams.get('state');
    const stateCookie = login.headers.getSetCookie()[0].split(';')[0];
    const cb = await fetch(`${t.base}/auth/callback?code=abc&state=${state}`, { redirect: 'manual', headers: { cookie: stateCookie } });
    assert.equal(cb.headers.get('location'), '/explore');
    const session = cb.headers.getSetCookie().find((c) => c.startsWith('xy_session=')).split(';')[0];

    const c = client(t.base);
    const me = await c.req('GET', '/api/me', undefined, { cookie: session });
    assert.equal(me.data.user.email, 'p@x.test');
    assert.equal(me.data.user.balance, 5);
    const r = await c.req('POST', '/api/generations', { prompt: 'x' }, { cookie: session });
    assert.equal(r.status, 201);
    assert.equal(r.data.balance, 3);
    const consume = passCalls.find((x) => x.path === '/api/apps/v1/wallet/consume');
    assert.equal(consume.body.userId, 77);
    assert.equal(consume.body.idemKey, `gen:${r.data.items[0].id}`);
    assert.equal(consume.auth, `Basic ${Buffer.from('image:s3cret').toString('base64')}`);

    const poor = await c.req('POST', '/api/generations', { prompt: 'x', count: 2 }, { cookie: session });
    assert.equal(poor.status, 402);
    // 等任务跑完再关库
    for (let i = 0; i < 100 && t.db.prepare("SELECT COUNT(*) AS n FROM generations WHERE status IN ('queued','running')").get().n; i += 1) {
      await new Promise((res) => setTimeout(res, 30));
    }
  });

  test('/api/me 不阻塞在远程通行证查询，/api/me/balance 复用在途请求返回最新余额', async (t2) => {
    let remoteGetUserCalls = 0;
    let slowBalance = 88;
    const fetchImpl = async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/oauth/token') return Response.json({ user: { id: 88, email: 'slow@x.test', displayName: '慢查' }, balance: 10 });
      if (path === '/api/apps/v1/users/88') {
        remoteGetUserCalls += 1;
        await new Promise((res) => setTimeout(res, 220));
        return Response.json({ user: { id: 88 }, balance: slowBalance });
      }
      return Response.json({ error: { message: 'no' } }, { status: 404 });
    };
    const app = await startApp({ PASS_URL: 'https://pass.test', PASS_CLIENT_ID: 'image', PASS_CLIENT_SECRET: 's3cret' }, fetchImpl);
    t2.after(() => app.close());

    const login = await fetch(`${app.base}/auth/login?return=/`, { redirect: 'manual' });
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    const stateCookie = login.headers.getSetCookie()[0].split(';')[0];
    const cb = await fetch(`${app.base}/auth/callback?code=abc&state=${state}`, { redirect: 'manual', headers: { cookie: stateCookie } });
    const session = cb.headers.getSetCookie().find((c) => c.startsWith('xy_session=')).split(';')[0];

    const c = client(app.base);
    const t0 = Date.now();
    const me = await c.req('GET', '/api/me', undefined, { cookie: session });
    const elapsed = Date.now() - t0;
    assert.equal(me.status, 200);
    assert.equal(me.data.user.balance, 10);
    assert.equal(me.data.balanceStale, true);
    assert.ok(elapsed < 150, `/api/me 应立即返回缓存余额，实际耗时 ${elapsed}ms`);

    const bal = await c.req('GET', '/api/me/balance', undefined, { cookie: session });
    assert.equal(bal.status, 200);
    assert.equal(bal.data.balance, 88);
    assert.equal(remoteGetUserCalls, 1);

    // 30 秒缓存期内再次访问 /api/me 不再标记 stale，也不重复请求通行证
    const me2 = await c.req('GET', '/api/me', undefined, { cookie: session });
    assert.equal(me2.data.user.balance, 88);
    assert.equal(me2.data.balanceStale, false);
    assert.equal(remoteGetUserCalls, 1);
  });
});
