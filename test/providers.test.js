import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createProviders } from '../src/features/providers.js';

function setup(t, entries) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const providers = createProviders(db);
  const ids = entries.map((item) => providers.create({
    name: item.models, baseUrl: 'https://example.test/v1', apiKey: randomUUID(), ...item
  }, null));
  const next = (needEdit = false) => providers.nextCandidates({ needEdit });
  return { providers, ids, next };
}

const models = (candidates) => candidates.map((c) => c.model);

test('文生图和改图独立轮换，跳过停用或不支持该模式的接口', (t) => {
  const { providers, next } = setup(t, [
    { models: 'off', enabled: false }, { models: 'a1,a2' },
    { models: 'b', supportsEdit: false }, { models: 'c' }
  ]);
  assert.equal(providers.hasCandidates({ needEdit: true }), true);
  assert.deepEqual(models(next()), ['a1', 'b', 'c', 'a2']);
  assert.deepEqual(models(next(true)), ['a1', 'c', 'a2']);
  assert.deepEqual(models(next()), ['b', 'c', 'a2', 'a1']);
  assert.deepEqual(models(next(true)), ['c', 'a2', 'a1']);
  assert.deepEqual(models(next()), ['c', 'a2', 'b', 'a1']);
});

test('按最新后台排序轮换，检查可用性和查看后台不消耗轮次', (t) => {
  const { providers, ids, next } = setup(t, [{ models: 'a' }, { models: 'b' }, { models: 'c' }]);
  const [a, b, c] = ids;
  providers.reorder([b, a, c], null);
  assert.equal(providers.hasCandidates({ needEdit: false }), true);
  assert.deepEqual(models(next()), ['b', 'a', 'c']);
  providers.reorder([b, c, a], null);
  providers.forAdmin();
  assert.deepEqual(models(next()), ['c', 'a', 'b']);
  providers.update(a, { enabled: false }, null);
  assert.deepEqual(models(next()), ['b', 'c']);
  providers.remove(c, null);
  assert.deepEqual(models(next()), ['b']);
});

test('冷却中的组合排在所有正常组合之后，全部冷却时仍可轮换', (t) => {
  const { providers, next } = setup(t, [{ models: 'a' }, { models: 'b' }, { models: 'c' }]);
  const [a, b, c] = next();
  providers.markFailed(b);
  assert.deepEqual(models(next()), ['c', 'a', 'b']);
  providers.markFailed(a);
  providers.markFailed(c);
  assert.deepEqual(models(next()), ['a', 'b', 'c']);
  assert.deepEqual(models(next()), ['b', 'c', 'a']);
  providers.markOk(a);
  assert.deepEqual(models(next()), ['a', 'c', 'b']);
});

test('单接口轮换不同模型，同一组合每张最多尝试一次', (t) => {
  const { providers, next } = setup(t, [{ models: 'a1,a2,a1,a3', supportsEdit: false }]);
  assert.equal(providers.hasCandidates({ needEdit: true }), false);
  assert.deepEqual(next(true), []);
  const first = next();
  assert.deepEqual(models(first), ['a1', 'a2', 'a3']);
  providers.markFailed(first[1]);
  assert.deepEqual(models(next()), ['a3', 'a1', 'a2']);
  assert.deepEqual(models(next()), ['a1', 'a3', 'a2']);
});
