import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createProviders } from '../src/features/providers.js';

const MINUTE_MS = 60_000;
const TWO_DAYS_MS = 2 * 24 * 60 * MINUTE_MS;

test('模型最近调用按接口和模型取最新五条，且受统计时间范围约束', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const providers = createProviders(db);
  const defaults = { baseUrl: 'https://example.test/v1', apiKey: 'test-key' };
  const firstId = providers.create({ ...defaults, name: 'first', models: 'shared,other' }, null);
  const secondId = providers.create({ ...defaults, name: 'second', models: 'shared' }, null);
  const now = Date.now();
  const latest = new Date(now).toISOString();
  const earlier = new Date(now - MINUTE_MS).toISOString();
  const old = new Date(now - TWO_DAYS_MS).toISOString();
  const insert = db.prepare(`
    INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, error, created_at)
    VALUES (?, ?, 'example.test', ?, ?, ?, ?, ?)
  `);
  const record = ({ id = firstId, model = 'shared', ms, ok = 1, error = '', at = latest }) =>
    insert.run(`test:${ms}`, id, model, ok, ms, error, at);

  for (const ms of [100, 200, 300]) record({ ms, at: old });
  record({ ms: 450 });
  record({ ms: 550, ok: 0, error: 'timeout' });
  record({ ms: 650 });
  record({ ms: 700, at: earlier });
  record({ ms: 800, model: 'other' });
  record({ ms: 900, id: secondId });

  const [first, second] = providers.forAdmin();
  const [shared, other] = first.modelStats;
  assert.equal(shared.total, 7);
  assert.deepEqual(shared.recentAttempts.map((attempt) => attempt.ms), [650, 550, 450, 700, 300]);
  assert.deepEqual(other.recentAttempts.map((attempt) => attempt.ms), [800]);
  assert.deepEqual(second.modelStats[0].recentAttempts.map((attempt) => attempt.ms), [900]);

  const [recent] = providers.forAdmin({ range: '24h' })[0].modelStats;
  assert.equal(recent.total, 4);
  assert.deepEqual(recent.recentAttempts, [
    { ok: true, ms: 650, error: '', createdAt: latest },
    { ok: false, ms: 550, error: 'timeout', createdAt: latest },
    { ok: true, ms: 450, error: '', createdAt: latest },
    { ok: true, ms: 700, error: '', createdAt: earlier }
  ]);
});
