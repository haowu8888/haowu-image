import { badRequest, notFound } from '../shared/errors.js';
import { audit, now } from '../shared/util.js';
import { createProviderClient } from './provider-client.js';
import { providerReports } from './provider-reports.js';
import { createRotation } from './provider-rotation.js';

const FATAL_COOLDOWN_MS = 15 * 60_000;
const RATE_LIMIT_BACKOFF_MS = [2 * 60_000, 4 * 60_000, 8 * 60_000, 10 * 60_000];
const TRANSIENT_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
const PROTOCOLS = new Set(['auto', 'images', 'chat']);
const FATAL_ERR_RE = /invalid[_\s-]*api[_\s-]*key|unauthorized|authentication|insufficient[_\s-]*quota|quota[_\s-]*exceeded|billing|account.*disabled|余额不足|欠费|无效.*密钥/i;
const RATE_LIMIT_ERR_RE = /rate[_\s-]*limit|too many requests|限流|请求过于频繁|频率限制/i;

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

const DEFAULT_WEIGHT = 1;

function validateWeight(weight) {
  if (!Number.isSafeInteger(weight) || weight < 1) throw badRequest('轮询权重必须是正整数');
  return weight;
}

/** 文生图和改图各自轮换，共享接口与模型组合的冷却状态。 */
export function createProviders(db, { fetchImpl = fetch } = {}) {
  const cooldown = new Map();
  const { callRaw, generateOnce, generateOnceDetailed, clearPreferChat } = createProviderClient(fetchImpl);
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
      weight: validateWeight(input.weight === undefined ? old?.weight ?? DEFAULT_WEIGHT : input.weight),
      enabled: input.enabled === undefined ? (old?.enabled ?? 1) : (input.enabled ? 1 : 0),
      supportsEdit: input.supportsEdit === undefined ? (old?.supports_edit ?? 1) : (input.supportsEdit ? 1 : 0),
      sort: input.sort === undefined ? (old?.sort ?? list().length) : Number(input.sort) || 0
    };
  }

  function eligible(needEdit) {
    return list().filter((p) => p.enabled && (!needEdit || p.supports_edit));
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
    nextCandidates({ needEdit, model }) {
      const rotate = needEdit ? rotateEdit : rotateText;
      return rotate(eligible(needEdit), model);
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
    ...providerReports({ db, list, get, cooldown, hostOf, callRaw, generateOnceDetailed }),
    create(input, adminId) {
      const v = validate(input);
      const t = now();
      const id = Number(db.prepare(`
        INSERT INTO providers (name, base_url, api_key, models, protocol, enabled, supports_edit, sort, weight, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(v.name, v.baseUrl, v.apiKey, v.models, v.protocol, v.enabled, v.supportsEdit, v.sort, v.weight, t, t).lastInsertRowid);
      audit(db, adminId, 'provider.create', { id, name: v.name, protocol: v.protocol, weight: v.weight });
      return id;
    },
    update(id, input, adminId) {
      const old = get(id);
      if (!old) throw notFound('接口不存在');
      const v = validate(input, old);
      clearPreferChat(id);
      db.prepare(`
        UPDATE providers SET name = ?, base_url = ?, api_key = ?, models = ?, protocol = ?, enabled = ?, supports_edit = ?, sort = ?, weight = ?, updated_at = ?
        WHERE id = ?
      `).run(v.name, v.baseUrl, v.apiKey, v.models, v.protocol, v.enabled, v.supportsEdit, v.sort, v.weight, now(), id);
      audit(db, adminId, 'provider.update', { id, name: v.name, protocol: v.protocol, weight: v.weight });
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
  };
}
