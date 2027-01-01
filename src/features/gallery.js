import { tx } from '../db/connection.js';
import { notFound } from '../shared/errors.js';
import { now } from '../shared/util.js';
import { isRetryable } from './job-batches.js';

const PAGE = 30;
const HOT_WINDOW_MS = 30 * 86400_000;
const POPULARITY = '(g.likes * 2 + g.remixes * 3)';

function galleryOrder(sort) {
  if (sort === 'home') return `g.featured DESC, CASE WHEN g.published_at >= ? THEN ${POPULARITY} ELSE 0 END DESC, g.published_at DESC, g.id`;
  if (sort === 'hot') return `${POPULARITY} DESC, g.published_at DESC, g.id`;
  return 'g.published_at DESC, g.id';
}
const PUBLIC_WHERE = "g.is_public = 1 AND g.hidden = 0 AND g.status = 'done' AND g.deleted_at IS NULL";

/** 对外显示的作者名：通行证昵称，没有就用邮箱前两位 */
export const authorName = (u) => u.display_name || `${String(u.email).slice(0, 2)}***`;

function failureText(g) {
  if (g.status === 'failed' && g.charge_in_flight) return `${g.error}（积分核对中）`;
  if (g.status !== 'failed' || !g.charged || !g.cost) return g.error;
  const reason = g.error.replace(/（积分已退回）$/, '');
  return reason + (g.refunded ? '（积分已退回）' : '（积分退回中）');
}

/** 作品的前台视图：给本人看（mine）带状态和错误，给别人看只有公开信息 */
export function viewGeneration(g, { mine = false, styleName, author, liked } = {}) {
  const v = {
    id: g.id, batchId: g.batch_id, prompt: g.prompt, styleId: g.style_id, styleName: styleName ?? null, ratio: g.ratio,
    width: g.width, height: g.height, status: g.status, isPublic: Boolean(g.is_public), likes: g.likes, remixes: g.remixes,
    featured: Boolean(g.featured), createdAt: g.created_at, publishedAt: g.published_at,
    thumb: g.status === 'done' ? `/img/${g.id}/t` : null,
    preview: g.status === 'done' ? `/img/${g.id}/p` : null,
    original: g.status === 'done' ? `/img/${g.id}/o` : null
  };
  if (author !== undefined) v.author = author;
  if (liked !== undefined) v.liked = liked;
  if (mine) {
    Object.assign(v, {
      mode: g.mode, noText: Boolean(g.no_text), refIds: JSON.parse(g.ref_ids), cost: g.cost, refunded: Boolean(g.refunded),
      error: failureText(g), retryable: isRetryable(g), hidden: Boolean(g.hidden), durationMs: g.duration_ms, startedAt: g.started_at
    });
  }
  return v;
}

/** 广场：公开作品流、详情、点赞 */
export function createGallery(db) {
  const styleNames = () => Object.fromEntries(db.prepare('SELECT id, name FROM styles').all().map((s) => [s.id, s.name]));

  return {
    /** sort=new 按公开时间；hot 按（点赞 + 做同款）近 30 天；featured 只看精选。cursor 是上一页最后一条的偏移 */
    list({ sort = 'new', cursor = 0, styleId, viewer }) {
      const offset = Math.max(0, Number(cursor) || 0);
      const where = [PUBLIC_WHERE];
      const args = [];
      if (sort === 'featured') where.push('g.featured = 1');
      if (sort === 'hot') {
        where.push('g.published_at >= ?');
        args.push(new Date(Date.now() - HOT_WINDOW_MS).toISOString());
      }
      if (styleId) {
        where.push('g.style_id = ?');
        args.push(String(styleId));
      }
      const order = galleryOrder(sort);
      if (sort === 'home') args.push(new Date(Date.now() - HOT_WINDOW_MS).toISOString());
      const rows = db.prepare(`
        SELECT g.*, u.display_name, u.email,
          ${viewer ? 'EXISTS(SELECT 1 FROM likes l WHERE l.generation_id = g.id AND l.user_id = ?)' : '0'} AS liked
        FROM generations g JOIN users u ON u.id = g.user_id
        WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?
      `).all(...(viewer ? [viewer.id] : []), ...args, PAGE + 1, offset);
      const names = styleNames();
      return {
        items: rows.slice(0, PAGE).map((g) => viewGeneration(g, { styleName: names[g.style_id], author: authorName(g), liked: Boolean(g.liked) })),
        next: rows.length > PAGE ? offset + PAGE : null
      };
    },
    detail(id, viewer) {
      const g = db.prepare(`SELECT g.*, u.display_name, u.email FROM generations g JOIN users u ON u.id = g.user_id WHERE g.id = ? AND ${PUBLIC_WHERE}`).get(id);
      if (!g) throw notFound('作品不存在或已不公开');
      const liked = viewer ? Boolean(db.prepare('SELECT 1 FROM likes WHERE user_id = ? AND generation_id = ?').get(viewer.id, id)) : false;
      return viewGeneration(g, { styleName: styleNames()[g.style_id], author: authorName(g), liked });
    },
    toggleLike(user, id) {
      return tx(db, () => {
        const g = db.prepare(`SELECT g.id FROM generations g WHERE g.id = ? AND ${PUBLIC_WHERE}`).get(id);
        if (!g) throw notFound('作品不存在或已不公开');
        const had = db.prepare('DELETE FROM likes WHERE user_id = ? AND generation_id = ?').run(user.id, id).changes > 0;
        if (!had) db.prepare('INSERT INTO likes (user_id, generation_id, created_at) VALUES (?, ?, ?)').run(user.id, id, now());
        db.prepare('UPDATE generations SET likes = (SELECT COUNT(*) FROM likes WHERE generation_id = ?) WHERE id = ?').run(id, id);
        return { liked: !had, likes: db.prepare('SELECT likes FROM generations WHERE id = ?').get(id).likes };
      });
    },
    /** 我的作品（创作台历史），按创建时间倒序；支持关键词/风格/模式/仅公开筛选 */
    mine(user, { cursor = 0, limit = 40, q = '', styleId = '', mode = '', onlyPublic = false } = {}) {
      const n = Math.min(Math.max(Number(limit) || 40, 1), 100);
      const offset = Math.max(0, Number(cursor) || 0);
      const where = ['user_id = ?', 'deleted_at IS NULL', "error != '扣费中'"];
      const args = [user.id];
      const keyword = String(q || '').trim();
      if (keyword) {
        where.push('prompt LIKE ?');
        args.push(`%${keyword}%`);
      }
      const style = String(styleId || '').trim();
      if (style) {
        where.push('style_id = ?');
        args.push(style);
      }
      if (mode === 'text' || mode === 'edit') {
        where.push('mode = ?');
        args.push(mode);
      }
      if (onlyPublic) {
        where.push("status = 'done' AND is_public = 1");
      }
      const rows = db.prepare(`
        SELECT * FROM generations WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id LIMIT ? OFFSET ?
      `).all(...args, n + 1, offset);
      const counts = db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done,
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
          COALESCE(SUM(CASE WHEN status = 'done' AND is_public = 1 THEN 1 ELSE 0 END), 0) AS publicCount,
          COALESCE(SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END), 0) AS active
        FROM generations
        WHERE user_id = ? AND deleted_at IS NULL AND error != '扣费中'
      `).get(user.id);
      const names = styleNames();
      return {
        items: rows.slice(0, n).map((g) => viewGeneration(g, { mine: true, styleName: names[g.style_id] })),
        next: rows.length > n ? offset + n : null,
        counts: {
          done: counts?.done || 0,
          failed: counts?.failed || 0,
          public: counts?.publicCount || 0,
          active: counts?.active || 0
        }
      };
    },
    /** 软删除本人全部失败记录（待补退任务仍会被后台补退检查覆盖） */
    clearFailed(user) {
      const removed = db.prepare(`
        UPDATE generations SET deleted_at = ?, is_public = 0
        WHERE user_id = ? AND status = 'failed' AND deleted_at IS NULL AND error != '扣费中'
      `).run(now(), user.id).changes;
      return { removed };
    }
  };
}
