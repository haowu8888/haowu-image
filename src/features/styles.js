import { badRequest, notFound } from '../shared/errors.js';
import { audit, now } from '../shared/util.js';
import { DEFAULT_STYLES } from './prompts.js';

const BUILTIN_COVERS = new Set(DEFAULT_STYLES.filter((s) => s.id !== 'none').map((s) => s.id));
const PUBLIC_IMAGE = "is_public = 1 AND hidden = 0 AND status = 'done' AND deleted_at IS NULL";

function coverUrl(style) {
  if (style.image_id) return `/img/${style.image_id}/t`;
  return BUILTIN_COVERS.has(style.id) ? `/assets/covers/${style.id}.webp` : null;
}

function listStyles(db, publicOnly) {
  // 每次读取都核对公开状态。手选封面优先，其次取该风格最近公开的精选作品。
  return db.prepare(`
    SELECT s.*, COALESCE(
      (SELECT id FROM generations WHERE id = s.cover_id AND ${PUBLIC_IMAGE}),
      (SELECT id FROM generations WHERE style_id = s.id AND featured = 1 AND ${PUBLIC_IMAGE}
       ORDER BY published_at DESC, id LIMIT 1)
    ) AS image_id FROM styles s
    ${publicOnly ? 'WHERE s.enabled = 1' : ''} ORDER BY s.sort, s.created_at
  `).all();
}

/** 风格预设：名称 + 追加到提示词后面的一段风格描述，后台可增删改排序、可选一张作品当封面 */
export function createStyles(db) {
  const get = (id) => db.prepare('SELECT * FROM styles WHERE id = ?').get(id);
  const view = (s) => ({
    id: s.id, name: s.name, description: s.description, prompt: s.prompt, sort: s.sort, enabled: Boolean(s.enabled),
    cover: coverUrl(s), coverId: s.cover_id
  });

  function validate(input, old) {
    const name = String(input.name ?? old?.name ?? '').trim();
    if (!name || name.length > 12) throw badRequest('风格名 1–12 字');
    const description = String(input.description ?? old?.description ?? '').trim().slice(0, 40);
    const prompt = String(input.prompt ?? old?.prompt ?? '').trim();
    if (prompt.length > 2000) throw badRequest('风格提示词最多 2000 字');
    const coverId = input.coverId === undefined ? old?.cover_id ?? null : (String(input.coverId || '').trim() || null);
    if (coverId && !db.prepare(`SELECT 1 FROM generations WHERE id = ? AND ${PUBLIC_IMAGE}`).get(coverId)) {
      throw badRequest('封面必须是广场上可见的公开作品');
    }
    return {
      name, description, prompt, coverId,
      enabled: input.enabled === undefined ? (old?.enabled ?? 1) : (input.enabled ? 1 : 0),
      sort: input.sort === undefined ? (old?.sort ?? 999) : Number(input.sort) || 0
    };
  }

  return {
    get,
    seed() {
      if (db.prepare('SELECT COUNT(*) AS n FROM styles').get().n) return;
      const t = now();
      const stmt = db.prepare('INSERT INTO styles (id, name, description, prompt, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      DEFAULT_STYLES.forEach((s, i) => stmt.run(s.id, s.name, s.description, s.prompt, i, t, t));
    },
    /** 前台：只给启用的，且不给风格提示词原文 */
    listPublic() {
      return listStyles(db, true)
        .map((s) => ({ id: s.id, name: s.name, description: s.description, cover: coverUrl(s) }));
    },
    listAll: () => listStyles(db, false).map(view),
    create(input, adminId) {
      const v = validate(input);
      const id = String(input.id || '').trim() || `s${Date.now().toString(36)}`;
      if (!/^[a-z0-9-]{1,24}$/.test(id)) throw badRequest('风格 ID 只能用小写字母、数字和 -');
      if (get(id)) throw badRequest('风格 ID 已存在');
      const t = now();
      db.prepare('INSERT INTO styles (id, name, description, prompt, cover_id, sort, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, v.name, v.description, v.prompt, v.coverId, v.sort, v.enabled, t, t);
      audit(db, adminId, 'style.create', { id });
      return id;
    },
    update(id, input, adminId) {
      const old = get(id);
      if (!old) throw notFound('风格不存在');
      const v = validate(input, old);
      db.prepare('UPDATE styles SET name = ?, description = ?, prompt = ?, cover_id = ?, sort = ?, enabled = ?, updated_at = ? WHERE id = ?')
        .run(v.name, v.description, v.prompt, v.coverId, v.sort, v.enabled, now(), id);
      audit(db, adminId, 'style.update', { id });
    },
    remove(id, adminId) {
      if (!db.prepare('DELETE FROM styles WHERE id = ?').run(id).changes) throw notFound('风格不存在');
      audit(db, adminId, 'style.delete', { id });
    }
  };
}
