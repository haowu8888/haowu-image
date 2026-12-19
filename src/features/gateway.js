import { timingSafeEqual } from 'node:crypto';
import { AppError, badRequest, unauthorized, unavailable } from '../shared/errors.js';
import { now, shortId } from '../shared/util.js';

const MAX_PROMPT = 8000;
const MAX_REFS = 4;
const SIZE_RE = /^\d{3,4}x\d{3,4}$/;
const DEFAULT_SIZE = '1536x2048';

function sameSecret(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * 统一生图网关（OpenAI /v1/images/generations + /v1/images/edits 兼容）。
 * 供 article、ai-explainer、website 等内部系统统一调用，复用显影的多上游轮换、失败冷却与监控统计，
 * 不走通行证扣费，也不写入用户作品库或广场。
 */
export function createGateway({ db, config, settings, providers, images, log = console }) {
  function validKeys() {
    const keys = [...(config.gatewayApiKeys || [])];
    const configured = settings.get('gateway')?.apiKey;
    if (configured) keys.push(configured);
    return keys;
  }

  function authorize(req) {
    const keys = validKeys();
    if (!keys.length) throw unavailable('生图网关未配置密钥（请在后台「价格与规则」设置网关密钥或配置 GATEWAY_API_KEYS）', 'GATEWAY_NOT_CONFIGURED');
    const authHeader = String(req.headers.authorization || '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const token = match ? match[1].trim() : '';
    if (!token || !keys.some((k) => sameSecret(token, k))) {
      throw unauthorized('生图网关密钥无效');
    }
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
        providers.markFailed(c);
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, error, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
          .run(`gw:${reqId}`, c.provider.id, host, c.model, Date.now() - t, reason.slice(0, 1000), now());
        log.warn?.(`网关 ${reqId} ${host} ${c.model} 失败：${reason.slice(0, 200)}`);
      }
    }
    throw new AppError(502, 'UPSTREAM_FAILED', `生图失败（已尝试 ${candidates.length} 次）：${errors.at(-1) || '上游接口不可用'}`);
  }

  function recordLog({ reqId, mode, prompt, requestedModel, size, n, refCount, status, provider = '', model = '', attemptsCount = 0, durationMs = 0, error = '' }) {
    db.prepare(`
      INSERT INTO gateway_logs (id, mode, prompt, requested_model, size, n, ref_count, status, provider, model, attempts_count, duration_ms, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(reqId, mode, prompt.slice(0, 2000), String(requestedModel || 'auto').slice(0, 120), size, n, refCount, status, provider, model, attemptsCount, durationMs, String(error || '').slice(0, 1000), now());
  }

  async function generate({ prompt, model = 'auto', size = DEFAULT_SIZE, n = 1, rawRefs = [], minSide = 32, expectPortrait = false }) {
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
        status: 'failed', attemptsCount, durationMs: Date.now() - started, error: err.message
      });
      throw err;
    }

    const last = results.at(-1);
    const totalAttempts = results.reduce((sum, item) => sum + item.attempts, 0);
    recordLog({
      reqId, mode, prompt: text, requestedModel: model, size: targetSize, n: count, refCount: refs.length,
      status: 'done', provider: last.host, model: last.model, attemptsCount: totalAttempts, durationMs: Date.now() - started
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
    listModels,
    generate,
    hasEnvKeys: () => (config.gatewayApiKeys || []).length > 0
  };
}
