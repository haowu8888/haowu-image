import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { addProvider, client, fakeImageFetch, PNG, startApp, waitFor } from './support/image-app.js';

const ADMIN = 'admin@x.test';
const USER = 'artist@example.test';
const PNG_RESPONSE = () => Response.json({ data: [{ b64_json: PNG.toString('base64') }] });

async function loginClients(t, fetchImpl) {
  const app = await startApp({}, fetchImpl);
  t.after(() => app.close());
  const creator = client(app.base);
  const other = client(app.base);
  const admin = client(app.base);
  await Promise.all([creator.login(USER), other.login('other@example.test'), admin.login(ADMIN)]);
  addProvider(app.db, 'https://good.test/v1', 'image');
  return { app, creator, other, admin };
}

test('批次重试只替换失败任务，确认报价后按当前价格扣费', async (t) => {
  let calls = 0;
  const { app, creator, other, admin } = await loginClients(t, async () => {
    calls += 1;
    if (calls === 2) return Response.json({ error: { message: 'busy' } }, { status: 500 });
    return PNG_RESPONSE();
  });
  const { data: { batchId, items } } = await creator.post('/api/generations', { prompt: '海边', count: 2, ratio: '9:16', noText: true, isPublic: true });
  const results = await Promise.all(items.map(({ id }) => waitFor(creator, id)));
  const successful = results.find((item) => item.status === 'done');
  const failed = results.find((item) => item.status === 'failed');
  assert.ok(successful && failed);
  const url = `/api/generations/batch/${batchId}/retry`;
  assert.equal((await other.get(url)).status, 404);
  const initial = await creator.get(url);
  assert.deepEqual(initial.data, { ids: [failed.id], total: 2, expiredRefCount: 0, mode: 'text' });
  await admin.req('PUT', '/api/admin/settings', { pricing: { text: 4, edit: 3, enhance: 0 } });
  assert.equal((await creator.post(url, initial.data)).status, 409);
  const quote = (await creator.get(url)).data;
  const [first, second] = await Promise.all([creator.post(url, quote), creator.post(url, quote)]);
  const accepted = [first, second].find((result) => result.status === 201);
  assert.ok(accepted);
  assert.deepEqual([first.status, second.status].sort(), [201, 404]);
  const retryItem = accepted.data.items[0];
  const replacement = await waitFor(creator, retryItem.id);
  assert.equal(replacement.status, 'done');
  assert.equal(replacement.cost, 4);
  assert.equal(replacement.ratio, '9:16');
  assert.equal(replacement.noText, true);
  assert.equal(replacement.isPublic, false);
  assert.ok(app.app.jobs.get(successful.id));
  assert.equal(app.app.jobs.get(failed.id), undefined);
  assert.equal(calls, 3);
});

test('参考图全部过期时，重试需要确认文字生图及新费用', async (t) => {
  const { app, creator } = await loginClients(t, async () => Response.json({ error: { message: 'busy' } }, { status: 500 }));
  const { data: uploaded } = await creator.req('POST', '/api/uploads', PNG, { 'content-type': 'image/png' });
  const { data: { batchId, items: [item] } } = await creator.post('/api/generations', { prompt: '蓝色', refIds: [uploaded.id] });
  await waitFor(creator, item.id);
  const url = `/api/generations/batch/${batchId}/retry`;
  const original = (await creator.get(url)).data;
  assert.equal(original.mode, 'edit');
  app.db.prepare('DELETE FROM uploads WHERE id = ?').run(uploaded.id);
  assert.equal((await creator.post(url, original)).status, 409);
  const quote = (await creator.get(url)).data;
  assert.equal(quote.mode, 'text');
  assert.equal(quote.total, 2);
  assert.equal(quote.expiredRefCount, 1);
});

function parseZip(buffer) {
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50);
  const count = buffer.readUInt16LE(end + 10);
  let entry = buffer.readUInt32LE(end + 16);
  return Array.from({ length: count }, () => {
    assert.equal(buffer.readUInt32LE(entry), 0x02014b50);
    const size = buffer.readUInt32LE(entry + 24);
    const checksum = buffer.readUInt32LE(entry + 16);
    const nameLength = buffer.readUInt16LE(entry + 28);
    const name = buffer.toString('ascii', entry + 46, entry + 46 + nameLength);
    const local = buffer.readUInt32LE(entry + 42);
    assert.equal(buffer.readUInt32LE(local), 0x04034b50);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26);
    const data = buffer.subarray(dataStart, dataStart + size);
    assert.equal(crc32(data), checksum);
    entry += 46 + nameLength;
    return { name, data };
  });
}

test('ZIP 只包含勾选的同批次原图，其他账号不能下载', async (t) => {
  const { creator, other } = await loginClients(t, fakeImageFetch([]));
  const { data: { batchId, items } } = await creator.post('/api/generations', { prompt: '归档', count: 3 });
  await Promise.all(items.map(({ id }) => waitFor(creator, id)));
  const ids = [items[0].id, items[2].id];
  const path = `/api/generations/batch/${batchId}/download?ids=${ids.join(',')}`;
  const zip = await creator.get(path);
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  const entries = parseZip(Buffer.from(zip.data));
  assert.deepEqual(entries.map(({ name }) => name), ids.map((id) => `xianying-${id}.png`));
  for (const { data } of entries) assert.deepEqual(data, PNG);
  assert.equal((await other.get(path)).status, 404);
  assert.equal((await creator.get(path.replace(batchId, 'different-batch'))).status, 404);
});

test('个人预设按账号保存和删除', async (t) => {
  const { creator, other } = await loginClients(t, fakeImageFetch([]));
  const url = '/api/studio/presets';
  const data = { name: '电影感', prompt: '海边的风', styleId: 'cinematic', ratio: '9:16', noText: true };
  const created = await creator.post(url, data);
  assert.equal(created.status, 201);
  assert.deepEqual(created.data, { id: created.data.id, ...data });
  assert.equal((await creator.get(url)).data.items.length, 1);
  assert.deepEqual((await other.get(url)).data.items, []);
  assert.equal((await other.req('DELETE', `${url}/${created.data.id}`)).status, 404);
  assert.equal((await creator.req('DELETE', `${url}/${created.data.id}`)).status, 200);
  assert.deepEqual((await creator.get(url)).data.items, []);
});

test('管理员能看到待对账任务的时长起点、金额和最近错误', async (t) => {
  const { app, creator, admin } = await loginClients(t, fakeImageFetch([]));
  const userId = (await creator.get('/api/me')).data.user.id;
  const at = new Date().toISOString();
  app.db.prepare(`INSERT INTO generations (id, batch_id, user_id, mode, prompt, final_prompt, ratio, size, status, cost,
    error, charge_in_flight, refund_last_error, refund_last_attempt_at, created_at, finished_at)
    VALUES ('recover', 'batch', ?, 'text', 'p', 'p', '1:1', '1024x1024', 'failed', 2, '批次扣费未完成', 1, '连接断开', ?, ?, ?)`)
    .run(userId, at, at, at);
  assert.equal((await creator.get('/api/admin/refunds')).status, 403);
  const result = await admin.get('/api/admin/refunds');
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { items: [{
    id: 'recover', batchId: 'batch', userId, cost: 2, debitConfirmed: false, reason: '批次扣费未完成',
    lastError: '连接断开', attemptedAt: at, pendingSince: at
  }], next: null });
  assert.equal((await admin.get('/api/admin/overview')).data.pendingRefunds, 1);
});
