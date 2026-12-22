import { badRequest, notFound } from '../shared/errors.js';
import { audit, maskKey, now, shortId } from '../shared/util.js';

// 717333 等中转站前面有 Cloudflare，不带 User-Agent 会被拦
const UA = 'Mozilla/5.0 haowu-image';
const GEN_TIMEOUT_MS = 300_000;
const FATAL_COOLDOWN_MS = 15 * 60_000;
const RATE_LIMIT_BACKOFF_MS = [2 * 60_000, 4 * 60_000, 8 * 60_000, 10 * 60_000];
const TRANSIENT_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
const STATS_RANGES = { '24h': 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000, all: 0 };
const PROTOCOLS = new Set(['auto', 'images', 'chat']);
const DEFAULT_TEST_PROMPT = '一只坐在阳光窗台上的橘猫，温暖简约插画风格';
const IMAGE_MODEL_RE = /image|img|dall|seedream|flux|banana|imagen|kling|grok|midjourney|\bmj\b|ideogram|wanx|cogview|recraft|kolors|jimeng|sd3|sdxl|stable-diffusion|kontext|hidream|bagel/i;
const FATAL_ERR_RE = /invalid[_\s-]*api[_\s-]*key|unauthorized|authentication|insufficient[_\s-]*quota|quota[_\s-]*exceeded|billing|account.*disabled|余额不足|欠费|无效.*密钥/i;
const RATE_LIMIT_ERR_RE = /rate[_\s-]*limit|too many requests|限流|请求过于频繁|频率限制/i;
const ASPECT_RATIOS = [
  ['1:1', 1], ['2:3', 2 / 3], ['3:2', 3 / 2], ['3:4', 3 / 4], ['4:3', 4 / 3],
  ['4:5', 4 / 5], ['5:4', 5 / 4], ['9:16', 9 / 16], ['16:9', 16 / 9], ['21:9', 21 / 9]
];

function classifyFailure(err) {
  const status = err?.status;
  const msg = String(err?.message || err || '');
  if ([401, 402, 403].includes(status) || FATAL_ERR_RE.test(msg)) {
    return { level: 'fatal', label: '鉴权/欠费', reason: msg.slice(0, 120) };
  }
  if (status === 429 || RATE_LIMIT_ERR_RE.test(msg)) {
    return { level: 'rate_limit', label: '触发限流', reason: msg.slice(0, 120) };
  }
  return { level: 'transient', label: '临时异常', reason: msg.slice(0, 120) };
}

function cooldownDuration(level, strikes) {
  if (level === 'fatal') return FATAL_COOLDOWN_MS;
  const table = level === 'rate_limit' ? RATE_LIMIT_BACKOFF_MS : TRANSIENT_BACKOFF_MS;
  return table[Math.min(Math.max(strikes - 1, 0), table.length - 1)];
}

function rangeSince(range) {
  const ms = STATS_RANGES[range] ?? 0;
  return ms ? new Date(Date.now() - ms).toISOString() : null;
}

function sizeToAspectRatio(size) {
  const m = /^(\d{3,4})x(\d{3,4})$/i.exec(String(size || '').trim());
  if (!m) return '';
  const target = Number(m[1]) / Number(m[2]);
  let best = ASPECT_RATIOS[0][0];
  let bestDiff = Infinity;
  for (const [label, ratio] of ASPECT_RATIOS) {
    const diff = Math.abs(Math.log(ratio / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = label;
    }
  }
  return best;
}

function parseSsePayload(text) {
  if (!/(^|\n)\s*data:\s*/.test(text)) return null;
  const images = [];
  const parts = [];
  const textChunks = [];
  let parsedAny = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    parsedAny = true;
    for (const ch of chunk.choices || []) {
      const msg = ch.delta || ch.message || {};
      if (Array.isArray(msg.images)) images.push(...msg.images);
      if (Array.isArray(msg.content)) parts.push(...msg.content);
      else if (typeof msg.content === 'string') textChunks.push(msg.content);
    }
  }
  if (!parsedAny) return null;
  const message = {};
  if (images.length) message.images = images;
  if (parts.length) message.content = [...parts, ...(textChunks.length ? [{ type: 'text', text: textChunks.join('') }] : [])];
  else message.content = textChunks.join('');
  return { choices: [{ message }] };
}

function parsePayload(text) {
  try {
    return JSON.parse(text);
  } catch {
    return parseSsePayload(text);
  }
}

function decodeDataUri(uri) {
  const m = /^data:image\/[a-zA-Z0-9.+-]+(?:;[^,;]+)*;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(uri || '').trim());
  return m ? Buffer.from(m[1].replace(/\s+/g, ''), 'base64') : null;
}

function extractFromString(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const dataUri = s.match(/data:image\/[a-zA-Z0-9.+-]+(?:;[^,;]+)*;base64,[A-Za-z0-9+/=\r\n]+/i);
  if (dataUri) {
    const buf = decodeDataUri(dataUri[0]);
    if (buf) return { buffer: buf };
  }
  const mdUrl = s.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i);
  if (mdUrl) return { url: mdUrl[1] };
  if (/^https?:\/\/\S+$/i.test(s)) return { url: s };
  return null;
}

function extractFromItem(item) {
  if (!item) return null;
  if (typeof item === 'string') return extractFromString(item);
  if (typeof item !== 'object') return null;
  if (item.b64_json) return { buffer: Buffer.from(String(item.b64_json).replace(/\s+/g, ''), 'base64') };
  if (item.inline_data?.data) return { buffer: Buffer.from(String(item.inline_data.data).replace(/\s+/g, ''), 'base64') };
  if (item.inlineData?.data) return { buffer: Buffer.from(String(item.inlineData.data).replace(/\s+/g, ''), 'base64') };
  if (item.source?.data && item.source?.type === 'base64') {
    return { buffer: Buffer.from(String(item.source.data).replace(/\s+/g, ''), 'base64') };
  }
  const rawUrl = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url || item.url;
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    const buf = decodeDataUri(rawUrl);
    if (buf) return { buffer: buf };
    if (/^https?:\/\//i.test(rawUrl.trim())) return { url: rawUrl.trim() };
  }
  if (item.type === 'image' && typeof item.data === 'string' && item.data.length > 64) {
    const buf = decodeDataUri(item.data);
    return { buffer: buf || Buffer.from(item.data.replace(/\s+/g, ''), 'base64') };
  }
  if (typeof item.text === 'string') return extractFromString(item.text);
  return null;
}

function extractImageSource(data) {
  if (Array.isArray(data?.data)) {
    for (const item of data.data) {
      const found = extractFromItem(item);
      if (found) return found;
    }
  }
  const textReplies = [];
  if (Array.isArray(data?.choices)) {
    for (const choice of data.choices) {
      const msg = choice?.message || choice?.delta;
      if (!msg) continue;
      if (Array.isArray(msg.images)) {
        for (const img of msg.images) {
          const found = extractFromItem(img);
          if (found) return found;
        }
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          const found = extractFromItem(part);
          if (found) return found;
          if (typeof part?.text === 'string' && part.text.trim()) textReplies.push(part.text.trim());
        }
      } else if (typeof msg.content === 'string') {
        const found = extractFromString(msg.content);
        if (found) return found;
        if (msg.content.trim()) textReplies.push(msg.content.trim());
      }
    }
  }
  if (Array.isArray(data?.candidates)) {
    for (const cand of data.candidates) {
      for (const part of cand?.content?.parts || []) {
        const found = extractFromItem(part);
        if (found) return found;
        if (typeof part?.text === 'string' && part.text.trim()) textReplies.push(part.text.trim());
      }
    }
  }
  return { textReply: textReplies.join(' ').replace(/\s+/g, ' ').slice(0, 180) };
}

function shouldFallbackToChat(err) {
  if (!err) return false;
  if ([404, 405, 501].includes(err.status)) return true;
  if ([400, 503].includes(err.status) && /(unsupported endpoint|not support.*images|only supported on.*chat|use \/v1\/chat\/completions|chat\/completions|unknown url|invalid url|route not found|endpoint not found|image generation is disabled)/i.test(err.message)) {
    return true;
  }
  return false;
}

function shouldRetryPlainChat(err) {
  return err?.status === 400 && /(image_config|modalities|unknown field|unrecognized|additional properties|invalid.*parameter)/i.test(err.message);
}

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
    const cooling = (c) => (cooldown.get(c.key)?.until || 0) > nowMs;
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
  const preferChat = new Set();
  const clearPreferChat = (providerId) => {
    const prefix = `${providerId}:`;
    for (const key of preferChat) if (key.startsWith(prefix)) preferChat.delete(key);
  };
  const rotateText = createRotation(cooldown);
  const rotateEdit = createRotation(cooldown);

  const list = () => db.prepare('SELECT * FROM providers ORDER BY sort, id').all();
  const get = (id) => db.prepare('SELECT * FROM providers WHERE id = ?').get(id);

  function validate(input, old) {
    const name = String(input.name ?? old?.name ?? '').trim();
    const baseUrl = String(input.baseUrl ?? old?.base_url ?? '').trim().replace(/\/+$/, '');
    const apiKey = input.apiKey ? String(input.apiKey).trim() : old?.api_key;
    const models = String(input.models ?? old?.models ?? '').split(',').map((s) => s.trim()).filter(Boolean).join(',');
    const protocol = String(input.protocol ?? old?.protocol ?? 'auto').trim().toLowerCase();
    if (!name || name.length > 40) throw badRequest('名称 1–40 字');
    if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(baseUrl)) throw badRequest('接口地址要以 http(s):// 开头，一般以 /v1 结尾');
    if (!apiKey) throw badRequest('要填密钥');
    if (!models) throw badRequest('至少填一个模型');
    if (!PROTOCOLS.has(protocol)) throw badRequest('协议模式只能是 auto、images 或 chat');
    return {
      name, baseUrl, apiKey, models, protocol,
      enabled: input.enabled === undefined ? (old?.enabled ?? 1) : (input.enabled ? 1 : 0),
      supportsEdit: input.supportsEdit === undefined ? (old?.supports_edit ?? 1) : (input.supportsEdit ? 1 : 0),
      sort: input.sort === undefined ? (old?.sort ?? list().length) : Number(input.sort) || 0
    };
  }

  function eligible(needEdit) {
    return list().filter((p) => p.enabled && (!needEdit || p.supports_edit));
  }

  async function callRaw(provider, path, init, timeoutMs = GEN_TIMEOUT_MS) {
    const res = await fetchImpl(provider.base_url + path, {
      ...init,
      headers: { 'User-Agent': UA, Authorization: `Bearer ${provider.api_key}`, ...init.headers },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    const data = parsePayload(text);
    if (!res.ok || !data) {
      const msg = data?.error?.message || data?.error || data?.message || text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 240);
      const err = new Error(`HTTP ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 200) || '空响应'}`);
      err.status = res.status;
      throw err;
    }
    return { data, headers: res.headers };
  }

  async function call(provider, path, init, timeoutMs = GEN_TIMEOUT_MS) {
    return (await callRaw(provider, path, init, timeoutMs)).data;
  }

  async function resolveImageBuffer(data) {
    const found = extractImageSource(data);
    if (found.buffer) return found.buffer;
    if (found.url) {
      const res = await fetchImpl(found.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`下载结果图失败 HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    if (found.textReply) throw new Error(`接口没返回图片（模型回复：${found.textReply}）`);
    throw new Error(`接口没返回图片：${JSON.stringify(data).slice(0, 220)}`);
  }

  async function generateViaImages(provider, model, { prompt, size, refs = [] }) {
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
    return resolveImageBuffer(data);
  }

  /** CLIProxyAPI / Chat Completions 生图与改图：POST /chat/completions，参考图走 image_url data URI */
  async function generateViaChat(provider, model, { prompt, size, refs = [] }) {
    const content = refs.length
      ? [
          ...refs.map((r) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${r.buffer.toString('base64')}` } })),
          { type: 'text', text: prompt }
        ]
      : prompt;
    const aspectRatio = sizeToAspectRatio(size);
    const baseBody = {
      model,
      stream: false,
      messages: [{ role: 'user', content }]
    };
    const body = {
      ...baseBody,
      modalities: ['image', 'text'],
      ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {})
    };
    let data;
    try {
      data = await call(provider, '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (err) {
      if (!shouldRetryPlainChat(err)) throw err;
      data = await call(provider, '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(baseBody)
      });
    }
    return resolveImageBuffer(data);
  }

  /** 调一次接口出一张图，返回图片 Buffer 及实际生效的协议（images / chat） */
  async function generateOnceDetailed({ provider, model }, { prompt, size, refs = [] }) {
    const mode = provider.protocol || 'auto';
    const comboKey = `${provider.id}:${model}`;
    if (mode === 'chat' || (mode === 'auto' && preferChat.has(comboKey))) {
      return { buffer: await generateViaChat(provider, model, { prompt, size, refs }), protocol: 'chat' };
    }
    if (mode === 'images') {
      return { buffer: await generateViaImages(provider, model, { prompt, size, refs }), protocol: 'images' };
    }
    // auto：按「接口 + 模型」粒度优先标准 /images/*，遇到 404/405/501 或明确不支持时自动切换 /chat/completions
    try {
      return { buffer: await generateViaImages(provider, model, { prompt, size, refs }), protocol: 'images' };
    } catch (err) {
      if (!shouldFallbackToChat(err)) throw err;
      preferChat.add(comboKey);
      return { buffer: await generateViaChat(provider, model, { prompt, size, refs }), protocol: 'chat' };
    }
  }

  async function generateOnce(candidate, opts) {
    return (await generateOnceDetailed(candidate, opts)).buffer;
  }

  const hostOf = (p) => {
    try {
      return new URL(p.base_url).host;
    } catch {
      return p.base_url;
    }
  };

  return {
    hasCandidates: ({ needEdit }) => eligible(needEdit).length > 0,
    nextCandidates({ needEdit }) {
      const rotate = needEdit ? rotateEdit : rotateText;
      return rotate(eligible(needEdit));
    },
    generateOnce,
    generateOnceDetailed,
    markFailed(c, err) {
      const prev = cooldown.get(c.key);
      const strikes = (prev?.strikes || 0) + 1;
      const info = classifyFailure(err);
      const ms = cooldownDuration(info.level, strikes);
      cooldown.set(c.key, { until: Date.now() + ms, level: info.level, label: info.label, reason: info.reason, strikes });
    },
    markOk: (c) => cooldown.delete(c.key),
    clearCooldown(providerId, adminId) {
      if (providerId !== undefined && providerId !== null) {
        if (!get(providerId)) throw notFound('接口不存在');
        const prefix = `${providerId}:`;
        for (const key of cooldown.keys()) if (key.startsWith(prefix)) cooldown.delete(key);
        audit(db, adminId, 'provider.reset_cooldown', { id: providerId });
        return;
      }
      cooldown.clear();
      audit(db, adminId, 'provider.reset_cooldown', { all: true });
    },
    hostOf,

    forAdmin({ range = 'all' } = {}) {
      const t = Date.now();
      const since = rangeSince(range);
      const whereTime = since ? 'AND created_at >= ?' : '';
      const timeArgs = since ? [since] : [];
      const rows = db.prepare(`
        SELECT provider_id,
               COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN ok != 0 THEN 1 ELSE 0 END), 0) AS ok,
               COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed,
               CAST(AVG(CASE WHEN ok != 0 THEN ms END) AS INTEGER) AS avgMs
        FROM attempts
        WHERE provider_id IS NOT NULL ${whereTime}
        GROUP BY provider_id
      `).all(...timeArgs);
      const byId = new Map(rows.map((r) => [r.provider_id, { total: r.total, ok: r.ok, failed: r.failed, avgMs: r.avgMs ?? null }]));

      const modelRows = db.prepare(`
        SELECT provider_id,
               model,
               COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN ok != 0 THEN 1 ELSE 0 END), 0) AS ok,
               COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed,
               CAST(AVG(CASE WHEN ok != 0 THEN ms END) AS INTEGER) AS avgMs,
               MAX(created_at) AS lastAt,
               (SELECT a2.error FROM attempts a2
                WHERE a2.provider_id = attempts.provider_id AND a2.model = attempts.model AND a2.ok = 0 ${since ? 'AND a2.created_at >= ?' : ''}
                ORDER BY a2.id DESC LIMIT 1) AS lastError
        FROM attempts
        WHERE provider_id IS NOT NULL ${whereTime}
        GROUP BY provider_id, model
        ORDER BY total DESC, model ASC
      `).all(...(since ? [since, since] : []));
      const modelsById = new Map();
      for (const r of modelRows) {
        let arr = modelsById.get(r.provider_id);
        if (!arr) {
          arr = [];
          modelsById.set(r.provider_id, arr);
        }
        arr.push({
          model: r.model,
          total: r.total,
          ok: r.ok,
          failed: r.failed,
          avgMs: r.avgMs ?? null,
          lastAt: r.lastAt,
          lastError: r.lastError || ''
        });
      }

      return list().map((p) => {
        const coolingDetails = [];
        for (const m of p.models.split(',')) {
          const entry = cooldown.get(`${p.id}:${m}`);
          if (entry && entry.until > t) {
            coolingDetails.push({
              model: m,
              level: entry.level,
              label: entry.label,
              reason: entry.reason,
              strikes: entry.strikes,
              remainingSec: Math.max(1, Math.ceil((entry.until - t) / 1000))
            });
          }
        }
        return {
          id: p.id, name: p.name, baseUrl: p.base_url, apiKey: maskKey(p.api_key), models: p.models,
          protocol: p.protocol || 'auto',
          enabled: Boolean(p.enabled), supportsEdit: Boolean(p.supports_edit), sort: p.sort,
          cooling: coolingDetails.map((c) => c.model),
          coolingDetails,
          stats: byId.get(p.id) || { total: 0, ok: 0, failed: 0, avgMs: null },
          modelStats: modelsById.get(p.id) || []
        };
      });
    },
    callSummary({ range = 'all' } = {}) {
      const since = rangeSince(range);
      const row = db.prepare(`
        SELECT COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN ok != 0 THEN 1 ELSE 0 END), 0) AS ok,
               COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed,
               CAST(AVG(CASE WHEN ok != 0 THEN ms END) AS INTEGER) AS avgMs
        FROM attempts
        ${since ? 'WHERE created_at >= ?' : ''}
      `).get(...(since ? [since] : []));
      return { total: row?.total || 0, ok: row?.ok || 0, failed: row?.failed || 0, avgMs: row?.avgMs ?? null };
    },
    create(input, adminId) {
      const v = validate(input);
      const t = now();
      const id = Number(db.prepare(`
        INSERT INTO providers (name, base_url, api_key, models, protocol, enabled, supports_edit, sort, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(v.name, v.baseUrl, v.apiKey, v.models, v.protocol, v.enabled, v.supportsEdit, v.sort, t, t).lastInsertRowid);
      audit(db, adminId, 'provider.create', { id, name: v.name, protocol: v.protocol });
      return id;
    },
    update(id, input, adminId) {
      const old = get(id);
      if (!old) throw notFound('接口不存在');
      const v = validate(input, old);
      clearPreferChat(id);
      db.prepare(`
        UPDATE providers SET name = ?, base_url = ?, api_key = ?, models = ?, protocol = ?, enabled = ?, supports_edit = ?, sort = ?, updated_at = ?
        WHERE id = ?
      `).run(v.name, v.baseUrl, v.apiKey, v.models, v.protocol, v.enabled, v.supportsEdit, v.sort, now(), id);
      audit(db, adminId, 'provider.update', { id, name: v.name, protocol: v.protocol });
    },
    remove(id, adminId) {
      clearPreferChat(id);
      if (!db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes) throw notFound('接口不存在');
      audit(db, adminId, 'provider.delete', { id });
    },
    reorder(ids, adminId) {
      const stmt = db.prepare('UPDATE providers SET sort = ? WHERE id = ?');
      ids.forEach((id, i) => stmt.run(i, Number(id)));
      audit(db, adminId, 'provider.reorder', { ids });
    },
    /** 从上游拉取 /models 并解析出完整模型列表、疑似生图模型和 CLIProxyAPI 标识 */
    async lookupModels(input = {}) {
      const old = input.id !== undefined && input.id !== '' && input.id !== null ? get(Number(input.id)) : null;
      if (input.id !== undefined && input.id !== '' && input.id !== null && !old) throw notFound('接口不存在');
      const baseUrl = String(input.baseUrl ?? old?.base_url ?? '').trim().replace(/\/+$/, '');
      const apiKey = String(input.apiKey || '').trim() || old?.api_key || '';
      if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(baseUrl)) throw badRequest('接口地址要以 http(s):// 开头，一般以 /v1 结尾');
      if (!apiKey) throw badRequest('要填密钥');
      const t = Date.now();
      try {
        const { data, headers } = await callRaw({ base_url: baseUrl, api_key: apiKey }, '/models', { method: 'GET' }, 20_000);
        const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
        const ids = [...new Set(rawList.map((m) => String(typeof m === 'string' ? m : (m?.id ?? m?.name ?? '')).trim()).filter(Boolean))];
        const expose = headers?.get?.('access-control-expose-headers') || '';
        const isCliProxy = Boolean(headers?.get?.('x-cpa-version') || /X-CPA-/i.test(expose));
        return {
          ok: true,
          ms: Date.now() - t,
          detected: isCliProxy ? 'CLIProxyAPI' : null,
          models: ids,
          imageModels: ids.filter((m) => IMAGE_MODEL_RE.test(m)),
          total: ids.length
        };
      } catch (err) {
        return {
          ok: false,
          ms: Date.now() - t,
          error: err.name === 'TimeoutError' ? '连接超时（20s）' : err.message
        };
      }
    },
    /** 测试连接：拉 /models，看配的模型在不在里面（不出图、不花钱），顺便识别 CLIProxyAPI */
    async test(id) {
      const p = get(id);
      if (!p) throw notFound('接口不存在');
      const r = await this.lookupModels({ id: p.id });
      if (!r.ok) return { ok: false, ms: r.ms, error: r.error };
      const ids = r.models;
      const missing = ids.length ? p.models.split(',').filter((m) => !ids.includes(m)) : [];
      return {
        ok: true,
        ms: r.ms,
        protocol: p.protocol || 'auto',
        detected: r.detected,
        models: r.imageModels,
        allModels: ids,
        total: ids.length,
        missing
      };
    },
    /** 批量测试所有接口连通性（受控并发 5） */
    async testAll({ onlyEnabled = false } = {}) {
      const targets = list().filter((p) => !onlyEnabled || p.enabled);
      const results = new Array(targets.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length) {
          const idx = cursor;
          cursor += 1;
          const p = targets[idx];
          const res = await this.test(p.id);
          results[idx] = { id: p.id, name: p.name, enabled: Boolean(p.enabled), ...res };
        }
      };
      await Promise.all(Array.from({ length: Math.min(5, targets.length) }, worker));
      return results;
    },
    /** 真实测试生图：调一次指定接口并校验返回图片，返回内存缩略图与详细结果，记录到 attempts */
    async testGenerate(id, { model, prompt, size } = {}, images) {
      const p = get(id);
      if (!p) throw notFound('接口不存在');
      const availableModels = p.models.split(',').map((s) => s.trim()).filter(Boolean);
      const chosenModel = String(model || '').trim() || availableModels[0];
      if (!chosenModel) throw badRequest('该接口未配置模型');
      const chosenPrompt = String(prompt || '').trim().slice(0, 1000) || DEFAULT_TEST_PROMPT;
      const rawSize = String(size || '').trim();
      const chosenSize = /^\d{3,4}x\d{3,4}$/.test(rawSize) ? rawSize : '1024x1024';
      const host = hostOf(p);
      const testId = `test:${shortId(8)}`;
      const t = Date.now();
      try {
        const { buffer, protocol } = await generateOnceDetailed({ provider: p, model: chosenModel }, {
          prompt: chosenPrompt, size: chosenSize, refs: []
        });
        const meta = await images.verifyGenerated(buffer, { minSide: 32 });
        const preview = await images.makeTestPreview(buffer);
        const ms = Date.now() - t;
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
          .run(testId, p.id, host, chosenModel, ms, now());
        return {
          ok: true,
          ms,
          model: chosenModel,
          protocol,
          width: meta.width,
          height: meta.height,
          format: meta.format,
          bytes: buffer.length,
          preview
        };
      } catch (err) {
        const ms = Date.now() - t;
        const reason = err.name === 'TimeoutError' ? '接口超时' : err.message;
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, error, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
          .run(testId, p.id, host, chosenModel, ms, reason.slice(0, 1000), now());
        return {
          ok: false,
          ms,
          model: chosenModel,
          protocol: p.protocol || 'auto',
          error: reason
        };
      }
    },
    /** 近 24 小时各接口成功率、平均耗时及最近一次报错 */
    stats() {
      const since = new Date(Date.now() - 86400_000).toISOString();
      return db.prepare(`
        SELECT provider, model, COUNT(*) AS total, SUM(ok) AS ok, CAST(AVG(CASE WHEN ok THEN ms END) AS INTEGER) AS avgMs,
               MAX(created_at) AS lastAt,
               (SELECT a2.error FROM attempts a2 WHERE a2.provider = attempts.provider AND a2.model = attempts.model AND a2.ok = 0 AND a2.created_at >= ? ORDER BY a2.id DESC LIMIT 1) AS lastError
        FROM attempts WHERE created_at >= ? GROUP BY provider, model ORDER BY total DESC
      `).all(since, since);
    }
  };
}
