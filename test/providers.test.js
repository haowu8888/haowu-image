import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createImages } from '../src/features/images.js';
import { createProviders } from '../src/features/providers.js';

const TEST_PNG = await sharp({ create: { width: 96, height: 128, channels: 3, background: '#4488ff' } }).png().toBuffer();
const TEST_PNG_B64 = TEST_PNG.toString('base64');

function setup(t, entries, opts) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const providers = createProviders(db, opts);
  const ids = entries.map((item) => providers.create({
    name: item.models, baseUrl: 'https://example.test/v1', apiKey: randomUUID(), ...item
  }, null));
  const next = (needEdit = false) => providers.nextCandidates({ needEdit });
  return { db, providers, ids, next };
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

test('CLIProxyAPI chat 协议支持文生图（image_config + message.images）和参考图改图（image_url）', async (t) => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    seen.push({ url: String(url), body });
    return Response.json({
      choices: [{
        message: {
          role: 'assistant',
          content: 'done',
          images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${TEST_PNG_B64}` } }]
        }
      }]
    });
  };
  const { providers, next } = setup(t, [{ models: 'gemini-3-pro-image-preview', protocol: 'chat' }], { fetchImpl });
  const c = next()[0];
  const out = await providers.generateOnceDetailed(c, { prompt: '雪山日出', size: '1536x2048', refs: [] });
  assert.equal(out.protocol, 'chat');
  assert.equal(out.buffer.equals(TEST_PNG), true);
  assert.equal(seen[0].url, 'https://example.test/v1/chat/completions');
  assert.deepEqual(seen[0].body.modalities, ['image', 'text']);
  assert.deepEqual(seen[0].body.image_config, { aspect_ratio: '3:4' });
  assert.equal(seen[0].body.messages[0].content, '雪山日出');

  // 参考图改图通过 messages[].content 数组传 image_url
  const edited = await providers.generateOnceDetailed(c, {
    prompt: '加上夕阳余晖', size: '2048x1152', refs: [{ name: 'ref.png', buffer: TEST_PNG }]
  });
  assert.equal(edited.protocol, 'chat');
  assert.deepEqual(seen[1].body.image_config, { aspect_ratio: '16:9' });
  assert.equal(seen[1].body.messages[0].content[0].type, 'image_url');
  assert.ok(seen[1].body.messages[0].content[0].image_url.url.startsWith('data:image/png;base64,'));
  assert.deepEqual(seen[1].body.messages[0].content[1], { type: 'text', text: '加上夕阳余晖' });
});

test('auto 协议在 /images/generations 返回 404 时自动降级 /chat/completions 并记住偏好，支持 SSE 与 Markdown 图片解析', async (t) => {
  const urls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.endsWith('/images/generations')) {
      return new Response('404 page not found', { status: 404 });
    }
    if (u.endsWith('/chat/completions')) {
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '![img](data:image/png;base64,' } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${TEST_PNG_B64})` } }] })}`,
        'data: [DONE]'
      ].join('\n\n');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error(`unexpected ${u}`);
  };
  const { providers, ids, next } = setup(t, [{ models: 'gemini-3.1-flash-image', protocol: 'auto' }], { fetchImpl });
  const c = next()[0];
  const r1 = await providers.generateOnceDetailed(c, { prompt: '一朵云', size: '1024x1024' });
  assert.equal(r1.protocol, 'chat');
  assert.equal(r1.buffer.equals(TEST_PNG), true);
  assert.deepEqual(urls, ['https://example.test/v1/images/generations', 'https://example.test/v1/chat/completions']);

  // 第二次调用直接走 /chat/completions，不再浪费一次 404
  const r2 = await providers.generateOnceDetailed(c, { prompt: '第二朵云', size: '1024x1024' });
  assert.equal(r2.protocol, 'chat');
  assert.equal(urls.length, 3);
  assert.equal(urls[2], 'https://example.test/v1/chat/completions');

  // 更新接口配置后清除内存偏好
  providers.update(ids[0], { protocol: 'auto' }, null);
  await providers.generateOnceDetailed(next()[0], { prompt: '第三朵云', size: '1024x1024' });
  assert.equal(urls[3], 'https://example.test/v1/images/generations');
});

test('auto 协议按接口+模型粒度隔离，同接口混配 gemini 与 gpt-image 互不影响', async (t) => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    seen.push({ path: new URL(u).pathname, model: body.model });
    if (body.model === 'gemini-3-pro-image' && u.endsWith('/images/generations')) {
      return new Response(JSON.stringify({ error: { message: 'model gemini-3-pro-image is only supported on /v1/chat/completions' } }), { status: 503 });
    }
    if (body.model === 'gpt-image-2.6-flare' && u.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ error: { message: 'model gpt-image-2.6-flare is only supported on /v1/images/generations and /v1/images/edits' } }), { status: 503 });
    }
    if (u.endsWith('/chat/completions')) {
      return Response.json({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${TEST_PNG_B64}` } }] } }] });
    }
    return Response.json({ data: [{ b64_json: TEST_PNG_B64 }] });
  };
  const { providers, next } = setup(t, [{ models: 'gemini-3-pro-image,gpt-image-2.6-flare', protocol: 'auto' }], { fetchImpl });
  const candidates = next();
  const gem = candidates.find((c) => c.model === 'gemini-3-pro-image');
  const gpt = candidates.find((c) => c.model === 'gpt-image-2.6-flare');

  // gemini 降级到 /chat/completions 并记住自身偏好
  assert.equal((await providers.generateOnceDetailed(gem, { prompt: 'a', size: '1024x1024' })).protocol, 'chat');
  // 同一接口下的 gpt-image-2.6-flare 依然走 /images/generations，不受 gemini 影响
  assert.equal((await providers.generateOnceDetailed(gpt, { prompt: 'b', size: '1024x1024' })).protocol, 'images');
  // 再次调用 gemini 直接走 /chat/completions
  assert.equal((await providers.generateOnceDetailed(gem, { prompt: 'c', size: '1024x1024' })).protocol, 'chat');

  assert.deepEqual(seen, [
    { path: '/v1/images/generations', model: 'gemini-3-pro-image' },
    { path: '/v1/chat/completions', model: 'gemini-3-pro-image' },
    { path: '/v1/images/generations', model: 'gpt-image-2.6-flare' },
    { path: '/v1/chat/completions', model: 'gemini-3-pro-image' }
  ]);
});

test('test() 能识别 CLIProxyAPI 响应头，testGenerate() 返回预览图并写入 test:* attempts 记录', async (t) => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'gemini-3-pro-image-preview' }] }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'access-control-expose-headers': 'X-CPA-TRACE-ID, X-CPA-VERSION'
        }
      });
    }
    if (u.endsWith('/chat/completions')) {
      return Response.json({
        choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${TEST_PNG_B64}` } }] } }]
      });
    }
    return new Response('404 page not found', { status: 404 });
  };
  const { db, providers, ids } = setup(t, [{ models: 'gemini-3-pro-image-preview', protocol: 'auto' }], { fetchImpl });
  const images = createImages({ imageDir: '', uploadDir: '' });

  const conn = await providers.test(ids[0]);
  assert.equal(conn.ok, true);
  assert.equal(conn.detected, 'CLIProxyAPI');

  const gen = await providers.testGenerate(ids[0], { prompt: '测试猫', size: '1024x1024' }, images);
  assert.equal(gen.ok, true);
  assert.equal(gen.protocol, 'chat');
  assert.equal(gen.width, 96);
  assert.equal(gen.height, 128);
  assert.ok(gen.preview.startsWith('data:image/webp;base64,'));

  const row = db.prepare('SELECT generation_id, ok, model FROM attempts ORDER BY id DESC LIMIT 1').get();
  assert.ok(row.generation_id.startsWith('test:'));
  assert.equal(row.ok, 1);
  assert.equal(row.model, 'gemini-3-pro-image-preview');
});

test('lookupModels() 支持未保存的临时地址/密钥和已保存接口复用密钥，返回全部与疑似生图模型', async (t) => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), auth: init.headers?.Authorization });
    if (String(url).startsWith('https://err.test')) return new Response('bad gateway', { status: 502 });
    return new Response(JSON.stringify({
      data: [
        { id: 'gpt-4o' },
        { id: 'gpt-image-2.6-flare' },
        { id: 'flux-pro' },
        { id: 'gpt-image-2.6-flare' },
        { id: 'claude-sonnet' }
      ]
    }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-cpa-version': '1.2.3' }
    });
  };
  const { providers, ids } = setup(t, [{ name: 'saved', baseUrl: 'https://saved.test/v1', apiKey: 'saved-secret', models: 'gpt-image-2.6-flare' }], { fetchImpl });

  // 新建接口尚未保存时直接传 baseUrl + apiKey 查找
  const fresh = await providers.lookupModels({ baseUrl: 'https://new.test/v1/', apiKey: 'temp-key' });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.detected, 'CLIProxyAPI');
  assert.equal(fresh.total, 4);
  assert.deepEqual(fresh.models, ['gpt-4o', 'gpt-image-2.6-flare', 'flux-pro', 'claude-sonnet']);
  assert.deepEqual(fresh.imageModels, ['gpt-image-2.6-flare', 'flux-pro']);
  assert.deepEqual(seen[0], { url: 'https://new.test/v1/models', auth: 'Bearer temp-key' });

  // 已保存接口留空密钥时复用已存密钥
  const byId = await providers.lookupModels({ id: ids[0] });
  assert.equal(byId.ok, true);
  assert.deepEqual(seen[1], { url: 'https://saved.test/v1/models', auth: 'Bearer saved-secret' });

  // 上游失败返回 ok: false
  const failed = await providers.lookupModels({ baseUrl: 'https://err.test/v1', apiKey: 'k' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /502/);

  // 校验非法地址与不存在 ID
  await assert.rejects(() => providers.lookupModels({ baseUrl: 'not-a-url', apiKey: 'k' }), { status: 400 });
  await assert.rejects(() => providers.lookupModels({ id: 9999 }), { status: 404 });
});
