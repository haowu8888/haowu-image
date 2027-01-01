import { existsSync } from 'node:fs';
import { tx } from '../db/connection.js';
import { badRequest, conflict, notFound, tooManyRequests, unavailable } from '../shared/errors.js';
import { now, shortId } from '../shared/util.js';
import { CHARGING, CHARGE_CANCELLED } from './job-billing.js';
import { buildPrompt } from './prompts.js';

const SHANGHAI_OFFSET_MS = 8 * 3600_000;

export function isRetryable(row) {
  return row.status === 'failed' && row.error !== CHARGING && row.error !== CHARGE_CANCELLED && row.error !== '已删除';
}

export function createJobBatches({ db, settings, images, providers, styles }) {
  function checkQuota(userId, count) {
    const limits = settings.get('limits');
    const pending = db.prepare(`
      SELECT COUNT(*) AS n FROM generations WHERE user_id = ? AND deleted_at IS NULL
        AND (status IN ('queued','running') OR error = ?)
    `).get(userId, CHARGING).n;
    if (pending + count > limits.maxPending) {
      throw tooManyRequests(`你有 ${pending} 张待生成，最多同时提交 ${limits.maxPending} 张`);
    }
    const dayStart = new Date(Date.now() + SHANGHAI_OFFSET_MS);
    dayStart.setUTCHours(0, 0, 0, 0);
    const since = new Date(dayStart.getTime() - SHANGHAI_OFFSET_MS).toISOString();
    const today = db.prepare('SELECT COUNT(*) AS n FROM generations WHERE user_id = ? AND created_at >= ?').get(userId, since).n;
    if (today + count > limits.dailyPerUser) throw tooManyRequests(`今天已提交 ${today} 张，每日上限 ${limits.dailyPerUser} 张`);
  }

  function reserve(userId, items) {
    return tx(db, () => {
      checkQuota(userId, items.length);
      const batchId = shortId(10);
      const created = now();
      const stmt = db.prepare(`
        INSERT INTO generations (id, batch_id, user_id, mode, prompt, final_prompt, style_id, ratio, size, ref_ids,
          no_text, cost, is_public, remix_of, retry_of, created_at, status, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?)
      `);
      const ids = items.map((item) => {
        const id = shortId();
        stmt.run(id, batchId, userId, item.mode, item.prompt, item.final_prompt, item.style_id, item.ratio, item.size,
          item.ref_ids, item.no_text, item.cost, item.is_public, item.remix_of, item.retry_of ?? null, created, CHARGING);
        return id;
      });
      return { batchId, ids, cost: items[0].cost };
    });
  }

  function retryPlan(userId, batchId) {
    const rows = db.prepare(`
      SELECT original.* FROM generations original
      WHERE original.batch_id = ? AND original.user_id = ? AND original.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM generations replacement WHERE replacement.retry_of = original.id)
      ORDER BY original.created_at, original.id
    `).all(batchId, userId).filter(isRetryable).slice(0, settings.get('limits').maxBatch);
    if (!rows.length) throw notFound('这个批次没有可重试的失败作品');
    const missing = new Set();
    const items = rows.map((row) => retryItem(row, missing));
    const modes = new Set(items.map((item) => item.mode));
    if (modes.size !== 1) throw conflict('批次的生成模式不一致，请单独复用作品参数');
    if (!providers.hasCandidates({ needEdit: items[0].mode === 'edit' })) {
      throw unavailable('暂时没有可用的生图接口，请稍后再试', 'NO_PROVIDER');
    }
    const quote = { ids: rows.map((row) => row.id), total: items[0].cost * items.length, expiredRefCount: missing.size, mode: items[0].mode };
    return { items, quote };
  }

  function retryItem(row, missing) {
    const saved = JSON.parse(row.ref_ids);
    const lookup = db.prepare('SELECT 1 FROM uploads WHERE id = ? AND user_id = ?');
    const refs = saved.filter((id) => {
      if (lookup.get(id, row.user_id) && existsSync(images.uploadPath(id))) return true;
      missing.add(id);
      return false;
    });
    const mode = refs.length ? 'edit' : 'text';
    const style = row.style_id ? styles.get(row.style_id) : null;
    if (row.style_id && !style?.enabled) throw badRequest('原风格已下架，请复用参数并选择其他风格', 'RETRY_STYLE_UNAVAILABLE');
    const finalPrompt = buildPrompt({ prompt: row.prompt, style, safety: settings.get('safety'), noText: Boolean(row.no_text) });
    return {
      ...row, mode, ref_ids: JSON.stringify(refs), final_prompt: finalPrompt, cost: settings.get('pricing')[mode],
      is_public: 0, retry_of: row.id
    };
  }

  function reserveRetry(userId, batchId, confirmation) {
    return tx(db, () => {
      const { items, quote } = retryPlan(userId, batchId);
      if (!confirmation || typeof confirmation !== 'object') throw badRequest('请先确认重试费用');
      const { ids, total, expiredRefCount, mode } = confirmation;
      if (!Array.isArray(ids) || ids.length !== quote.ids.length || ids.some((id, i) => id !== quote.ids[i])
        || total !== quote.total || expiredRefCount !== quote.expiredRefCount || mode !== quote.mode) {
        throw conflict('失败作品、参考图或价格已变化，请重新确认', 'RETRY_QUOTE_CHANGED');
      }
      return reserve(userId, items);
    });
  }

  function enqueue(reservation, { retryBatchId, remixOf } = {}) {
    tx(db, () => {
      const batchId = retryBatchId ?? reservation.batchId;
      if (retryBatchId) {
        db.prepare(`
          UPDATE generations SET deleted_at = ?, is_public = 0 WHERE id IN
            (SELECT retry_of FROM generations WHERE batch_id = ? AND error = ?)
        `).run(now(), reservation.batchId, CHARGING);
      }
      db.prepare("UPDATE generations SET status = 'queued', error = '', batch_id = ? WHERE batch_id = ? AND error = ?")
        .run(batchId, reservation.batchId, CHARGING);
      if (remixOf) db.prepare('UPDATE generations SET remixes = remixes + 1 WHERE id = ?').run(remixOf);
    });
  }

  return { reserve, retryQuote: (userId, batchId) => retryPlan(userId, batchId).quote, reserveRetry, enqueue };
}
