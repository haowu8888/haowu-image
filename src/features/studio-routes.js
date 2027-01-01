import { sendJson } from '../http/server-kit.js';
import { sendZip } from '../http/zip.js';
import { badRequest, notFound } from '../shared/errors.js';
import { PENDING_REFUNDS } from './job-billing.js';
import { viewGeneration } from './gallery.js';
import { MAX_GENERATION_BATCH } from './settings.js';
import { createStudioPresets } from './studio-presets.js';

const REFUND_PAGE = 50;

export function registerStudioRoutes({ r, admin, db, auth, jobs, images, settings, styles, limits }) {
  const presets = createStudioPresets({ db, settings, styles });
  r('GET', '/api/studio/presets', ({ res, user }) => {
    auth.require(user);
    sendJson(res, 200, { items: presets.list(user.id) });
  });
  r('POST', '/api/studio/presets', ({ res, user, body }) => {
    auth.require(user);
    sendJson(res, 201, presets.save(user.id, body));
  });
  r('DELETE', '/api/studio/presets/:id', ({ res, user, params }) => {
    auth.require(user);
    presets.remove(user.id, params.id);
    sendJson(res, 200, { ok: true });
  });
  r('GET', '/api/generations/batch/:id/retry', ({ res, user, params }) => {
    auth.require(user);
    sendJson(res, 200, jobs.retryQuote(user, params.id));
  });
  r('POST', '/api/generations/batch/:id/retry', async ({ res, user, params, body }) => {
    auth.require(user);
    limits.generate.hit(user.id);
    const { batchId, ids, balance } = await jobs.retry(user, params.id, body);
    const items = ids.map((id) => {
      const row = jobs.get(id);
      return viewGeneration(row, { mine: true, styleName: styles.get(row.style_id)?.name });
    });
    sendJson(res, 201, { batchId, items, balance });
  });
  r('GET', '/api/generations/batch/:id/download', async ({ res, user, params, url }) => {
    auth.require(user);
    const ids = [...new Set((url.searchParams.get('ids') ?? '').split(',').filter(Boolean))];
    if (!ids.length || ids.length > MAX_GENERATION_BATCH) throw badRequest('请选择本批次要下载的作品');
    const files = originals(db, images, { userId: user.id, batchId: params.id, ids });
    await sendZip(res, `xianying-${params.id}.zip`, files);
  });
  admin('GET', '/refunds', ({ res, url }) => {
    const cursor = Number(url.searchParams.get('cursor') ?? 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw badRequest('分页参数无效');
    sendJson(res, 200, pendingRefundPage(db, cursor));
  });
}

function originals(db, images, { userId, batchId, ids }) {
  const get = db.prepare(`
    SELECT id, ext FROM generations WHERE id = ? AND batch_id = ? AND user_id = ?
      AND status = 'done' AND deleted_at IS NULL
  `);
  return ids.map((id) => {
    const row = get.get(id, batchId, userId);
    if (!row) throw notFound('所选作品不存在或已被移除');
    return { name: `xianying-${row.id}.${row.ext}`, path: images.generatedPath(row.id, 'o', row.ext) };
  });
}

function pendingRefundPage(db, cursor) {
  const rows = db.prepare(`
    SELECT id, batch_id, user_id, cost, charged, error, refund_last_error, refund_last_attempt_at,
      COALESCE(finished_at, created_at) AS pending_since
    FROM generations WHERE ${PENDING_REFUNDS}
    ORDER BY pending_since, id LIMIT ? OFFSET ?
  `).all(REFUND_PAGE + 1, cursor);
  return {
    items: rows.slice(0, REFUND_PAGE).map((row) => ({
      id: row.id, batchId: row.batch_id, userId: row.user_id, cost: row.cost, debitConfirmed: Boolean(row.charged),
      reason: row.error, lastError: row.refund_last_error, attemptedAt: row.refund_last_attempt_at, pendingSince: row.pending_since
    })),
    next: rows.length > REFUND_PAGE ? cursor + REFUND_PAGE : null
  };
}
