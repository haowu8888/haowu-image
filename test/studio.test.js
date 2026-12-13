import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftValues, loadDraft, saveDraft } from '../public/assets/studio-drafts.js';

function storageArea() {
  const entries = new Map();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key)
  };
}

function createStorage() {
  return { localStorage: storageArea(), sessionStorage: storageArea() };
}

function account(id) {
  return {
    user: id ? { id } : null, styles: [{ id: 'none' }, { id: 'photo' }],
    ratios: ['3:4', '1:1'], limits: { maxBatch: 4 }
  };
}

const guest = account();
const first = account(1);
const second = account(2);
const draft = { prompt: '日出', styleId: 'photo', ratio: '1:1', count: 2, noText: true };

test('换号和退出都不读取前一个账号的草稿，也不继承旧版公开选项', async () => {
  const storage = createStorage();
  storage.localStorage.setItem('xy-draft', JSON.stringify({ prompt: '旧草稿', isPublic: true }));
  assert.equal((await loadDraft(first, storage)).prompt, '');
  saveDraft(first, { ...draft, isPublic: true }, storage);
  assert.equal((await loadDraft(guest, storage)).prompt, '');
  assert.equal((await loadDraft(second, storage)).prompt, '');
  saveDraft(second, { prompt: '晚霞' }, storage);
  assert.deepEqual(await loadDraft(first, storage), draft);
  assert.equal((await loadDraft(second, storage)).prompt, '晚霞');
  assert.ok(!storage.localStorage.getItem('xy-draft:user:1').includes('isPublic'));
});

test('游客内容只在本标签页保留，首次登录后归入当前账号', async () => {
  const storage = createStorage();
  saveDraft(guest, draft, storage);
  const tab = { ...storage, sessionStorage: storageArea() };
  assert.equal((await loadDraft(guest, tab)).prompt, '');
  assert.deepEqual(await loadDraft(first, storage), draft);
  assert.deepEqual(await loadDraft(first, tab), draft);
  assert.equal((await loadDraft(guest, storage)).prompt, '');
  assert.equal((await loadDraft(second, storage)).prompt, '');
});

test('已有草稿时由用户选择是否导入游客内容', async () => {
  const storage = createStorage();
  saveDraft(first, draft, storage);
  saveDraft(guest, { prompt: '另一张' }, storage);
  assert.deepEqual(await loadDraft(first, storage, async () => false), draft);
  saveDraft(guest, { prompt: '另一张' }, storage);
  assert.equal((await loadDraft(first, storage, async () => true)).prompt, '另一张');
  assert.equal((await loadDraft(first, storage)).prompt, '另一张');
});

test('草稿恢复会核对当前可选风格、张数和画幅', () => {
  const result = draftValues({ prompt: 12, styleId: 'retired', ratio: 'invalid', count: 9, noText: 'false' }, first);
  assert.deepEqual(result, { prompt: '', styleId: 'none', ratio: '3:4', count: 4, noText: false });
});
