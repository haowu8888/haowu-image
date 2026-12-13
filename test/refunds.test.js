import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createJobs } from '../src/features/jobs.js';
import { createProviders } from '../src/features/providers.js';
import { createSettings } from '../src/features/settings.js';
import { createWallet } from '../src/features/wallet.js';
import { viewGeneration } from '../src/features/gallery.js';

async function failedBatch(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const settings = createSettings(db);
  const cost = settings.get('pricing').text;
  const wallet = createWallet(db);
  const providers = createProviders(db, { fetchImpl: () => assert.fail('未完成扣费的批次不得调用接口') });
  providers.create({ name: 'local', models: 'test', baseUrl: 'https://image.test', apiKey: randomUUID() }, null);
  db.prepare('INSERT INTO users(email, balance, created_at) VALUES (?, ?, ?)').run('refund@example.test', cost, new Date().toISOString());
  const user = db.prepare('SELECT * FROM users').get();
  const errors = [];
  const jobs = createJobs({ db, wallet, settings, providers, log: { error: (message) => errors.push(message) } });
  db.exec(`CREATE TEMP TRIGGER block_refund BEFORE UPDATE OF refunded_at ON local_ledger
           BEGIN SELECT RAISE(ABORT, 'refund unavailable'); END`);
  await assert.rejects(jobs.create(user, { prompt: '两张图', count: 2 }), {
    code: 'INSUFFICIENT_POINTS', extra: { refundPending: true, balance: 0, need: cost * 2 }
  });
  assert.match(errors[0], /refund unavailable/);
  assert.equal(await wallet.balance(user), 0);
  db.exec('DROP TRIGGER block_refund');
  const rows = db.prepare('SELECT * FROM generations').all();
  assert.equal(rows.length, 1);
  assert.match(viewGeneration(rows[0], { mine: true }).error, /退回中/);
  return { db, jobs, user, wallet, cost, id: rows[0].id };
}

test('部分扣费失败，退款暂时不可用时保留待退记录，重试只退一次', async (t) => {
  const { jobs, user, wallet, cost, id } = await failedBatch(t);
  await jobs.retryRefunds();
  await jobs.retryRefunds();
  const row = jobs.get(id);
  assert.equal(row.refunded, 1);
  assert.equal(row.status, 'failed');
  assert.match(viewGeneration(row, { mine: true }).error, /已退回/);
  assert.equal(await wallet.balance(user), cost);
});

for (const oldVersion of [false, true]) {
  test(`重启后补退${oldVersion ? '旧版扣费中' : '新版待退'}记录，不再入队`, async (t) => {
    const { db, jobs, user, wallet, cost, id } = await failedBatch(t);
    if (oldVersion) db.prepare("UPDATE generations SET error = '扣费中' WHERE id = ?").run(id);
    jobs.start();
    t.after(() => jobs.stop());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(jobs.get(id).status, 'failed');
    assert.equal(jobs.get(id).refunded, 1);
    assert.equal(await wallet.balance(user), cost);
    assert.equal(db.prepare('SELECT count(*) AS n FROM attempts').get().n, 0);
  });
}
