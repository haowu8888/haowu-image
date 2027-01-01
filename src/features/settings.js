import { badRequest } from '../shared/errors.js';
import { audit, maskKey, now } from '../shared/util.js';
import { SAFE } from './prompts.js';

const SIZE_RE = /^\d{3,4}x\d{3,4}$/;
export const MAX_GENERATION_BATCH = 8;

/** 画幅 → 发给接口的 size。默认值里 3:4 的 1536x2048 是 article 一直在用的，其余按同样的像素量换算 */
export const DEFAULTS = {
  pricing: { text: 2, edit: 3, enhance: 0 },
  limits: { concurrency: 3, perUserRunning: 2, maxPending: 8, maxBatch: 4, dailyPerUser: 200, maxAttempts: 6 },
  ratios: [
    { id: '1:1', size: '2048x2048' },
    { id: '3:4', size: '1536x2048' },
    { id: '4:3', size: '2048x1536' },
    { id: '9:16', size: '1152x2048' },
    { id: '16:9', size: '2048x1152' }
  ],
  chat: { baseUrl: '', apiKey: '', model: '' },
  gateway: { apiKey: '' },
  logRetentionDays: 90,
  safety: SAFE,
  notice: ''
};

export function createSettings(db) {
  const read = (key) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : structuredClone(DEFAULTS[key]);
  };
  const write = (key, value) => db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), now());

  return {
    get: read,
    all() {
      return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, read(k)]));
    },
    /** 后台看到的配置：文本模型密钥只给尾号 */
    forAdmin() {
      const all = this.all();
      all.chat = { ...all.chat, apiKey: maskKey(all.chat.apiKey), hasKey: Boolean(all.chat.apiKey) };
      all.gateway = { apiKey: maskKey(all.gateway.apiKey), hasKey: Boolean(all.gateway.apiKey) };
      return all;
    },
    /** 后台保存：逐项校验，只改传了的项；密钥留空表示不改 */
    update(input, adminId) {
      const changed = [];
      if (input.pricing) {
        const p = {};
        for (const k of ['text', 'edit', 'enhance']) p[k] = int(input.pricing[k], 0, 1000, `价格「${k}」`);
        write('pricing', p);
        changed.push('pricing');
      }
      if (input.limits) {
        const l = input.limits;
        write('limits', {
          concurrency: int(l.concurrency, 1, 20, '全站同时生成数'),
          perUserRunning: int(l.perUserRunning, 1, 10, '每人同时生成数'),
          maxPending: int(l.maxPending, 1, 50, '每人排队上限'),
          maxBatch: int(l.maxBatch, 1, MAX_GENERATION_BATCH, '一次最多张数'),
          dailyPerUser: int(l.dailyPerUser, 1, 10000, '每人每天上限'),
          maxAttempts: int(l.maxAttempts, 1, 20, '每张最多尝试次数')
        });
        changed.push('limits');
      }
      if (input.ratios) {
        if (!Array.isArray(input.ratios) || !input.ratios.length || input.ratios.length > 10) throw badRequest('画幅要 1–10 个');
        const ratios = input.ratios.map((r) => {
          const id = String(r.id || '').trim();
          const size = String(r.size || '').trim();
          if (!/^\d{1,2}:\d{1,2}$/.test(id)) throw badRequest(`画幅「${id}」格式应为 宽:高`);
          if (!SIZE_RE.test(size)) throw badRequest(`画幅 ${id} 的尺寸「${size}」格式应为 宽x高`);
          return { id, size };
        });
        write('ratios', ratios);
        changed.push('ratios');
      }
      if (input.chat) {
        const old = read('chat');
        const c = input.chat;
        write('chat', {
          baseUrl: String(c.baseUrl ?? old.baseUrl).trim().replace(/\/+$/, ''),
          apiKey: c.apiKey ? String(c.apiKey).trim() : old.apiKey,
          model: String(c.model ?? old.model).trim()
        });
        changed.push('chat');
      }
      if (input.gateway) {
        const old = read('gateway');
        const g = input.gateway;
        let apiKey = old.apiKey;
        if (g.clearKey) apiKey = '';
        else if (g.apiKey !== undefined && String(g.apiKey).trim()) {
          const next = String(g.apiKey).trim();
          if (next.length < 8 || next.length > 200) throw badRequest('网关密钥长度需在 8–200 位之间');
          apiKey = next;
        }
        write('gateway', { apiKey });
        changed.push('gateway');
      }
      if (input.logRetentionDays !== undefined) {
        write('logRetentionDays', int(input.logRetentionDays, 0, 3650, '日志保留天数'));
        changed.push('logRetentionDays');
      }
      if (input.safety !== undefined) {
        write('safety', String(input.safety).trim().slice(0, 2000));
        changed.push('safety');
      }
      if (input.notice !== undefined) {
        write('notice', String(input.notice).trim().slice(0, 300));
        changed.push('notice');
      }
      if (changed.length) audit(db, adminId, 'settings.update', { keys: changed });
      return this.forAdmin();
    }
  };
}

function int(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name}要是 ${min}–${max} 的整数`);
  return n;
}
