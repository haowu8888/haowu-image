import { readFileSync } from 'node:fs';
import { tx } from '../db/connection.js';
import { AppError, badRequest, conflict, notFound, tooManyRequests, unavailable } from '../shared/errors.js';
import { now, shortId } from '../shared/util.js';
import { buildPrompt } from './prompts.js';

const REFUND_INTERVAL_MS = 5 * 60_000;
const MAX_PROMPT = 4000;
const MAX_REFS = 4;
const JOB_DEADLINE_MS = 12 * 60_000;

/**
 * 生成任务：一张图一个任务。创建时逐张扣费（idemKey = gen:<任务ID>），进内存队列；
 * 工作循环按全站并发、每人并发取任务，逐张轮换首选接口，成功存图，全部失败就退费。
 * 进程重启时把「生成中」的任务放回队列重跑，没退成的费用再退一次。
 */
export function createJobs({ db, settings, providers, images, wallet, styles, log = console }) {
  const running = new Set();
  let refundTimer = null;
  const refunding = new Set();

  const get = (id) => db.prepare('SELECT * FROM generations WHERE id = ? AND deleted_at IS NULL').get(id);
  const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

  function validate(user, input) {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) throw badRequest('先写点提示词');
    if (prompt.length > MAX_PROMPT) throw badRequest(`提示词最多 ${MAX_PROMPT} 字`);
    const ratios = settings.get('ratios');
    const ratio = ratios.find((r) => r.id === input.ratio) || ratios[0];
    const limits = settings.get('limits');
    const count = Number(input.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > limits.maxBatch) throw badRequest(`一次 1–${limits.maxBatch} 张`);
    const style = input.styleId ? styles.get(input.styleId) : null;
    if (input.styleId && (!style || !style.enabled)) throw badRequest('这个风格已下架，换一个吧');
    const refIds = [...new Set(Array.isArray(input.refIds) ? input.refIds.map(String) : [])];
    if (refIds.length > MAX_REFS) throw badRequest(`参考图最多 ${MAX_REFS} 张`);
    for (const id of refIds) {
      const up = db.prepare('SELECT user_id FROM uploads WHERE id = ?').get(id);
      if (!up || up.user_id !== user.id) throw badRequest('参考图已失效，请重新上传');
    }
    let remixOf = null;
    if (input.remixOf) {
      const src = get(String(input.remixOf));
      if (src && ((src.is_public && !src.hidden) || src.user_id === user.id)) remixOf = src.id;
    }
    return { prompt, ratio, count, style, refIds, noText: Boolean(input.noText), isPublic: Boolean(input.isPublic), remixOf };
  }

  function checkQuota(user, count) {
    const limits = settings.get('limits');
    const pending = db.prepare("SELECT COUNT(*) AS n FROM generations WHERE user_id = ? AND status IN ('queued','running')").get(user.id).n;
    if (pending + count > limits.maxPending) throw tooManyRequests(`你有 ${pending} 张还在排队，等出图后再生成（最多同时排 ${limits.maxPending} 张）`);
    const dayStart = new Date(Date.now() + 8 * 3600_000);
    dayStart.setUTCHours(0, 0, 0, 0);
    const since = new Date(dayStart.getTime() - 8 * 3600_000).toISOString();
    const today = db.prepare('SELECT COUNT(*) AS n FROM generations WHERE user_id = ? AND created_at >= ?').get(user.id, since).n;
    if (today + count > limits.dailyPerUser) throw tooManyRequests(`今天已生成 ${today} 张，到上限了（每天 ${limits.dailyPerUser} 张），明天再来`);
  }

  async function create(user, input) {
    const v = validate(user, input);
    if (!providers.hasCandidates({ needEdit: v.refIds.length > 0 })) {
      throw unavailable(v.refIds.length ? '暂时没有可用的改图接口，请先不加参考图' : '生图服务还没配置好，请稍后再来', 'NO_PROVIDER');
    }
    checkQuota(user, v.count);
    const mode = v.refIds.length ? 'edit' : 'text';
    const cost = settings.get('pricing')[mode];
    const finalPrompt = buildPrompt({ prompt: v.prompt, style: v.style, safety: settings.get('safety'), noText: v.noText });
    const batchId = shortId(10);
    const t = now();
    const ids = [];
    tx(db, () => {
      const stmt = db.prepare(`
        INSERT INTO generations (id, batch_id, user_id, mode, prompt, final_prompt, style_id, ratio, size, ref_ids, no_text, cost, is_public, remix_of, created_at, status, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', '扣费中')
      `);
      for (let i = 0; i < v.count; i += 1) {
        const id = shortId(12);
        stmt.run(id, batchId, user.id, mode, v.prompt, finalPrompt, v.style?.id ?? null, v.ratio.id, v.ratio.size,
          JSON.stringify(v.refIds), v.noText ? 1 : 0, cost, v.isPublic ? 1 : 0, v.remixOf, t);
        ids.push(id);
      }
    });
    const balance = await chargeBatch(user, { batchId, ids, cost });
    db.prepare(`UPDATE generations SET status = 'queued', error = '' WHERE batch_id = ?`).run(batchId);
    if (v.remixOf) db.prepare('UPDATE generations SET remixes = remixes + 1 WHERE id = ?').run(v.remixOf);
    kick();
    return { batchId, ids, balance };
  }

  async function chargeBatch(user, { batchId, ids, cost }) {
    let balance;
    try {
      for (const id of ids) {
        balance = await wallet.consume(user, cost, `gen:${id}`, `生成图片 ${id}`);
        db.prepare('UPDATE generations SET charged = 1 WHERE id = ?').run(id);
      }
      return balance;
    } catch (err) {
      // 先持久化批次取消，再发起远程退款，保证中途重启也能补退。
      cancelCharging(batchId);
      for (const id of ids) await refund(id);
      const pending = db.prepare('SELECT 1 FROM generations WHERE batch_id = ? AND refunded = 0').get(batchId);
      db.prepare('DELETE FROM generations WHERE batch_id = ? AND refunded = 1').run(batchId);
      if (!(err instanceof AppError)) throw err;
      const current = userById(user.id).balance;
      const reason = err.code === 'INSUFFICIENT_POINTS' ? `积分不够，本次需要 ${cost * ids.length} 积分，余额 ${current}` : err.message;
      const note = pending ? '，已扣积分正在退回' : '';
      throw new AppError(err.status, err.code, reason + note, { ...err.extra, need: cost * ids.length, balance: current, refundPending: !!pending });
    }
  }

  function cancelCharging(batchId) {
    tx(db, () => {
      db.prepare("DELETE FROM generations WHERE batch_id = ? AND error = '扣费中' AND (charged = 0 OR refunded = 1 OR cost = 0)").run(batchId);
      db.prepare("UPDATE generations SET error = '批次扣费未完成', is_public = 0 WHERE batch_id = ? AND error = '扣费中'").run(batchId);
    });
  }

  /** 取下一个能跑的任务：最早排队、且这个用户没超过每人并发 */
  function next(limits) {
    const busy = db.prepare("SELECT user_id, COUNT(*) AS n FROM generations WHERE status = 'running' GROUP BY user_id").all();
    const full = busy.filter((b) => b.n >= limits.perUserRunning).map((b) => b.user_id);
    const sql = `SELECT * FROM generations WHERE status = 'queued' AND deleted_at IS NULL
      ${full.length ? `AND user_id NOT IN (${full.map(() => '?').join(',')})` : ''} ORDER BY created_at, id LIMIT 1`;
    return db.prepare(sql).get(...full);
  }

  function kick() {
    const limits = settings.get('limits');
    while (running.size < limits.concurrency) {
      const job = next(limits);
      if (!job) return;
      const claimed = db.prepare("UPDATE generations SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(now(), job.id).changes;
      if (!claimed) continue;
      running.add(job.id);
      run(job).catch((err) => log.error?.(`任务 ${job.id} 异常：${err.stack || err.message}`)).finally(() => {
        running.delete(job.id);
        kick();
      });
    }
  }

  async function run(job) {
    const started = Date.now();
    const limits = settings.get('limits');
    const refIds = JSON.parse(job.ref_ids);
    let refs;
    try {
      refs = refIds.map((id) => ({ name: `${id}.png`, buffer: readFileSync(images.uploadPath(id)) }));
    } catch {
      return fail(job, '参考图文件丢失，请重新上传');
    }
    const list = providers.nextCandidates({ needEdit: refs.length > 0 }).slice(0, limits.maxAttempts);
    const errors = [];
    for (const c of list) {
      if (Date.now() - started > JOB_DEADLINE_MS) {
        errors.push('生成超时');
        break;
      }
      if (!get(job.id)) return; // 用户在生成中删了
      const t = Date.now();
      const host = providers.hostOf(c.provider);
      try {
        const buffer = await providers.generateOnce(c, { prompt: job.final_prompt, size: job.size, refs });
        const saved = await images.saveGenerated(job.id, buffer);
        providers.markOk(c);
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
          .run(job.id, c.provider.id, host, c.model, Date.now() - t, now());
        const done = now();
        db.prepare(`
          UPDATE generations SET status = 'done', provider = ?, model = ?, width = ?, height = ?, ext = ?, bytes = ?,
            duration_ms = ?, finished_at = ?, published_at = CASE WHEN is_public = 1 THEN ? ELSE published_at END, error = ''
          WHERE id = ?
        `).run(host, c.model, saved.width, saved.height, saved.ext, saved.bytes, Date.now() - started, done, done, job.id);
        if (!get(job.id)) images.removeGenerated(job.id);
        return;
      } catch (err) {
        const reason = err.name === 'TimeoutError' ? '接口超时' : err.message;
        errors.push(reason);
        providers.markFailed(c, err);
        db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, error, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
          .run(job.id, c.provider.id, host, c.model, Date.now() - t, reason.slice(0, 500), now());
        log.warn?.(`任务 ${job.id} ${host} ${c.model} 失败：${reason.slice(0, 200)}`);
      }
    }
    return fail(job, generationError(errors));
  }

  async function fail(job, error) {
    db.prepare("UPDATE generations SET status = 'failed', error = ?, finished_at = ?, duration_ms = ? WHERE id = ?")
      .run(error, now(), job.started_at ? Date.now() - Date.parse(job.started_at) : null, job.id);
    await refund(job.id);
  }

  async function refund(id) {
    const job = db.prepare('SELECT * FROM generations WHERE id = ?').get(id);
    if (!job || !job.charged || job.refunded || job.cost <= 0 || refunding.has(id)) return;
    refunding.add(id);
    try {
      await wallet.refund(userById(job.user_id), `gen:${id}`);
      db.prepare('UPDATE generations SET refunded = 1 WHERE id = ?').run(id);
    } catch (err) {
      log.error?.(`退费失败 ${id}：${err.message}（稍后重试）`);
    } finally {
      refunding.delete(id);
    }
  }

  /** 补退：失败了但还没退成的（通行证当时连不上），每 5 分钟试一次 */
  async function retryRefunds() {
    const rows = db.prepare("SELECT id FROM generations WHERE status = 'failed' AND charged = 1 AND refunded = 0 AND cost > 0 AND error != '扣费中'").all();
    for (const r of rows) await refund(r.id);
  }

  return {
    create,
    kick,
    get,
    refund,
    retryRefunds,
    running: () => running.size,
    start() {
      // 上次进程退出时还在生成的，放回队列重跑（费用已扣过，不再扣）
      const n = db.prepare("UPDATE generations SET status = 'queued', started_at = NULL WHERE status = 'running'").run().changes;
      if (n) log.info?.(`${n} 个中断的任务重新排队`);
      // 只有整批扣费完成且明确入队的任务可以出图，旧版滞留的扣费记录也按取消处理。
      const interrupted = db.prepare("SELECT DISTINCT batch_id FROM generations WHERE error = '扣费中'").all();
      for (const { batch_id } of interrupted) cancelCharging(batch_id);
      kick();
      const retry = () => retryRefunds().catch((err) => log.error?.(`补退任务异常：${err.message}`));
      retry();
      refundTimer = setInterval(retry, REFUND_INTERVAL_MS);
      refundTimer.unref();
    },
    stop() {
      clearInterval(refundTimer);
    },
    /** 用户删除自己的作品：排队中的退费；生成中的等跑完自动丢弃 */
    async remove(user, id) {
      const job = get(id);
      if (!job || (job.user_id !== user.id && user.role !== 'admin')) throw notFound('作品不存在');
      db.prepare("UPDATE generations SET deleted_at = ?, is_public = 0 WHERE id = ?").run(now(), id);
      if (job.status === 'queued') {
        db.prepare("UPDATE generations SET status = 'failed', error = '已删除' WHERE id = ?").run(id);
        await refund(id);
      }
      if (job.status === 'done') images.removeGenerated(id);
    },
    setPublic(user, id, isPublic) {
      const job = get(id);
      if (!job || job.user_id !== user.id) throw notFound('作品不存在');
      if (isPublic && job.status !== 'done') throw conflict('出图后才能公开');
      db.prepare('UPDATE generations SET is_public = ?, published_at = CASE WHEN ? AND published_at IS NULL THEN ? ELSE published_at END WHERE id = ?')
        .run(isPublic ? 1 : 0, isPublic ? 1 : 0, now(), id);
    }
  };
}

/** 所有尝试都失败时，按原因给提示，避免轮换顺序改变用户看到的错误。 */
function generationError(errors) {
  if (errors.some((e) => /safety|moderation|content[_ ]policy|violat|sensitive|nsfw|inappropriate|审核|违规|敏感/i.test(e))) {
    return '内容没通过安全审核，换个说法再试';
  }
  if (errors.some((e) => /超时|timeout/i.test(e))) return '生图接口太忙，超时了';
  return '生成失败，所有接口都没出图';
}
