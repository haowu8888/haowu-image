import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createJobs } from '../src/features/jobs.js';
import { createPassClient } from '../src/features/pass.js';
import { createSettings } from '../src/features/settings.js';
import { createWallet } from '../src/features/wallet.js';

const TEST_BALANCE = 50;
const PROVIDERS = [1, 2].map((id) => ({ provider: { id }, model: 'test' }));

function fixture(t, { fetchImpl, generateOnce } = {}) {
  const db = openDatabase(':memory:');
  migrate(db);
  t.after(() => db.close());
  db.prepare('INSERT INTO users (email, balance, pass_user_id, created_at) VALUES (?, ?, ?, ?)')
    .run('recovery@example.test', TEST_BALANCE, 1, new Date().toISOString());
  const user = db.prepare('SELECT * FROM users').get();
  const settings = createSettings(db);
  const pass = fetchImpl ? createPassClient({ url: 'https://example.test', clientId: 'test', clientSecret: 'test', fetchImpl }) : null;
  const wallet = createWallet(db, pass);
  const providers = {
    hasCandidates: () => true, nextCandidates: () => PROVIDERS, hostOf: ({ id }) => `provider-${id}`,
    generateOnce: generateOnce ?? (() => assert.fail('不得生成')), markFailed() {}
  };
  const jobs = createJobs({ db, wallet, settings, providers, log: { error() {} } });
  return { db, jobs, user, wallet };
}

test('升级旧版时按插入顺序保留可能已发送的扣费请求', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version VALUES (7);
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE generations (id TEXT PRIMARY KEY, batch_id TEXT, user_id INTEGER, error TEXT, charged INTEGER, cost INTEGER);
    INSERT INTO generations VALUES
      ('paid', 'batch', 1, '扣费中', 1, 2),
      ('z-sent', 'batch', 1, '扣费中', 0, 2),
      ('a-unsent', 'batch', 1, '扣费中', 0, 2);
  `);
  migrate(db);
  assert.equal(db.prepare('SELECT id FROM generations WHERE charge_in_flight = 1').get().id, 'z-sent');
  assert.equal(db.prepare('SELECT count(*) AS n FROM generations WHERE charge_in_flight = 1').get().n, 1);
});

test('扣费回包丢失且退款先查不到流水，重启后仍按原单号补退', async (t) => {
  let debit;
  let settled = false;
  let balance = TEST_BALANCE;
  const refundKeys = [];
  const fetchImpl = async (url, { body }) => {
    const input = JSON.parse(body);
    if (url.endsWith('/consume')) {
      debit = input;
      throw new Error('connection closed before response');
    }
    assert.match(url, /\/refund$/);
    refundKeys.push(input.idemKey);
    if (!settled) return Response.json({ error: { code: 'CONSUME_NOT_FOUND', message: '找不到这笔扣费' } }, { status: 404 });
    balance += debit.amount;
    return Response.json({ balance });
  };
  const { db, jobs, user } = fixture(t, { fetchImpl });
  await assert.rejects(jobs.create(user, { prompt: '等通行证确认' }), { code: 'PASS_UNAVAILABLE', extra: { balance, need: 2, refundPending: true } });
  const pending = db.prepare('SELECT * FROM generations').get();
  assert.equal(pending.charge_in_flight, 1);
  assert.equal(pending.refund_last_error, '找不到这笔扣费');
  assert.equal(refundKeys[0], `gen:${pending.id}`);
  assert.equal(debit.idemKey, refundKeys[0]);
  settled = true;
  balance -= debit.amount;
  jobs.start();
  t.after(() => jobs.stop());
  await setImmediate();
  await jobs.retryRefunds();
  const done = jobs.get(pending.id);
  assert.equal(done.charge_in_flight, 0);
  assert.equal(done.refunded, 1);
  assert.equal(balance, TEST_BALANCE);
  assert.deepEqual(refundKeys, [debit.idemKey, debit.idemKey]);
});

test('扣费中的批次也占用待生成额度', async (t) => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const fetchImpl = async (url) => {
    assert.match(url, /\/consume$/);
    calls += 1;
    await gate.promise;
    return Response.json({ error: { code: 'INSUFFICIENT_POINTS', balance: 0 } }, { status: 402 });
  };
  const { db, jobs, user } = fixture(t, { fetchImpl });
  const first = jobs.create(user, { prompt: '第一批', count: 4 });
  const second = jobs.create(user, { prompt: '第二批', count: 4 });
  const rejected = Promise.allSettled([first, second]);
  try {
    await assert.rejects(jobs.create(user, { prompt: '超出待生成额度', count: 4 }), { status: 429 });
    assert.equal(db.prepare("SELECT count(*) AS n FROM generations WHERE error = '扣费中'").get().n, 8);
    assert.equal(calls, 2);
  } finally {
    gate.resolve();
    await rejected;
  }
});

test('中止生成会退费、释放并发并跳过剩余接口', async (t) => {
  const signalSeen = Promise.withResolvers();
  let calls = 0;
  const generateOnce = async (_candidate, { signal }) => {
    calls += 1;
    signalSeen.resolve(signal);
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const { db, jobs, user, wallet } = fixture(t, { generateOnce });
  const { ids: [id] } = await jobs.create(user, { prompt: '将被取消' });
  const signal = await signalSeen.promise;
  await jobs.remove(user, id, { cancelOnly: true });
  await setImmediate();
  const row = db.prepare('SELECT status, refunded, deleted_at FROM generations WHERE id = ?').get(id);
  assert.equal(signal.aborted, true);
  assert.equal(row.status, 'failed');
  assert.equal(row.refunded, 1);
  assert.ok(row.deleted_at);
  assert.equal(jobs.running(), 0);
  assert.equal(calls, 1);
  assert.equal(await wallet.balance(user), TEST_BALANCE);
});
