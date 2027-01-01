import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clientIp, createRouter, readBody, readBuffer, readCookie, redirect, securityHeaders, sendFile, sendJson, serveStatic
} from './http/server-kit.js';
import { AppError, badRequest, notFound, unauthorized } from './shared/errors.js';
import { createRateLimiter } from './shared/ratelimit.js';
import { audit, now, shortId } from './shared/util.js';
import { createAuth, SESSION_COOKIE, SESSION_TTL_SEC } from './features/auth.js';
import { createPassClient } from './features/pass.js';
import { createWallet } from './features/wallet.js';
import { createSettings } from './features/settings.js';
import { createProviders } from './features/providers.js';
import { createStyles } from './features/styles.js';
import { createImages } from './features/images.js';
import { createJobs } from './features/jobs.js';
import { createEnhancer } from './features/enhance.js';
import { createGateway } from './features/gateway.js';
import { authorName, createGallery, viewGeneration } from './features/gallery.js';
import { CHARGING, PENDING_REFUNDS } from './features/job-billing.js';
import { registerStudioRoutes } from './features/studio-routes.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_GATEWAY_UPLOAD_BYTES = 24 * 1024 * 1024;
const STATE_COOKIE = 'xy_oauth';

export function createApp({ db, config, fetchImpl = fetch, log = console }) {
  const pass = config.pass ? createPassClient({ ...config.pass, fetchImpl }) : null;
  const auth = createAuth(db, config);
  const wallet = createWallet(db, pass);
  const settings = createSettings(db);
  const providers = createProviders(db, { fetchImpl });
  const styles = createStyles(db);
  const images = createImages(config);
  const jobs = createJobs({ db, settings, providers, images, wallet, styles, log });
  const enhancer = createEnhancer({ settings, wallet, fetchImpl });
  const gateway = createGateway({ db, config, settings, providers, images, log });
  const gallery = createGallery(db);
  styles.seed();

  const limits = {
    generate: createRateLimiter({ limit: 30, windowMs: 10 * 60_000, message: '生成太频繁了，休息一下再来' }),
    upload: createRateLimiter({ limit: 40, windowMs: 10 * 60_000, message: '上传太频繁了，稍后再试' }),
    enhance: createRateLimiter({ limit: 20, windowMs: 10 * 60_000, message: '优化太频繁了，稍后再试' }),
    like: createRateLimiter({ limit: 120, windowMs: 10 * 60_000, message: '操作太频繁了' }),
    login: createRateLimiter({ limit: 30, windowMs: 10 * 60_000, message: '登录太频繁了，稍后再试' })
  };

  const router = createRouter();
  const r = (method, path, handler) => router.add(method, path, handler);

  // ---------- 账号 ----------
  const redirectUri = `${config.appOrigin}/auth/callback`;
  const stateCookieAttrs = `Path=/auth; HttpOnly; SameSite=Lax${config.secureCookies ? '; Secure' : ''}`;
  const sessionCookie = (res, token, maxAge) => res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`);

  r('GET', '/auth/login', ({ req, res, url }) => {
    if (!pass) return redirect(res, config.devLogin ? '/?dev=1' : '/');
    limits.login.hit(clientIp(req, config.trustProxy));
    const state = randomBytes(18).toString('base64url');
    const back = Buffer.from(safeReturn(url.searchParams.get('return'))).toString('base64url');
    res.setHeader('Set-Cookie', `${STATE_COOKIE}=${state}.${back}; Max-Age=600; ${stateCookieAttrs}`);
    redirect(res, pass.authorizeUrl(redirectUri, state));
  });

  r('GET', '/auth/callback', async ({ req, res, url }) => {
    if (!pass) return redirect(res, '/');
    const [state, encodedBack = ''] = readCookie(req, STATE_COOKIE).split('.');
    const back = safeReturn(Buffer.from(encodedBack, 'base64url').toString());
    const code = url.searchParams.get('code') || '';
    const clearState = `${STATE_COOKIE}=; Max-Age=0; ${stateCookieAttrs}`;
    if (!state || !code || !sameString(state, url.searchParams.get('state') || '')) {
      res.setHeader('Set-Cookie', clearState);
      return redirect(res, withError(back, '登录已过期，请重新登录'));
    }
    try {
      const token = auth.signInPass(await pass.exchange(code, redirectUri));
      res.setHeader('Set-Cookie', [clearState, `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${config.secureCookies ? '; Secure' : ''}`]);
      redirect(res, back);
    } catch (err) {
      res.setHeader('Set-Cookie', clearState);
      redirect(res, withError(back, err.message));
    }
  });

  // 本地开发：没接通行证且只在本机访问时，填邮箱直接登录，新号送 50 积分
  r('POST', '/auth/dev', async ({ res, body }) => {
    if (!config.devLogin) throw notFound();
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('邮箱格式不对');
    const userId = auth.upsert({ email, displayName: email.split('@')[0] });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    await wallet.grant(user, 50, `welcome:${userId}`, '新用户赠送');
    sessionCookie(res, auth.createSession(userId), SESSION_TTL_SEC);
    sendJson(res, 200, { ok: true });
  });

  r('POST', '/auth/logout', ({ req, res }) => {
    auth.logout(readCookie(req, SESSION_COOKIE));
    sessionCookie(res, '', 0);
    sendJson(res, 200, { ok: true });
  });

  r('GET', '/api/me', async ({ res, user }) => {
    const base = {
      siteName: config.siteName,
      notice: settings.get('notice'),
      pricing: settings.get('pricing'),
      limits: { maxBatch: settings.get('limits').maxBatch },
      ratios: settings.get('ratios').map((x) => x.id),
      styles: styles.listPublic(),
      enhance: enhancer.available(),
      devLogin: config.devLogin,
      pass: pass ? { centerUrl: `${pass.url}/`, shopUrl: `${pass.url}/#shop` } : null
    };
    if (!user) return sendJson(res, 200, { ...base, user: null });
    const balanceStale = wallet.isStale(user);
    const balance = await wallet.balance(user, { background: true });
    sendJson(res, 200, {
      ...base,
      balanceStale,
      user: { id: user.id, email: user.email, name: authorName(user), role: user.role, balance }
    });
  });

  r('GET', '/api/me/balance', async ({ res, user }) => {
    auth.require(user);
    sendJson(res, 200, { balance: await wallet.balance(user) });
  });

  // ---------- 创作 ----------
  r('POST', '/api/uploads', async ({ req, res, user }) => {
    auth.require(user);
    limits.upload.hit(user.id);
    if (!/^image\//.test(req.headers['content-type'] || '')) throw badRequest('只能上传图片');
    const buffer = await readBuffer(req, MAX_UPLOAD_BYTES);
    const id = shortId(14);
    const meta = await images.saveUpload(id, buffer);
    db.prepare('INSERT INTO uploads (id, user_id, width, height, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, user.id, meta.width, meta.height, meta.bytes, now());
    sendJson(res, 200, { id, width: meta.width, height: meta.height, thumb: `/upload/${id}` });
  });

  // 拿自己的作品当参考图（「用它改图」）
  r('POST', '/api/uploads/from/:id', async ({ res, user, params }) => {
    auth.require(user);
    limits.upload.hit(user.id);
    const g = jobs.get(params.id);
    if (!g || g.user_id !== user.id || g.status !== 'done') throw notFound('作品不存在');
    const id = shortId(14);
    const meta = await images.saveUpload(id, readFileSync(images.generatedPath(g.id, 'o', g.ext)));
    db.prepare('INSERT INTO uploads (id, user_id, width, height, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, user.id, meta.width, meta.height, meta.bytes, now());
    sendJson(res, 200, { id, width: meta.width, height: meta.height, thumb: `/upload/${id}` });
  });

  r('GET', '/upload/:id',({ req, res, user, params }) => {
    const up = db.prepare('SELECT user_id FROM uploads WHERE id = ?').get(params.id);
    if (!user || !up || (up.user_id !== user.id && user.role !== 'admin')) throw notFound();
    if (!sendFile(req, res, images.uploadPath(params.id, 't'))) throw notFound();
  });

  r('POST', '/api/generations', async ({ res, user, body }) => {
    auth.require(user);
    limits.generate.hit(user.id);
    const result = await jobs.create(user, body);
    const names = Object.fromEntries(styles.listAll().map((s) => [s.id, s.name]));
    const items = result.ids.map((id) => viewGeneration(jobs.get(id), { mine: true, styleName: names[body.styleId] }));
    sendJson(res, 201, { batchId: result.batchId, items, balance: result.balance });
  });

  r('GET', '/api/generations', ({ res, user, url }) => {
    auth.require(user);
    sendJson(res, 200, gallery.mine(user, {
      cursor: url.searchParams.get('cursor'),
      limit: url.searchParams.get('limit'),
      q: url.searchParams.get('q'),
      styleId: url.searchParams.get('style'),
      mode: url.searchParams.get('mode'),
      onlyPublic: url.searchParams.get('public') === '1'
    }));
  });

  r('DELETE', '/api/generations/failed', ({ res, user }) => {
    auth.require(user);
    sendJson(res, 200, { ok: true, ...gallery.clearFailed(user) });
  });

  // 轮询：前端把还没出结果的 ID 发过来，拿最新状态和排队位置
  r('POST', '/api/generations/status', async ({ res, user, body }) => {
    auth.require(user);
    const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 50).map(String);
    const queue = db.prepare("SELECT id FROM generations WHERE status = 'queued' ORDER BY created_at, id").all().map((x) => x.id);
    const names = Object.fromEntries(styles.listAll().map((s) => [s.id, s.name]));
    const items = ids.map((id) => jobs.get(id)).filter((g) => g && g.user_id === user.id).map((g) => ({
      ...viewGeneration(g, { mine: true, styleName: names[g.style_id] }),
      queuePos: g.status === 'queued' ? queue.indexOf(g.id) + 1 : 0
    }));
    const anyFinished = items.some((g) => g.status === 'failed' || g.status === 'done');
    sendJson(res, 200, { items, balance: anyFinished ? await wallet.balance(user, { force: true }) : undefined });
  });

  r('PATCH', '/api/generations/:id', ({ res, user, params, body }) => {
    auth.require(user);
    if (body.isPublic !== undefined) jobs.setPublic(user, params.id, Boolean(body.isPublic));
    const g = jobs.get(params.id);
    sendJson(res, 200, viewGeneration(g, { mine: true, styleName: styles.get(g.style_id)?.name }));
  });

  r('DELETE', '/api/generations/:id', async ({ res, user, params }) => {
    auth.require(user);
    await jobs.remove(user, params.id);
    sendJson(res, 200, { ok: true, balance: await wallet.balance(user, { force: true }) });
  });

  r('POST', '/api/generations/:id/cancel', async ({ res, user, params }) => {
    auth.require(user);
    await jobs.remove(user, params.id, { cancelOnly: true });
    sendJson(res, 200, { ok: true, balance: await wallet.balance(user, { force: true }) });
  });

  r('POST', '/api/prompt/enhance', async ({ res, user, body }) => {
    auth.require(user);
    limits.enhance.hit(user.id);
    const style = body.styleId ? styles.get(String(body.styleId)) : null;
    sendJson(res, 200, await enhancer.enhance(user, { prompt: body.prompt, styleName: style && style.id !== 'none' ? style.name : '' }));
  });

  // 图片：本人、管理员，或已公开且没被隐藏的作品
  r('GET', '/img/:id/:variant', ({ req, res, user, params }) => {
    const { id, variant } = params;
    if (!['t', 'p', 'o'].includes(variant)) throw notFound();
    const g = db.prepare("SELECT * FROM generations WHERE id = ? AND status = 'done' AND deleted_at IS NULL").get(id);
    const visible = g && ((g.is_public && !g.hidden) || (user && (user.id === g.user_id || user.role === 'admin')));
    if (!visible) throw notFound('图片不存在');
    const file = images.generatedPath(id, variant, g.ext);
    if (!sendFile(req, res, file, { download: variant === 'o' ? `xianying-${id}.${g.ext}` : undefined })) throw notFound('图片不存在');
  });

  // ---------- 广场 ----------
  r('GET', '/api/gallery', ({ res, user, url }) => {
    sendJson(res, 200, gallery.list({
      sort: url.searchParams.get('sort') || 'new', cursor: url.searchParams.get('cursor'), styleId: url.searchParams.get('style'), viewer: user
    }));
  });
  r('GET', '/api/gallery/:id', ({ res, user, params }) => sendJson(res, 200, gallery.detail(params.id, user)));
  r('POST', '/api/gallery/:id/like', ({ res, user, params }) => {
    auth.require(user);
    limits.like.hit(user.id);
    sendJson(res, 200, gallery.toggleLike(user, params.id));
  });

  // ---------- 后台 ----------
  const admin = (method, path, handler) => r(method, `/api/admin${path}`, (ctx) => {
    auth.requireAdmin(ctx.user);
    return handler(ctx);
  });
  registerStudioRoutes({ r, admin, db, auth, jobs, images, settings, styles, limits });

  admin('GET', '/overview', ({ res }) => {
    const day = new Date(Date.now() - 86400_000).toISOString();
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    sendJson(res, 200, {
      users: one('SELECT COUNT(*) AS n FROM users').n,
      newUsers24h: one('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', day).n,
      images: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'done'").n,
      images24h: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'done' AND finished_at >= ?", day).n,
      failed24h: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'failed' AND finished_at >= ? AND error NOT IN ('已删除', '扣费中')", day).n,
      points24h: one('SELECT COALESCE(SUM(cost), 0) AS n FROM generations WHERE charged = 1 AND refunded = 0 AND created_at >= ?', day).n,
      queued: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'queued'").n,
      running: jobs.running(),
      publicImages: one("SELECT COUNT(*) AS n FROM generations WHERE is_public = 1 AND hidden = 0 AND status = 'done' AND deleted_at IS NULL").n,
      avgMs24h: one("SELECT CAST(AVG(duration_ms) AS INTEGER) AS n FROM generations WHERE status = 'done' AND finished_at >= ?", day).n,
      pendingRefunds: one(`SELECT COUNT(*) AS n FROM generations WHERE ${PENDING_REFUNDS}`).n,
      gateway24h: one("SELECT COUNT(*) AS n FROM gateway_logs WHERE status = 'done' AND created_at >= ?", day).n,
      gatewayFailed24h: one("SELECT COUNT(*) AS n FROM gateway_logs WHERE status = 'failed' AND created_at >= ?", day).n,
      providerStats: providers.stats(),
      walletMode: wallet.remote ? 'pass' : 'local'
    });
  });

  admin('GET', '/settings', ({ res }) => sendJson(res, 200, {
    ...settings.forAdmin(),
    gatewayEnvConfigured: gateway.hasEnvKeys()
  }));
  admin('PUT', '/settings', ({ res, user, body }) => {
    const out = settings.update(body, user.id);
    jobs.kick();
    sendJson(res, 200, { ...out, gatewayEnvConfigured: gateway.hasEnvKeys() });
  });
  admin('POST', '/chat/test', async ({ res }) => sendJson(res, 200, await enhancer.test()));

  admin('GET', '/providers', ({ res, url }) => {
    const rawRange = String(url.searchParams.get('range') || 'all');
    const range = ['24h', '7d', '30d', 'all'].includes(rawRange) ? rawRange : 'all';
    sendJson(res, 200, {
      range,
      items: providers.forAdmin({ range }),
      summary: providers.callSummary({ range })
    });
  });
  admin('POST', '/providers', ({ res, user, body }) => sendJson(res, 201, { id: providers.create(body, user.id) }));
  admin('POST', '/providers/models', async ({ res, body }) => sendJson(res, 200, await providers.lookupModels(body)));
  admin('POST', '/providers/test-all', async ({ res, body }) => sendJson(res, 200, {
    items: await providers.testAll({ onlyEnabled: Boolean(body.onlyEnabled) })
  }));
  admin('PUT', '/providers/order', ({ res, user, body }) => {
    providers.reorder(Array.isArray(body.ids) ? body.ids : [], user.id);
    sendJson(res, 200, { ok: true });
  });
  admin('PUT', '/providers/:id', ({ res, user, params, body }) => {
    providers.update(Number(params.id), body, user.id);
    sendJson(res, 200, { ok: true });
  });
  admin('DELETE', '/providers/:id', ({ res, user, params }) => {
    providers.remove(Number(params.id), user.id);
    sendJson(res, 200, { ok: true });
  });
  admin('POST', '/providers/:id/reset-cooldown', ({ res, user, params }) => {
    providers.clearCooldown(Number(params.id), user.id);
    sendJson(res, 200, { ok: true });
  });
  admin('POST', '/providers/:id/test', async ({ res, params }) => sendJson(res, 200, await providers.test(Number(params.id))));
  admin('POST', '/providers/:id/test-generate', async ({ res, params, body }) => sendJson(res, 200, await providers.testGenerate(Number(params.id), body, images)));

  admin('GET', '/gateway-keys', ({ res }) => sendJson(res, 200, {
    items: gateway.listKeys(),
    envConfigured: gateway.hasEnvKeys(),
    legacyKey: settings.forAdmin().gateway
  }));
  admin('POST', '/gateway-keys', ({ res, user, body }) => sendJson(res, 201, gateway.createKey(body, user.id)));
  admin('PATCH', '/gateway-keys/:id', ({ res, user, params, body }) => {
    gateway.updateKey(Number(params.id), body, user.id);
    sendJson(res, 200, { ok: true });
  });
  admin('DELETE', '/gateway-keys/:id', ({ res, user, params }) => {
    gateway.removeKey(Number(params.id), user.id);
    sendJson(res, 200, { ok: true });
  });

  admin('POST', '/logs/cleanup', ({ res, user, body }) => {
    const rawDays = body.days !== undefined && body.days !== '' ? Number(body.days) : settings.get('logRetentionDays');
    if (!Number.isInteger(rawDays) || rawDays < 1 || rawDays > 3650) throw badRequest('清理天数应为 1–3650 的整数');
    const result = purgeOldLogs(rawDays);
    audit(db, user.id, 'logs.cleanup', { days: rawDays, ...result });
    sendJson(res, 200, { ok: true, days: rawDays, ...result });
  });

  admin('GET', '/gateway-logs', ({ res, url }) => {
    const where = ['1 = 1'];
    const args = [];
    const status = url.searchParams.get('status');
    if (['done', 'failed'].includes(status)) { where.push('status = ?'); args.push(status); }
    const mode = url.searchParams.get('mode');
    if (['text', 'edit'].includes(mode)) { where.push('mode = ?'); args.push(mode); }
    const q = (url.searchParams.get('q') || '').trim();
    if (q) {
      where.push('(id = ? OR prompt LIKE ? OR provider LIKE ? OR model LIKE ? OR requested_model LIKE ? OR error LIKE ? OR key_name LIKE ?)');
      args.push(q, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }
    const offset = Math.max(0, Number(url.searchParams.get('cursor')) || 0);
    const rows = db.prepare(`
      SELECT * FROM gateway_logs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT 51 OFFSET ?
    `).all(...args, offset);
    const attemptsOf = db.prepare('SELECT id, provider, model, ok, ms, error, created_at FROM attempts WHERE generation_id = ? ORDER BY id');
    sendJson(res, 200, {
      items: rows.slice(0, 50).map((r) => ({
        id: r.id, mode: r.mode, prompt: r.prompt, requestedModel: r.requested_model, size: r.size, n: r.n,
        refCount: r.ref_count, status: r.status, provider: r.provider, model: r.model,
        keyId: r.key_id ?? null, keyName: r.key_name || '',
        attemptsCount: r.attempts_count, durationMs: r.duration_ms, error: r.error, createdAt: r.created_at,
        attempts: attemptsOf.all(`gw:${r.id}`).map((a) => ({
          id: a.id, provider: a.provider, model: a.model, ok: Boolean(a.ok), ms: a.ms, error: a.error, createdAt: a.created_at
        }))
      })),
      next: rows.length > 50 ? offset + 50 : null
    });
  });

  admin('GET', '/attempts', ({ res, url }) => {
    const where = ['1 = 1'];
    const args = [];
    const source = url.searchParams.get('source');
    if (source === 'gateway') where.push("generation_id LIKE 'gw:%'");
    else if (source === 'test') where.push("generation_id LIKE 'test:%'");
    else if (source === 'studio') where.push("generation_id NOT LIKE 'gw:%' AND generation_id NOT LIKE 'test:%'");
    const ok = url.searchParams.get('ok');
    if (ok === '1' || ok === '0') { where.push('ok = ?'); args.push(Number(ok)); }
    const q = (url.searchParams.get('q') || '').trim();
    if (q) {
      where.push('(generation_id LIKE ? OR provider LIKE ? OR model LIKE ? OR error LIKE ?)');
      args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }
    const offset = Math.max(0, Number(url.searchParams.get('cursor')) || 0);
    const rows = db.prepare(`
      SELECT id, generation_id, provider_id, provider, model, ok, ms, error, created_at
      FROM attempts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 61 OFFSET ?
    `).all(...args, offset);
    sendJson(res, 200, {
      items: rows.slice(0, 60).map((a) => ({
        id: a.id,
        generationId: a.generation_id,
        source: a.generation_id.startsWith('gw:') ? 'gateway' : a.generation_id.startsWith('test:') ? 'test' : 'studio',
        providerId: a.provider_id,
        provider: a.provider,
        model: a.model,
        ok: Boolean(a.ok),
        ms: a.ms,
        error: a.error,
        createdAt: a.created_at
      })),
      next: rows.length > 60 ? offset + 60 : null
    });
  });

  admin('GET', '/styles', ({ res }) => sendJson(res, 200, { items: styles.listAll() }));
  admin('POST', '/styles', ({ res, user, body }) => sendJson(res, 201, { id: styles.create(body, user.id) }));
  admin('PUT', '/styles/:id', ({ res, user, params, body }) => {
    styles.update(params.id, body, user.id);
    sendJson(res, 200, { ok: true });
  });
  admin('DELETE', '/styles/:id', ({ res, user, params }) => {
    styles.remove(params.id, user.id);
    sendJson(res, 200, { ok: true });
  });

  admin('GET', '/generations', ({ res, url }) => {
    const where = ['g.deleted_at IS NULL', "g.error != '扣费中'"];
    const args = [];
    const status = url.searchParams.get('status');
    if (['queued', 'running', 'done', 'failed'].includes(status)) { where.push('g.status = ?'); args.push(status); }
    if (url.searchParams.get('public') === '1') where.push('g.is_public = 1');
    if (url.searchParams.get('hidden') === '1') where.push('g.hidden = 1');
    const q = (url.searchParams.get('q') || '').trim();
    if (q) { where.push('(g.id = ? OR u.email LIKE ? OR g.prompt LIKE ?)'); args.push(q, `%${q}%`, `%${q}%`); }
    const offset = Math.max(0, Number(url.searchParams.get('cursor')) || 0);
    const rows = db.prepare(`
      SELECT g.*, u.email, u.display_name FROM generations g JOIN users u ON u.id = g.user_id
      WHERE ${where.join(' AND ')} ORDER BY g.created_at DESC, g.id LIMIT 61 OFFSET ?
    `).all(...args, offset);
    const attemptsOf = db.prepare('SELECT provider, model, ok, ms, error, created_at FROM attempts WHERE generation_id = ? ORDER BY id');
    const names = Object.fromEntries(styles.listAll().map((s) => [s.id, s.name]));
    sendJson(res, 200, {
      items: rows.slice(0, 60).map((g) => ({
        ...viewGeneration(g, { mine: true, author: authorName(g), styleName: names[g.style_id] }),
        email: g.email, userId: g.user_id, finalPrompt: g.final_prompt, provider: g.provider, model: g.model,
        attempts: attemptsOf.all(g.id)
      })),
      next: rows.length > 60 ? offset + 60 : null
    });
  });
  admin('PATCH', '/generations/:id', ({ res, user, params, body }) => {
    const g = jobs.get(params.id);
    if (!g) throw notFound('作品不存在');
    if (body.hidden !== undefined) db.prepare('UPDATE generations SET hidden = ? WHERE id = ?').run(body.hidden ? 1 : 0, g.id);
    if (body.featured !== undefined) db.prepare('UPDATE generations SET featured = ? WHERE id = ?').run(body.featured ? 1 : 0, g.id);
    audit(db, user.id, 'generation.moderate', { id: g.id, hidden: body.hidden, featured: body.featured });
    sendJson(res, 200, { ok: true });
  });
  admin('DELETE', '/generations/:id', async ({ res, user, params }) => {
    await jobs.remove(user, params.id);
    audit(db, user.id, 'generation.delete', { id: params.id });
    sendJson(res, 200, { ok: true });
  });

  admin('GET', '/users', ({ res, url }) => {
    const q = (url.searchParams.get('q') || '').trim();
    const offset = Math.max(0, Number(url.searchParams.get('cursor')) || 0);
    const rows = db.prepare(`
      SELECT u.*, (SELECT COUNT(*) FROM generations g WHERE g.user_id = u.id AND g.status = 'done') AS images
      FROM users u ${q ? 'WHERE u.email LIKE ? OR u.display_name LIKE ?' : ''} ORDER BY u.id DESC LIMIT 51 OFFSET ?
    `).all(...(q ? [`%${q}%`, `%${q}%`] : []), offset);
    sendJson(res, 200, {
      items: rows.slice(0, 50).map((u) => ({
        id: u.id, email: u.email, name: u.display_name, role: u.role, status: u.status, balance: u.balance,
        passUserId: u.pass_user_id, images: u.images, createdAt: u.created_at, lastLoginAt: u.last_login_at
      })),
      next: rows.length > 50 ? offset + 50 : null
    });
  });
  admin('PATCH', '/users/:id', ({ res, user, params, body }) => {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id));
    if (!target) throw notFound('用户不存在');
    if (body.status !== undefined) {
      if (target.id === user.id) throw badRequest('不能停用自己');
      const status = body.status === 'disabled' ? 'disabled' : 'active';
      db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, target.id);
      if (status === 'disabled') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
      audit(db, user.id, 'user.status', { id: target.id, status });
    }
    sendJson(res, 200, { ok: true });
  });
  admin('POST', '/users/:id/grant', async ({ res, user, params, body }) => {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id));
    if (!target) throw notFound('用户不存在');
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 100000) throw badRequest('赠送积分 1–100000');
    const balance = await wallet.grant(target, amount, `grant:${shortId(12)}`, String(body.note || '管理员赠送').slice(0, 50));
    audit(db, user.id, 'user.grant', { id: target.id, amount });
    sendJson(res, 200, { balance });
  });

  // ---------- 统一生图网关（OpenAI 兼容） ----------
  r('GET', '/v1/models', ({ req, res }) => {
    gateway.authorize(req);
    sendJson(res, 200, gateway.listModels());
  });

  r('POST', '/v1/images/generations', async ({ req, res, body }) => {
    const gwAuth = gateway.authorize(req);
    const out = await gateway.generate({
      prompt: body.prompt,
      model: body.model,
      size: body.size,
      n: body.n,
      minSide: body.min_side,
      expectPortrait: body.expect_portrait,
      auth: gwAuth
    });
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    sendJson(res, 200, out.body);
  });

  r('POST', '/v1/images/edits', async ({ req, res }) => {
    const gwAuth = gateway.authorize(req);
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      throw badRequest('edits 接口需要使用 multipart/form-data 提交');
    }
    const raw = await readBuffer(req, MAX_GATEWAY_UPLOAD_BYTES);
    let form;
    try {
      form = await new Request('http://local/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: raw
      }).formData();
    } catch {
      throw badRequest('无法解析 multipart/form-data 请求体');
    }
    const rawRefs = [];
    for (const key of ['image[]', 'image']) {
      for (const entry of form.getAll(key)) {
        if (entry && typeof entry.arrayBuffer === 'function') {
          rawRefs.push({ name: entry.name || 'ref.png', buffer: Buffer.from(await entry.arrayBuffer()) });
        }
      }
    }
    const field = (name) => {
      const val = form.get(name);
      return typeof val === 'string' ? val : undefined;
    };
    const boolField = (name) => ['1', 'true', 'yes'].includes(String(field(name) || '').toLowerCase());
    const out = await gateway.generate({
      prompt: field('prompt'),
      model: field('model'),
      size: field('size'),
      n: field('n') ? Number(field('n')) : 1,
      rawRefs,
      minSide: field('min_side') ? Number(field('min_side')) : undefined,
      expectPortrait: boolField('expect_portrait'),
      auth: gwAuth
    });
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    sendJson(res, 200, out.body);
  });

  // ---------- 分发 ----------
  async function handle(req, res) {
    securityHeaders(res);
    const url = new URL(req.url, 'http://local');
    const isGateway = url.pathname.startsWith('/v1/');
    try {
      if (url.pathname === '/health') {
        db.prepare('SELECT 1').get();
        return sendJson(res, 200, { ok: true, queued: db.prepare("SELECT COUNT(*) AS n FROM generations WHERE status = 'queued'").get().n, running: jobs.running() });
      }
      const found = router.match(req.method, url.pathname);
      if (found?.route) {
        // 改数据的接口要求同源，挡 CSRF（Cookie 已是 SameSite=Lax，这里再加一层）；/v1/ 网关走 Bearer Token 鉴权
        if (!isGateway && !['GET', 'HEAD'].includes(req.method)) checkOrigin(req);
        const user = isGateway ? null : auth.userByToken(readCookie(req, SESSION_COOKIE));
        const isJson = !['GET', 'HEAD', 'DELETE'].includes(req.method)
          && !url.pathname.startsWith('/api/uploads')
          && url.pathname !== '/v1/images/edits';
        const body = isJson ? await readBody(req) : {};
        return await found.route.handler({ req, res, url, params: found.params, user, body });
      }
      if (found?.methodNotAllowed) throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法');
      if (['GET', 'HEAD'].includes(req.method) && !url.pathname.startsWith('/api/') && !isGateway && serveStatic(req, res, PUBLIC_DIR, url.pathname)) return;
      throw notFound('页面不存在');
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof AppError) {
        if (isGateway) return sendJson(res, err.status, { error: { message: err.message, type: err.status >= 500 ? 'server_error' : 'invalid_request_error', code: err.code } });
        return sendJson(res, err.status, { error: { code: err.code, message: err.message, ...(err.extra || {}) } });
      }
      log.error?.(err.stack || err);
      if (isGateway) return sendJson(res, 500, { error: { message: '服务器出错了，请稍后再试', type: 'server_error', code: 'INTERNAL' } });
      sendJson(res, 500, { error: { code: 'INTERNAL', message: '服务器出错了，请稍后再试' } });
    }
  }

  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin && origin !== config.appOrigin) throw new AppError(403, 'BAD_ORIGIN', '请求来源不对');
    if (!origin && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
      throw unauthorized('请求来源不对');
    }
  }

  function purgeOldLogs(days) {
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    const deletedAttempts = db.prepare('DELETE FROM attempts WHERE created_at < ?').run(cutoff).changes;
    const deletedGatewayLogs = db.prepare('DELETE FROM gateway_logs WHERE created_at < ?').run(cutoff).changes;
    return { deletedAttempts, deletedGatewayLogs };
  }

  // 每天清理：过期会话、30 天前且没被排队任务用到的参考图、以及超过保留天数的调用日志
  function cleanup() {
    auth.purgeExpired();
    const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString();
    const busy = new Set(db.prepare("SELECT ref_ids FROM generations WHERE status IN ('queued','running') OR error = ?")
      .all(CHARGING).flatMap((g) => JSON.parse(g.ref_ids)));
    for (const up of db.prepare('SELECT id FROM uploads WHERE created_at < ?').all(cutoff)) {
      if (busy.has(up.id)) continue;
      images.removeUpload(up.id);
      db.prepare('DELETE FROM uploads WHERE id = ?').run(up.id);
    }
    const retentionDays = settings.get('logRetentionDays');
    if (retentionDays > 0) {
      const { deletedAttempts, deletedGatewayLogs } = purgeOldLogs(retentionDays);
      if (deletedAttempts || deletedGatewayLogs) {
        log.info?.(`清理超过 ${retentionDays} 天的日志：attempts ${deletedAttempts} 条，gateway_logs ${deletedGatewayLogs} 条`);
      }
    }
  }
  let cleanupTimer = null;

  return {
    handle,
    jobs,
    start() {
      jobs.start();
      cleanup();
      cleanupTimer = setInterval(cleanup, 86400_000);
      cleanupTimer.unref();
    },
    stop() {
      jobs.stop();
      clearInterval(cleanupTimer);
    }
  };
}

// 只跳回本站路径，防止被当成开放跳转
function safeReturn(value) {
  const path = String(value || '/');
  return path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') ? path : '/';
}

function withError(back, message) {
  const u = new URL(back, 'http://local');
  u.searchParams.set('loginError', String(message).slice(0, 120));
  return u.pathname + u.search + u.hash;
}

function sameString(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
