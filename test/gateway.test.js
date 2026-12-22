import { test } from 'node:test';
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
const PORTRAIT_PNG = await sharp({ create: { width: 64, height: 96, channels: 3, background: '#3366ff' } }).png().toBuffer();
const LANDSCAPE_PNG = await sharp({ create: { width: 96, height: 64, channels: 3, background: '#ff6633' } }).png().toBuffer();
const REF_JPG = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#22aa66' } }).jpeg().toBuffer();

async function startGatewayApp(env, fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'xy-gw-'));
  const config = loadConfig({ PORT: '3998', DATA_DIR: dir, ADMIN_EMAILS: 'admin@x.test', ...env });
  const db = openDatabase(':memory:');
  migrate(db);
  const app = createApp({ db, config, fetchImpl, log: quiet });
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  config.appOrigin = base;
  app.start();
  return {
    db, base,
    async close() {
      app.stop();
      await new Promise((r) => server.close(r));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function addProvider(db, baseUrl, models, { supportsEdit = 1, sort = 0 } = {}) {
  db.prepare(`
    INSERT INTO providers (name, base_url, api_key, models, supports_edit, sort, created_at, updated_at)
    VALUES (?, ?, 'k', ?, ?, ?, '', '')
  `).run(baseUrl, baseUrl, models, supportsEdit, sort);
}

test('未配置密钥返回 503，错误密钥返回 401，正确密钥放行', async (t) => {
  const app = await startGatewayApp({}, async () => Response.json({ data: [{ b64_json: PORTRAIT_PNG.toString('base64') }] }));
  t.after(() => app.close());
  addProvider(app.db, 'https://good.test/v1', 'm1');

  const r503 = await fetch(`${app.base}/v1/models`);
  assert.equal(r503.status, 503);
  assert.equal((await r503.json()).error.code, 'GATEWAY_NOT_CONFIGURED');

  // 通过管理后台配置密钥
  const login = await fetch(`${app.base}/auth/dev`, {
    method: 'POST',
    headers: { origin: app.base, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@x.test' })
  });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('xy_session=')).split(';')[0];
  const saved = await fetch(`${app.base}/api/admin/settings`, {
    method: 'PUT',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ gateway: { apiKey: 'xy-gw-secret-key-1234' } })
  });
  assert.equal(saved.status, 200);
  const savedData = await saved.json();
  assert.equal(savedData.gateway.hasKey, true);
  assert.ok(!savedData.gateway.apiKey.includes('secret'));

  const r401 = await fetch(`${app.base}/v1/models`, { headers: { authorization: 'Bearer wrong-key' } });
  assert.equal(r401.status, 401);

  const r200 = await fetch(`${app.base}/v1/models`, { headers: { authorization: 'Bearer xy-gw-secret-key-1234' } });
  assert.equal(r200.status, 200);
  const models = await r200.json();
  assert.equal(models.object, 'list');
  assert.deepEqual(models.data.map((m) => m.id), ['auto', 'm1']);
});

test('文生图自动故障转移、拦截坏图与横图重试，并写入 attempts 监控且不污染 generations', async (t) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, body: JSON.parse(init.body) });
    if (u.startsWith('https://broken.test')) {
      return Response.json({ data: [{ b64_json: Buffer.from('not-an-image').toString('base64') }] });
    }
    if (u.startsWith('https://wide.test')) {
      return Response.json({ data: [{ b64_json: LANDSCAPE_PNG.toString('base64') }] });
    }
    if (u.startsWith('https://good.test')) {
      return Response.json({ data: [{ b64_json: PORTRAIT_PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${u}`);
  };
  const app = await startGatewayApp({ GATEWAY_API_KEYS: 'gw-test-token' }, fetchImpl);
  t.after(() => app.close());
  addProvider(app.db, 'https://broken.test/v1', 'bad-m', { sort: 0 });
  addProvider(app.db, 'https://wide.test/v1', 'wide-m', { sort: 1 });
  addProvider(app.db, 'https://good.test/v1', 'good-m', { sort: 2 });

  const res = await fetch(`${app.base}/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', prompt: '赛博霓虹城市夜景', size: '1536x2048', expect_portrait: true })
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-image-provider'), 'good.test');
  assert.equal(res.headers.get('x-image-model'), 'good-m');
  assert.equal(res.headers.get('x-image-attempts'), '3');

  const payload = await res.json();
  assert.equal(payload.data.length, 1);
  const buf = Buffer.from(payload.data[0].b64_json, 'base64');
  const meta = await sharp(buf).metadata();
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 96);

  // attempts 有 3 条记录（2 败 1 胜），generations 保持为 0
  const attempts = app.db.prepare('SELECT generation_id, provider, ok FROM attempts ORDER BY id').all();
  assert.deepEqual(attempts.map((a) => [a.provider, a.ok]), [['broken.test', 0], ['wide.test', 0], ['good.test', 1]]);
  assert.ok(attempts.every((a) => a.generation_id.startsWith('gw:')));
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM generations').get().n, 0);
});

test('参考图改图 /v1/images/edits 过滤不支持 edit 的接口并将 JPG 参考图归一化为 PNG', async (t) => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    assert.ok(init.body instanceof FormData);
    const files = init.body.getAll('image[]');
    assert.equal(files.length, 1);
    const buf = Buffer.from(await files[0].arrayBuffer());
    const meta = await sharp(buf).metadata();
    seen.push({ url: u, model: init.body.get('model'), refFormat: meta.format });
    return Response.json({ data: [{ b64_json: PORTRAIT_PNG.toString('base64') }] });
  };
  const app = await startGatewayApp({ GATEWAY_API_KEYS: 'gw-edit-token' }, fetchImpl);
  t.after(() => app.close());
  addProvider(app.db, 'https://textonly.test/v1', 'text-m', { supportsEdit: 0, sort: 0 });
  addProvider(app.db, 'https://edit.test/v1', 'edit-m', { supportsEdit: 1, sort: 1 });

  const form = new FormData();
  form.append('model', 'edit-m');
  form.append('prompt', '把背景换成极光雪山');
  form.append('size', '1536x2048');
  form.append('image[]', new Blob([REF_JPG], { type: 'image/jpeg' }), 'ref.jpg');

  const res = await fetch(`${app.base}/v1/images/edits`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-edit-token' },
    body: form
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-image-provider'), 'edit.test');
  assert.deepEqual(seen, [{ url: 'https://edit.test/v1/images/edits', model: 'edit-m', refFormat: 'png' }]);
});

test('指定具体模型时优先调度该模型对应的接口', async (t) => {
  const usedModels = [];
  const fetchImpl = async (_url, init = {}) => {
    usedModels.push(JSON.parse(init.body).model);
    return Response.json({ data: [{ b64_json: PORTRAIT_PNG.toString('base64') }] });
  };
  const app = await startGatewayApp({ GATEWAY_API_KEYS: 'gw-model-token' }, fetchImpl);
  t.after(() => app.close());
  addProvider(app.db, 'https://a.test/v1', 'm-a', { sort: 0 });
  addProvider(app.db, 'https://b.test/v1', 'm-b', { sort: 1 });

  const res = await fetch(`${app.base}/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-model-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm-b', prompt: '一盏暖灯', size: '1024x1024' })
  });
  assert.equal(res.status, 200);
  assert.deepEqual(usedModels, ['m-b']);
  assert.equal(res.headers.get('x-image-model'), 'm-b');
});

test('网关成功与失败调用均写入 gateway_logs，后台可查网关请求记录、上游明细并执行测试生图', async (t) => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.startsWith('https://cpa.test/v1/images/')) return new Response('404 page not found', { status: 404 });
    if (u.startsWith('https://cpa.test/v1/chat/completions')) {
      return Response.json({
        choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${PORTRAIT_PNG.toString('base64')}` } }] } }]
      });
    }
    if (u.startsWith('https://fail.test/')) return new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status: 429 });
    throw new Error(`unexpected ${u}`);
  };
  const app = await startGatewayApp({ GATEWAY_API_KEYS: 'gw-log-token' }, fetchImpl);
  t.after(() => app.close());

  // 管理员登录
  const login = await fetch(`${app.base}/auth/dev`, {
    method: 'POST',
    headers: { origin: app.base, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@x.test' })
  });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('xy_session=')).split(';')[0];

  // 先只配一个会失败的接口，触发一次网关失败调用
  const pFail = await fetch(`${app.base}/api/admin/providers`, {
    method: 'POST',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'fail-one', baseUrl: 'https://fail.test/v1', apiKey: 'k1', models: 'bad-img', protocol: 'images' })
  });
  assert.equal(pFail.status, 201);

  const failRes = await fetch(`${app.base}/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-log-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', prompt: '失败测试图', size: '1024x1024' })
  });
  assert.equal(failRes.status, 502);

  // 添加一个 CLIProxyAPI 接口并停用失败接口
  const pCpa = await fetch(`${app.base}/api/admin/providers`, {
    method: 'POST',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'cpa-node', baseUrl: 'https://cpa.test/v1', apiKey: 'k2', models: 'gemini-3-pro-image', protocol: 'auto' })
  });
  const { id: cpaId } = await pCpa.json();
  const { id: failId } = await pFail.json();
  await fetch(`${app.base}/api/admin/providers/${failId}`, {
    method: 'PUT',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false })
  });

  // 通过网关走 CLIProxyAPI 成功生图
  const okRes = await fetch(`${app.base}/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-log-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', prompt: '成功测试图', size: '1536x2048' })
  });
  assert.equal(okRes.status, 200);
  assert.ok(okRes.headers.get('x-image-request-id'));

  // 后台「测试生图」接口
  const tgRes = await fetch(`${app.base}/api/admin/providers/${cpaId}/test-generate`, {
    method: 'POST',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-3-pro-image', prompt: '一只猫', size: '1024x1024' })
  });
  assert.equal(tgRes.status, 200);
  const tg = await tgRes.json();
  assert.equal(tg.ok, true);
  assert.equal(tg.protocol, 'chat');
  assert.ok(tg.preview.startsWith('data:image/webp;base64,'));

  // 查询网关请求记录
  const gwLogs = await (await fetch(`${app.base}/api/admin/gateway-logs`, { headers: { cookie } })).json();
  assert.equal(gwLogs.items.length, 2);
  assert.equal(gwLogs.items[0].status, 'done');
  assert.equal(gwLogs.items[0].provider, 'cpa.test');
  assert.equal(gwLogs.items[1].status, 'failed');
  assert.match(gwLogs.items[1].error, /quota exceeded/);
  assert.equal(gwLogs.items[1].attempts.length, 1);
  assert.match(gwLogs.items[1].attempts[0].error, /quota exceeded/);

  // 查询上游调用明细（按来源筛选 gateway / test）
  const gwAttempts = await (await fetch(`${app.base}/api/admin/attempts?source=gateway`, { headers: { cookie } })).json();
  assert.equal(gwAttempts.items.length, 2);
  assert.equal(gwAttempts.items.every((a) => a.source === 'gateway'), true);

  const testAttempts = await (await fetch(`${app.base}/api/admin/attempts?source=test`, { headers: { cookie } })).json();
  assert.equal(testAttempts.items.length, 1);
  assert.equal(testAttempts.items[0].ok, true);

  // 概览统计包含网关计数与最近报错
  const ov = await (await fetch(`${app.base}/api/admin/overview`, { headers: { cookie } })).json();
  assert.equal(ov.gateway24h, 1);
  assert.equal(ov.gatewayFailed24h, 1);
  const failStat = ov.providerStats.find((s) => s.provider === 'fail.test');
  assert.match(failStat.lastError, /quota exceeded/);

  // 生图接口列表包含总调用统计及单接口统计（总数/成功数/失败数）
  const provRes = await (await fetch(`${app.base}/api/admin/providers`, { headers: { cookie } })).json();
  assert.equal(provRes.summary.total, 3);
  assert.equal(provRes.summary.ok, 2);
  assert.equal(provRes.summary.failed, 1);
  const failItem = provRes.items.find((p) => p.id === failId);
  const cpaItem = provRes.items.find((p) => p.id === cpaId);
  assert.equal(failItem.stats.total, 1);
  assert.equal(failItem.stats.failed, 1);
  assert.equal(cpaItem.stats.total, 2);
  assert.equal(cpaItem.stats.ok, 2);
  assert.equal(cpaItem.modelStats[0].model, 'gemini-3-pro-image');
});

test('网关多密钥管理（独立计数/限流/启停）、批量测活与日志定期清理', async (t) => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/models')) return Response.json({ data: [{ id: 'm1' }] });
    return Response.json({ data: [{ b64_json: PORTRAIT_PNG.toString('base64') }] });
  };
  const app = await startGatewayApp({}, fetchImpl);
  t.after(() => app.close());
  addProvider(app.db, 'https://good.test/v1', 'm1');

  const login = await fetch(`${app.base}/auth/dev`, {
    method: 'POST',
    headers: { origin: app.base, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@x.test' })
  });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('xy_session=')).split(';')[0];

  // 创建独立项目密钥（限流 2 次/分钟）
  const createRes = await fetch(`${app.base}/api/admin/gateway-keys`, {
    method: 'POST',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'article-pipeline', rpmLimit: 2 })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.ok(created.apiKey.startsWith('xy-gw-'));

  // 使用该项目密钥连续调 2 次成功，第 3 次触发 429 限流
  const callGw = () => fetch(`${app.base}/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${created.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', prompt: '极光', size: '1024x1024' })
  });
  assert.equal((await callGw()).status, 200);
  assert.equal((await callGw()).status, 200);
  assert.equal((await callGw()).status, 429);

  // 检查密钥计数与日志中的 keyName
  const keys = await (await fetch(`${app.base}/api/admin/gateway-keys`, { headers: { cookie } })).json();
  assert.equal(keys.items.length, 1);
  assert.equal(keys.items[0].totalCalls, 2);
  assert.equal(keys.items[0].okCalls, 2);
  const logs = await (await fetch(`${app.base}/api/admin/gateway-logs?q=article-pipeline`, { headers: { cookie } })).json();
  assert.equal(logs.items.length, 2);
  assert.equal(logs.items[0].keyName, 'article-pipeline');

  // 停用密钥后被 401 拒绝
  await fetch(`${app.base}/api/admin/gateway-keys/${created.id}`, {
    method: 'PATCH',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false, rpmLimit: 0 })
  });
  assert.equal((await callGw()).status, 401);

  // 批量测活接口
  const testAll = await (await fetch(`${app.base}/api/admin/providers/test-all`, {
    method: 'POST',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({})
  })).json();
  assert.equal(testAll.items.length, 1);
  assert.equal(testAll.items[0].ok, true);

  // 写入一条 100 天前的历史日志，验证手动清理只删过期记录
  const oldDate = new Date(Date.now() - 100 * 86400_000).toISOString();
  app.db.prepare(`INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, created_at) VALUES ('old1', 1, 'good.test', 'm1', 1, 50, ?)`).run(oldDate);
  app.db.prepare(`INSERT INTO gateway_logs (id, mode, prompt, size, status, created_at) VALUES ('oldgw', 'text', 'old', '1024x1024', 'done', ?)`).run(oldDate);

  const clean = await (await fetch(`${app.base}/api/admin/logs/cleanup`, {
    method: 'POST',
    headers: { origin: app.base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ days: 30 })
  })).json();
  assert.equal(clean.deletedAttempts, 1);
  assert.equal(clean.deletedGatewayLogs, 1);
  // 近期日志完好保留
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gateway_logs').get().n, 2);
});
