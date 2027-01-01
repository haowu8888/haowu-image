import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftValues, loadDraft, saveDraft } from '../public/assets/studio-drafts.js';
import { StudioFeed } from '../public/assets/studio-feed.js';
import { createPromptPicker, EDIT_PROMPTS, promptPool, STYLE_PROMPTS } from '../public/assets/studio-prompts.js';
import { DEFAULT_STYLES } from '../src/features/prompts.js';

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

test('作品历史丢弃晚到的旧搜索响应及其分页游标', async (t) => {
  const requests = new Map();
  t.mock.method(globalThis, 'fetch', (path) => {
    const query = new URL(path, 'https://example.test').searchParams.get('q');
    const request = Promise.withResolvers();
    requests.set(query, request);
    return request.promise;
  });
  const view = Object.assign(Object.create(StudioFeed.prototype), {
    query: '旧搜索', items: [], pending: new Map(), renderFeed() {}
  });
  const older = view.loadMine();
  view.query = '新搜索';
  const latest = view.loadMine();
  requests.get('新搜索').resolve(Response.json({ items: [{ id: 'new', status: 'done' }], next: null }));
  await latest;
  requests.get('旧搜索').resolve(Response.json({ items: [{ id: 'old', status: 'done' }], next: 40 }));
  await older;
  assert.equal(view.items[0].id, 'new');
  assert.equal(view.next, null);
});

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

test('随机提示词按风格与模式选池，覆盖所有内置风格且不连续重复', () => {
  for (const s of DEFAULT_STYLES) {
    if (s.id === 'none') continue;
    assert.ok(STYLE_PROMPTS[s.id]?.length >= 4, `内置风格 ${s.id} 应有至少 4 条随机提示词`);
  }
  const picker = createPromptPicker({ random: () => 0.37 });

  // 按指定风格抽满一轮不重复
  const inkPool = promptPool({ styleId: 'ink', mode: 'text' });
  const seenInk = new Set();
  let current = '';
  for (let i = 0; i < inkPool.length; i += 1) {
    const next = picker.pick({ styleId: 'ink', mode: 'text', current });
    assert.ok(inkPool.includes(next));
    assert.notEqual(next, current);
    seenInk.add(next);
    current = next;
  }
  assert.equal(seenInk.size, inkPool.length);

  // 新一轮重洗时也避开当前输入框已有内容
  const nextRound = picker.pick({ styleId: 'ink', mode: 'text', current });
  assert.ok(inkPool.includes(nextRound));
  assert.notEqual(nextRound, current);

  // 参考图改图模式只从改图提示词池抽取
  const editPrompt = picker.pick({ styleId: 'ink', mode: 'edit' });
  assert.ok(EDIT_PROMPTS.includes(editPrompt));

  // 不加风格和自定义风格回落到通用视觉池（不含图文配图和海报）
  const generalPool = promptPool({ styleId: 'none', mode: 'text' });
  assert.deepEqual(promptPool({ styleId: 'custom-style', mode: 'text' }), generalPool);
  for (const p of STYLE_PROMPTS.infographic) assert.ok(!generalPool.includes(p));
  for (const p of STYLE_PROMPTS.poster) assert.ok(!generalPool.includes(p));
});
