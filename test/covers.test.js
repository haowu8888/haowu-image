import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createStyles } from '../src/features/styles.js';
import { createGallery } from '../src/features/gallery.js';

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const styles = createStyles(db);
  styles.seed();
  const gallery = createGallery(db);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO users(email, created_at) VALUES ('example@x.test', ?)").run(now);
  const insert = db.prepare(`INSERT INTO generations
    (id, user_id, batch_id, mode, prompt, final_prompt, style_id, size, ratio, created_at, published_at,
     status, is_public, featured, hidden, deleted_at, likes)
    VALUES (?, 1, 'batch', 'text', 'a', 'a', 'photo', '1024x1024', '1:1', ?, ?, ?, ?, ?, ?, ?, ?)`);
  function add(id, { status = 'done', publicImage = 1, featured = 0, hidden = 0, deleted = false, likes = 0 } = {}) {
    insert.run(id, now, now, status, publicImage, featured, hidden, deleted ? now : null, likes);
  }
  const cover = () => styles.listPublic().find((s) => s.id === 'photo').cover;
  return { db, styles, gallery, add, cover };
}

test('空站的每张预设封面均为本地 WebP 文件', async (t) => {
  const { styles, gallery } = setup(t);
  assert.deepEqual(gallery.list({ sort: 'home' }).items, []);
  for (const s of styles.listPublic().filter((s) => s.id !== 'none')) {
    assert.equal(s.cover, `/assets/covers/${s.id}.webp`);
    const data = await readFile(new URL(`../public${s.cover}`, import.meta.url));
    assert.equal(data.toString('ascii', 8, 12), 'WEBP');
  }
});

test('封面按指定、同风格精选、内置示例的优先级展示，随可见性变化', (t) => {
  const { db, add, cover, styles } = setup(t);
  add('featured', { featured: 1 });
  add('chosen');
  assert.equal(cover(), '/img/featured/t');
  styles.update('photo', { coverId: 'chosen' }, null);
  assert.equal(cover(), '/img/chosen/t');
  db.prepare('UPDATE generations SET is_public = 0 WHERE id = ?').run('chosen');
  assert.equal(cover(), '/img/featured/t');
  db.prepare('UPDATE generations SET hidden = 1 WHERE id = ?').run('featured');
  assert.equal(cover(), '/assets/covers/photo.webp');
  assert.equal(styles.listAll().find((s) => s.id === 'photo').cover, cover());
});

test('首页一次查询精选、热门和最新作品，封面与列表只使用可见图片', (t) => {
  const { add, styles, gallery, cover } = setup(t);
  add('new');
  add('hot', { likes: 42 });
  add('pick', { featured: 1 });
  const excluded = { private: { publicImage: 0 }, hidden: { hidden: 1 }, deleted: { deleted: true }, pending: { status: 'running' } };
  for (const [id, options] of Object.entries(excluded)) {
    add(id, { ...options, featured: 1 });
    assert.throws(() => styles.update('photo', { coverId: id }, null), /公开作品/);
  }
  assert.equal(cover(), '/img/pick/t');
  assert.deepEqual(gallery.list({ sort: 'home' }).items.map((i) => i.id), ['pick', 'hot', 'new']);
  assert.deepEqual(gallery.list({ sort: 'featured' }).items.map((i) => i.id), ['pick']);
});
