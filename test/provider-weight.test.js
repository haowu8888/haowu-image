import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createProviders } from '../src/features/providers.js';

function database(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function setup(t, entries) {
  const db = database(t);
  migrate(db);
  const providers = createProviders(db);
  const ids = entries.map((entry) => providers.create({
    name: entry.models, baseUrl: 'https://example.test/v1', apiKey: randomUUID(), ...entry
  }, null));
  const next = (opts = {}) => providers.nextCandidates({ needEdit: false, ...opts });
  return { db, providers, ids, next };
}

test('升级已有接口后默认权重为 1，迁移可重复执行', (t) => {
  const db = database(t);
  db.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version VALUES (5);
    CREATE TABLE providers (id INTEGER PRIMARY KEY);
    INSERT INTO providers VALUES (1);
    CREATE TABLE attempts (id INTEGER PRIMARY KEY, provider_id INTEGER, model TEXT, created_at TEXT);
    CREATE TABLE generations (id TEXT PRIMARY KEY, batch_id TEXT, user_id INTEGER, error TEXT, charged INTEGER, cost INTEGER);
  `);
  migrate(db);
  migrate(db);
  assert.equal(db.prepare('SELECT weight FROM providers WHERE id = 1').get().weight, 1);
});

test('权重保存后立即生效，编辑其他设置或重启不丢失，非法值返回 400', (t) => {
  const { db, providers, ids, next } = setup(t, [{ models: 'a', weight: 9 }, { models: 'b' }]);
  assert.deepEqual(providers.forAdmin().map((p) => p.weight), [9, 1]);
  assert.equal(next()[0].model, 'a');
  providers.update(ids[1], { weight: 30 }, null);
  assert.equal(next()[0].model, 'b');
  providers.update(ids[1], { enabled: false }, null);
  for (const weight of [0, -1, 1.2, null, '3', true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => providers.update(ids[1], { weight }, null), { status: 400, message: /权重/ });
  }
  assert.deepEqual(createProviders(db).forAdmin().map((p) => p.weight), [9, 30]);
});

test('3:1 平滑分配首选，模型轮换不增加接口份额，重试候选无重复', (t) => {
  const { next } = setup(t, [{ models: 'a1,a2,a1', weight: 3 }, { models: 'b' }]);
  const rounds = Array.from({ length: 4 }, () => next().map((c) => c.model));
  assert.deepEqual(rounds, [
    ['a1', 'b', 'a2'], ['b', 'a2', 'a1'], ['a2', 'b', 'a1'], ['a1', 'b', 'a2']
  ]);
});

test('文生图和改图的权重独立计算，跳过停用和不支持改图的接口', (t) => {
  const { next } = setup(t, [
    { models: 'off', enabled: false, weight: 100 },
    { models: 'a', weight: 3 }, { models: 'b' }, { models: 'c', supportsEdit: false, weight: 4 }
  ]);
  const text = [];
  const edits = [];
  for (let i = 0; i < 8; i += 1) {
    text.push(next()[0].model);
    edits.push(next({ needEdit: true })[0].model);
  }
  assert.equal(text.sort().join(''), 'aaabcccc');
  assert.equal(edits.sort().join(''), 'aaaaaabb');
});

test('高权重不能抢占正常接口，解除冷却后重新参与轮询', (t) => {
  const { next, providers } = setup(t, [{ models: 'a', weight: 100 }, { models: 'b' }]);
  const [a, b] = next();
  providers.markFailed(a);
  assert.deepEqual(next().map((c) => c.model), ['b', 'a']);
  providers.markFailed(b);
  assert.equal(next()[0].model, 'a');
  providers.markOk(b);
  assert.equal(next()[0].model, 'b');
  providers.markOk(a);
  assert.equal(next()[0].model, 'a');
});

test('网关只在匹配的接口间按权重分配，未匹配的模型保留为重试候选', (t) => {
  const { next, ids } = setup(t, [
    { models: 'other', weight: 100 }, { models: 'a,shared', weight: 2 }, { models: 'shared' }
  ]);
  const rounds = Array.from({ length: 3 }, () => next({ model: 'shared' }));
  assert.deepEqual(rounds.map(([c]) => c.provider.id), [ids[1], ids[2], ids[1]]);
  for (const list of rounds) {
    assert.deepEqual(list.slice(0, 2).map((c) => c.model), ['shared', 'shared']);
    assert.deepEqual(list.slice(2).map((c) => c.model).sort(), ['a', 'other']);
  }
  assert.equal(next({ model: 'auto' })[0].model, 'other');
});
