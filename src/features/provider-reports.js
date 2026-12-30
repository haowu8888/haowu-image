import { badRequest, notFound } from '../shared/errors.js';
import { maskKey, now, shortId } from '../shared/util.js';

const STATS_RANGES = { '24h': 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000, all: 0 };
const RECENT_ATTEMPT_LIMIT = 5;
const DEFAULT_TEST_PROMPT = '一只坐在阳光窗台上的橘猫，温暖简约插画风格';
const IMAGE_MODEL_RE = /image|img|dall|seedream|flux|banana|imagen|kling|grok|midjourney|\bmj\b|ideogram|wanx|cogview|recraft|kolors|jimeng|sd3|sdxl|stable-diffusion|kontext|hidream|bagel/i;

function rangeSince(range) {
  const ms = STATS_RANGES[range] ?? 0;
  return ms ? new Date(Date.now() - ms).toISOString() : null;
}

function modelStatsByProvider(db, since) {
  const whereTime = since ? 'AND created_at >= ?' : '';
  const timeArgs = since ? [since] : [];
  const models = db.prepare(`
    SELECT provider_id,
           model,
           COUNT(*) AS total,
           SUM(ok != 0) AS ok,
           SUM(ok = 0) AS failed,
           CAST(AVG(CASE WHEN ok != 0 THEN ms END) AS INTEGER) AS avgMs,
           MAX(created_at) AS lastAt,
           (SELECT a2.error FROM attempts a2
            WHERE a2.provider_id = attempts.provider_id AND a2.model = attempts.model AND a2.ok = 0 ${whereTime}
            ORDER BY a2.id DESC LIMIT 1) AS lastError
    FROM attempts
    WHERE provider_id IS NOT NULL ${whereTime}
    GROUP BY provider_id, model
    ORDER BY total DESC, model ASC
  `).all(...timeArgs, ...timeArgs);
  const recentAttempts = db.prepare(`
    SELECT ok, ms, error, created_at AS createdAt
    FROM attempts
    WHERE provider_id = ? AND model = ? ${whereTime}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `);
  const byId = new Map();
  for (const { provider_id: id, lastError, ...stats } of models) {
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({
      ...stats,
      lastError: lastError ?? '',
      recentAttempts: recentAttempts.all(id, stats.model, ...timeArgs, RECENT_ATTEMPT_LIMIT)
        .map((attempt) => ({ ...attempt, ok: Boolean(attempt.ok) }))
    });
  }
  return byId;
}

export function providerReports({ db, list, get, cooldown, hostOf, callRaw, generateOnceDetailed }) {
  return {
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

      const modelsById = modelStatsByProvider(db, since);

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
          enabled: Boolean(p.enabled), supportsEdit: Boolean(p.supports_edit), sort: p.sort, weight: p.weight,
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
