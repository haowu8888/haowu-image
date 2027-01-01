// 717333 等中转站前面有 Cloudflare，不带 User-Agent 会被拦
const UA = 'Mozilla/5.0 haowu-image';
const GEN_TIMEOUT_MS = 300_000;
const RESULT_TIMEOUT_MS = 120_000;
const ASPECT_RATIOS = [
  ['1:1', 1], ['2:3', 2 / 3], ['3:2', 3 / 2], ['3:4', 3 / 4], ['4:3', 4 / 3],
  ['4:5', 4 / 5], ['5:4', 5 / 4], ['9:16', 9 / 16], ['16:9', 16 / 9], ['21:9', 21 / 9]
];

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

export function createProviderClient(fetchImpl) {
  const preferChat = new Set();
  const clearPreferChat = (providerId) => {
    const prefix = `${providerId}:`;
    for (const key of preferChat) if (key.startsWith(prefix)) preferChat.delete(key);
  };

  function boundedSignal(signal, timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async function callRaw(provider, path, init, timeoutMs = GEN_TIMEOUT_MS) {
    const res = await fetchImpl(provider.base_url + path, {
      ...init,
      headers: { 'User-Agent': UA, Authorization: `Bearer ${provider.api_key}`, ...init.headers },
      signal: boundedSignal(init.signal, timeoutMs)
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

  async function resolveImageBuffer(data, signal) {
    const found = extractImageSource(data);
    if (found.buffer) return found.buffer;
    if (found.url) {
      const res = await fetchImpl(found.url, { headers: { 'User-Agent': UA }, signal: boundedSignal(signal, RESULT_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`下载结果图失败 HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    if (found.textReply) throw new Error(`接口没返回图片（模型回复：${found.textReply}）`);
    throw new Error(`接口没返回图片：${JSON.stringify(data).slice(0, 220)}`);
  }

  async function generateViaImages(provider, model, { prompt, size, refs = [], signal }) {
    let data;
    if (refs.length) {
      const form = new FormData();
      form.append('model', model);
      form.append('prompt', prompt);
      form.append('size', size);
      form.append('n', '1');
      for (const r of refs) form.append('image[]', new Blob([r.buffer], { type: 'image/png' }), r.name);
      data = await call(provider, '/images/edits', { method: 'POST', body: form, signal });
    } else {
      data = await call(provider, '/images/generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, size, n: 1 }), signal
      });
    }
    return resolveImageBuffer(data, signal);
  }

  /** CLIProxyAPI / Chat Completions 生图与改图：POST /chat/completions，参考图走 image_url data URI */
  async function generateViaChat(provider, model, { prompt, size, refs = [], signal }) {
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
        body: JSON.stringify(body), signal
      });
    } catch (err) {
      if (!shouldRetryPlainChat(err)) throw err;
      data = await call(provider, '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(baseBody), signal
      });
    }
    return resolveImageBuffer(data, signal);
  }

  /** 调一次接口出一张图，返回图片 Buffer 及实际生效的协议（images / chat） */
  async function generateOnceDetailed({ provider, model }, input) {
    const mode = provider.protocol || 'auto';
    const comboKey = `${provider.id}:${model}`;
    if (mode === 'chat' || (mode === 'auto' && preferChat.has(comboKey))) {
      return { buffer: await generateViaChat(provider, model, input), protocol: 'chat' };
    }
    if (mode === 'images') {
      return { buffer: await generateViaImages(provider, model, input), protocol: 'images' };
    }
    // auto：按「接口 + 模型」粒度优先标准 /images/*，遇到 404/405/501 或明确不支持时自动切换 /chat/completions
    try {
      return { buffer: await generateViaImages(provider, model, input), protocol: 'images' };
    } catch (err) {
      if (!shouldFallbackToChat(err)) throw err;
      preferChat.add(comboKey);
      return { buffer: await generateViaChat(provider, model, input), protocol: 'chat' };
    }
  }

  async function generateOnce(candidate, opts) {
    return (await generateOnceDetailed(candidate, opts)).buffer;
  }

  return { callRaw, generateOnce, generateOnceDetailed, clearPreferChat };
}
