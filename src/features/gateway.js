import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError, badRequest, notFound, tooManyRequests, unauthorized, unavailable } from '../shared/errors.js';
import { audit, now, shortId } from '../shared/util.js';

const MAX_PROMPT = 8000;
const MAX_REFS = 4;
const SIZE_RE = /^\d{3,4}x\d{3,4}$/;
const DEFAULT_SIZE = '1536x2048';
const RPM_WINDOW_MS = 60_000;

function sameSecret(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function hashKey(raw) {
  return createHash('sha256').update(String(raw)).digest('hex');
}

function previewKey(raw) {
  const s = String(raw);
  return s.length > 14 ? `${s.slice(0, 10)}…${s.slice(-4)}` : '****';
}

/**
 * 统一生图网关（OpenAI /v1/images/generations + /v1/images/edits 兼容）。
 * 供 article、ai-explainer、website 等内部系统统一调用，复用显影的多上游轮换、失败冷却与监控统计，
 * 不走通行证扣费，也不写入用户作品库或广场。
 */
export function createGateway({ db, config, settings, providers, images, log = console }) {
  const rpmHits = new Map();

  function hitRpm(keyId, limit) {
    if (!limit || limit <= 0) return;
    const t = Date.now();
    const list = (rpmHits.get(keyId) || []).filter((ts) => ts > t - RPM_WINDOW_MS);
    if (list.length >= limit) {
      throw tooManyRequests(`该网关密钥触发每分钟限流（上限 ${limit} 次/分钟），请稍后再试`);
    }
    list.push(t);
    rpmHits.set(keyId, list);
  }

  function hasAnyKey() {
    if ((config.gatewayApiKeys || []).length > 0) return true;
    if (settings.get('gateway')?.apiKey) return true;
    const row = db.prepare('SELECT 1 FROM gateway_keys LIMIT 1').get();
    return Boolean(row);
  }

  function authorize(req) {
    if (!hasAnyKey()) {
      throw unavailable('生图网关未配置密钥（请在后台「价格与规则」创建网关密钥或配置 GATEWAY_API_KEYS）', 'GATEWAY_NOT_CONFIGURED');
    }
    const authHeader = String(req.headers.authorization || '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const token = match ? match[1].trim() : '';
    if (!token) throw unauthorized('生图网关密钥无效');

    const dbKey = db.prepare('SELECT id, name, enabled, rpm_limit FROM gateway_keys WHERE key_hash = ?').get(hashKey(token));
    if (dbKey) {
      if (!dbKey.enabled) throw unauthorized('该生图网关密钥已停用');
      hitRpm(dbKey.id, dbKey.rpm_limit);
      return { id: dbKey.id, name: dbKey.name, source: 'key' };
    }
    if ((config.gatewayApiKeys || []).some((k) => sameSecret(token, k))) {
      return { id: null, name: '环境变量', source: 'env' };
    }
    const legacy = settings.get('gateway')?.apiKey;
    if (legacy && sameSecret(token, legacy)) {
      return { id: null, name: '旧版主密钥', source: 'legacy' };
    }
    throw unauthorized('生图网关密钥无效');
  }

  function listKeys() {
    return db.prepare(`
      SELECT id, name, key_preview, enabled, rpm_limit, total_calls, ok_calls, failed_calls, last_used_at, created_at
      FROM gateway_keys ORDER BY id DESC
    `).all().map((k) => ({
      id: k.id,
      name: k.name,
      keyPreview: k.key_preview,
      enabled: Boolean(k.enabled),
      rpmLimit: k.rpm_limit,
      totalCalls: k.total_calls,
      okCalls: k.ok_calls,
      failedCalls: k.failed_calls,
      lastUsedAt: k.last_used_at,
      createdAt: k.created_at
    }));
  }

  function createKey(input = {}, adminId) {
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 40) throw badRequest('密钥名称 1–40 字');
    const rpmLimit = input.rpmLimit === undefined || input.rpmLimit === '' ? 0 : Number(input.rpmLimit);
    if (!Number.isInteger(rpmLimit) || rpmLimit < 0 || rpmLimit > 6000) throw badRequest('每分钟限流为 0–6000 的整数（0 表示不限）');
    const rawKey = `xy-gw-${randomBytes(24).toString('hex')}`;
    const keyHash = hashKey(rawKey);
    const keyPreview = previewKey(rawKey);
    const createdAt = now();
    const id = Number(db.prepare(`
      INSERT INTO gateway_keys (name, key_hash, key_preview, enabled, rpm_limit, created_at)
      VALUES (?, ?, ?, 1, ?, ?)
    `).run(name, keyHash, keyPreview, rpmLimit, createdAt).lastInsertRowid);
    audit(db, adminId, 'gateway_key.create', { id, name, rpmLimit });
    return {
      id, name, apiKey: rawKey, keyPreview, enabled: true, rpmLimit,
      totalCalls: 0, okCalls: 0, failedCalls: 0, lastUsedAt: null, createdAt
    };
  }

  function updateKey(id, input = {}, adminId) {
    const old = db.prepare('SELECT * FROM gateway_keys WHERE id = ?').get(id);
    if (!old) throw notFound('密钥不存在');
    const name = input.name === undefined ? old.name : String(input.name).trim();
    if (!name || name.length > 40) throw badRequest('密钥名称 1–40 字');
    const rpmLimit = input.rpmLimit === undefined ? old.rpm_limit : Number(input.rpmLimit);
    if (!Number.isInteger(rpmLimit) || rpmLimit < 0 || rpmLimit > 6000) throw badRequest('每分钟限流为 0–6000 的整数（0 表示不限）');
    const enabled = input.enabled === undefined ? old.enabled : (input.enabled ? 1 : 0);
    db.prepare('UPDATE gateway_keys SET name = ?, rpm_limit = ?, enabled = ? WHERE id = ?')
      .run(name, rpmLimit, enabled, id);
    audit(db, adminId, 'gateway_key.update', { id, name, rpmLimit, enabled: Boolean(enabled) });
  }

  function removeKey(id, adminId) {
    rpmHits.delete(id);
    if (!db.prepare('DELETE FROM gateway_keys WHERE id = ?').run(id).changes) throw notFound('密钥不存在');
    audit(db, adminId, 'gateway_key.delete', { id });
  }

  function listModels() {
    const enabled = db.prepare('SELECT models FROM providers WHERE enabled = 1 ORDER BY sort, id').all();
    const names = new Set(['auto']);
    for (const row of enabled) {
      for (const m of String(row.models || '').split(',').map((s) => s.trim()).filter(Boolean)) names.add(m);
    }
    const created = Math.floor(Date.now() / 1000);
    return {
      object: 'list',
      data: [...names].map((id) => ({ id, object: 'model', created, owned_by: 'haowu-image' }))
    };
  }

  function pickCandidates({ needEdit, model }) {
    const ordered = providers.nextCandidates({ needEdit });
    const wanted = String(model || '').trim();
    if (!wanted || wanted.toLowerCase() === 'auto') return ordered;
    const matched = ordered.filter((c) => c.model === wanted);
    const rest = ordered.filter((c) => c.model !== wanted);
    return [...matched, ...rest];
  }

  async function generateOne({ reqId, prompt, model, size, refs, minSide, expectPortrait }) {
    const limits = settings.get('limits');
    const candidates = pickCandidates({ needEdit: refs.length > 0, model }).slice(0, limits.maxAttempts);
    if (!candidates.length) {
      throw unavailable(refs.length ? '没有可用的改图接口' : '没有可用的生图接口', 'NO_PROVIDER');
    }
    const errors = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      const t = Date.now();
      const host = providers.hostOf(c.provider);
      try {
        const buffer = await providers.generateOnce(c, { prompt, size, refs });
        await images.verifyGenerated(buffer, { minSide, expectPortrait });
        providers.markOk(c);
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
          .run(`gw:${reqId}`, c.provider.id, host, c.model, Date.now() - t, now());
        return { buffer, host, model: c.model, attempts: i + 1 };
      } catch (err) {
        const reason = err.name === 'TimeoutError' ? '接口超时' : err.message;
        errors.push(`${host}/${c.model}: ${reason}`);
        providers.markFailed(c, err);
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, error, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
          .run(`gw:${reqId}`, c.provider.id, host, c.model, Date.now() - t, reason.slice(0, 1000), now());
        log.warn?.(`网关 ${reqId} ${host} ${c.model} 失败：${reason.slice(0, 200)}`);
      }
    }
    throw new AppError(502, 'UPSTREAM_FAILED', `生图失败（已尝试 ${candidates.length} 次）：${errors.at(-1) || '上游接口不可用'}`);
  }

  function recordLog({ reqId, mode, prompt, requestedModel, size, n, refCount, status, provider = '', model = '', attemptsCount = 0, durationMs = 0, error = '', auth = null }) {
    const ts = now();
    db.prepare(`
      INSERT INTO gateway_logs (id, mode, prompt, requested_model, size, n, ref_count, status, provider, model, attempts_count, duration_ms, error, key_id, key_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      reqId, mode, prompt.slice(0, 2000), String(requestedModel || 'auto').slice(0, 120), size, n, refCount,
      status, provider, model, attemptsCount, durationMs, String(error || '').slice(0, 1000),
      auth?.id ?? null, auth?.name || '', ts
    );
    if (auth?.id) {
      db.prepare(`
        UPDATE gateway_keys
        SET total_calls = total_calls + 1,
            ok_calls = ok_calls + ?,
            failed_calls = failed_calls + ?,
            last_used_at = ?
        WHERE id = ?
      `).run(status === 'done' ? 1 : 0, status === 'failed' ? 1 : 0, ts, auth.id);
    }
  }

  async function generate({ prompt, model = 'auto', size = DEFAULT_SIZE, n = 1, rawRefs = [], minSide = 32, expectPortrait = false, auth = null }) {
    const text = String(prompt ?? '').trim();
    if (!text) throw badRequest('缺少 prompt');
    if (text.length > MAX_PROMPT) throw badRequest(`prompt 最多 ${MAX_PROMPT} 字`);
    const targetSize = String(size || DEFAULT_SIZE).trim();
    if (!SIZE_RE.test(targetSize)) throw badRequest(`size「${targetSize}」格式应为 宽x高`);
    const count = Number(n ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 4) throw badRequest('n 必须为 1–4 的整数');
    if (rawRefs.length > MAX_REFS) throw badRequest(`参考图最多 ${MAX_REFS} 张`);

    const refs = [];
    for (let i = 0; i < rawRefs.length; i += 1) {
      const normalized = await images.normalizeRef(rawRefs[i].buffer);
      refs.push({ name: `ref-${i + 1}.png`, buffer: normalized.data });
    }

    const reqId = shortId(10);
    const mode = refs.length ? 'edit' : 'text';
    const started = Date.now();
    const results = [];
    try {
      for (let i = 0; i < count; i += 1) {
        results.push(await generateOne({
          reqId,
          prompt: text,
          model,
          size: targetSize,
          refs,
          minSide: Number.isFinite(Number(minSide)) ? Math.max(1, Number(minSide)) : 32,
          expectPortrait: Boolean(expectPortrait)
        }));
      }
    } catch (err) {
      const attemptsCount = db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE generation_id = ?').get(`gw:${reqId}`).n;
      recordLog({
        reqId, mode, prompt: text, requestedModel: model, size: targetSize, n: count, refCount: refs.length,
        status: 'failed', attemptsCount, durationMs: Date.now() - started, error: err.message, auth
      });
      throw err;
    }

    const last = results.at(-1);
    const totalAttempts = results.reduce((sum, item) => sum + item.attempts, 0);
    recordLog({
      reqId, mode, prompt: text, requestedModel: model, size: targetSize, n: count, refCount: refs.length,
      status: 'done', provider: last.host, model: last.model, attemptsCount: totalAttempts, durationMs: Date.now() - started, auth
    });
    return {
      headers: {
        'X-Image-Provider': last.host,
        'X-Image-Model': last.model,
        'X-Image-Attempts': String(totalAttempts),
        'X-Image-Request-Id': reqId
      },
      body: {
        created: Math.floor(Date.now() / 1000),
        data: results.map((item) => ({ b64_json: item.buffer.toString('base64') }))
      }
    };
  }

  return {
    authorize,
    listKeys,
    createKey,
    updateKey,
    removeKey,
    listModels,
    generate,
    hasEnvKeys: () => (config.gatewayApiKeys || []).length > 0
  };
}
