import { badRequest, notFound } from '../shared/errors.js';
import { audit, maskKey, now } from '../shared/util.js';

// 717333 等中转站前面有 Cloudflare，不带 User-Agent 会被拦
const UA = 'Mozilla/5.0 haowu-image';
const GEN_TIMEOUT_MS = 300_000;
const COOLDOWN_MS = 120_000;

function rotateAfter(items, index) {
  const start = index + 1;
  return [...items.slice(start), ...items.slice(0, start)];
}

// 每轮从每个接口取一个模型，避免某个接口的多个模型耗尽整张图的尝试次数。
function interleave(groups) {
  const rounds = [];
  for (const group of groups) {
    for (const [index, candidate] of group.entries()) (rounds[index] ??= []).push(candidate);
  }
  return rounds.flat();
}

function createRotation(cooldown) {
  let lastProviderId;
  const lastModels = new Map();

  function modelsFor(provider) {
    const models = [...new Set(provider.models.split(','))];
    const index = models.indexOf(lastModels.get(provider.id));
    return rotateAfter(models, index).map((model) => ({ provider, model, key: `${provider.id}:${model}` }));
  }

  return (providers) => {
    const index = providers.findIndex((p) => p.id === lastProviderId);
    const groups = rotateAfter(providers, index).map(modelsFor);
    const nowMs = Date.now();
    const cooling = (c) => cooldown.get(c.key) > nowMs;
    const ordered = [
      ...interleave(groups.map((group) => group.filter((c) => !cooling(c)))),
      ...interleave(groups.map((group) => group.filter(cooling)))
    ];
    // 在首次异步请求前确定本张图的起点。后续重试不占下一张图的轮次。
    const first = ordered[0];
    if (first) {
      lastProviderId = first.provider.id;
      lastModels.set(lastProviderId, first.model);
    }
    return ordered;
  };
}

/** 文生图和改图各自轮换，共享接口与模型组合的冷却状态。 */
export function createProviders(db, { fetchImpl = fetch } = {}) {
  const cooldown = new Map();
  const rotateText = createRotation(cooldown);
  const rotateEdit = createRotation(cooldown);

  const list = () => db.prepare('SELECT * FROM providers ORDER BY sort, id').all();
  const get = (id) => db.prepare('SELECT * FROM providers WHERE id = ?').get(id);

  function validate(input, old) {
    const name = String(input.name ?? old?.name ?? '').trim();
    const baseUrl = String(input.baseUrl ?? old?.base_url ?? '').trim().replace(/\/+$/, '');
    const apiKey = input.apiKey ? String(input.apiKey).trim() : old?.api_key;
    const models = String(input.models ?? old?.models ?? '').split(',').map((s) => s.trim()).filter(Boolean).join(',');
    if (!name || name.length > 40) throw badRequest('名称 1–40 字');
    if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(baseUrl)) throw badRequest('接口地址要以 http(s):// 开头，一般以 /v1 结尾');
    if (!apiKey) throw badRequest('要填密钥');
    if (!models) throw badRequest('至少填一个模型');
    return {
      name, baseUrl, apiKey, models,
      enabled: input.enabled === undefined ? (old?.enabled ?? 1) : (input.enabled ? 1 : 0),
      supportsEdit: input.supportsEdit === undefined ? (old?.supports_edit ?? 1) : (input.supportsEdit ? 1 : 0),
      sort: input.sort === undefined ? (old?.sort ?? list().length) : Number(input.sort) || 0
    };
  }

  function eligible(needEdit) {
    return list().filter((p) => p.enabled && (!needEdit || p.supports_edit));
  }

  async function call(provider, path, init, timeoutMs = GEN_TIMEOUT_MS) {
    const res = await fetchImpl(provider.base_url + path, {
      ...init,
      headers: { 'User-Agent': UA, Authorization: `Bearer ${provider.api_key}`, ...init.headers },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!res.ok || !data) {
      const msg = data?.error?.message || data?.message || text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200);
      throw new Error(`HTTP ${res.status}: ${msg || '空响应'}`);
    }
    return data;
  }

  /** 调一次接口出一张图：没有参考图走 /images/generations，有参考图走 /images/edits（multipart，image[]） */
  async function generateOnce({ provider, model }, { prompt, size, refs = [] }) {
    let data;
    if (refs.length) {
      const form = new FormData();
      form.append('model', model);
      form.append('prompt', prompt);
      form.append('size', size);
      form.append('n', '1');
      for (const r of refs) form.append('image[]', new Blob([r.buffer], { type: 'image/png' }), r.name);
      data = await call(provider, '/images/edits', { method: 'POST', body: form });
    } else {
      data = await call(provider, '/images/generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, size, n: 1 })
      });
    }
    const item = data.data?.[0];
    if (item?.b64_json) return Buffer.from(item.b64_json, 'base64');
    if (item?.url) {
      const res = await fetchImpl(item.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`下载结果图失败 HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    throw new Error(`接口没返回图片：${JSON.stringify(data).slice(0, 200)}`);
  }

  return {
    hasCandidates: ({ needEdit }) => eligible(needEdit).length > 0,
    nextCandidates({ needEdit }) {
      const rotate = needEdit ? rotateEdit : rotateText;
      return rotate(eligible(needEdit));
    },
    generateOnce,
    markFailed: (c) => cooldown.set(c.key, Date.now() + COOLDOWN_MS),
    markOk: (c) => cooldown.delete(c.key),
    hostOf: (p) => {
      try {
        return new URL(p.base_url).host;
      } catch {
        return p.base_url;
      }
    },

    forAdmin() {
      const t = Date.now();
      return list().map((p) => ({
        id: p.id, name: p.name, baseUrl: p.base_url, apiKey: maskKey(p.api_key), models: p.models,
        enabled: Boolean(p.enabled), supportsEdit: Boolean(p.supports_edit), sort: p.sort,
        cooling: p.models.split(',').filter((m) => cooldown.get(`${p.id}:${m}`) > t)
      }));
    },
    create(input, adminId) {
      const v = validate(input);
      const t = now();
      const id = Number(db.prepare(`
        INSERT INTO providers (name, base_url, api_key, models, enabled, supports_edit, sort, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(v.name, v.baseUrl, v.apiKey, v.models, v.enabled, v.supportsEdit, v.sort, t, t).lastInsertRowid);
      audit(db, adminId, 'provider.create', { id, name: v.name });
      return id;
    },
    update(id, input, adminId) {
      const old = get(id);
      if (!old) throw notFound('接口不存在');
      const v = validate(input, old);
      db.prepare(`
        UPDATE providers SET name = ?, base_url = ?, api_key = ?, models = ?, enabled = ?, supports_edit = ?, sort = ?, updated_at = ?
        WHERE id = ?
      `).run(v.name, v.baseUrl, v.apiKey, v.models, v.enabled, v.supportsEdit, v.sort, now(), id);
      audit(db, adminId, 'provider.update', { id, name: v.name });
    },
    remove(id, adminId) {
      if (!db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes) throw notFound('接口不存在');
      audit(db, adminId, 'provider.delete', { id });
    },
    reorder(ids, adminId) {
      const stmt = db.prepare('UPDATE providers SET sort = ? WHERE id = ?');
      ids.forEach((id, i) => stmt.run(i, Number(id)));
      audit(db, adminId, 'provider.reorder', { ids });
    },
    /** 测试连接：拉 /models，看配的模型在不在里面（不出图、不花钱） */
    async test(id) {
      const p = get(id);
      if (!p) throw notFound('接口不存在');
      const t = Date.now();
      try {
        const data = await call(p, '/models', { method: 'GET' }, 20_000);
        const ids = (data.data || []).map((m) => m.id);
        const missing = ids.length ? p.models.split(',').filter((m) => !ids.includes(m)) : [];
        return { ok: true, ms: Date.now() - t, models: ids.filter((m) => /image|dall|seedream|flux|banana|imagen|kling|grok/i.test(m)), missing };
      } catch (err) {
        return { ok: false, ms: Date.now() - t, error: err.message };
      }
    },
    /** 近 24 小时各接口成功率、平均耗时 */
    stats() {
      const since = new Date(Date.now() - 86400_000).toISOString();
      return db.prepare(`
        SELECT provider, model, COUNT(*) AS total, SUM(ok) AS ok, CAST(AVG(CASE WHEN ok THEN ms END) AS INTEGER) AS avgMs,
               MAX(created_at) AS lastAt
        FROM attempts WHERE created_at >= ? GROUP BY provider, model ORDER BY total DESC
      `).all(since);
    }
  };
}
