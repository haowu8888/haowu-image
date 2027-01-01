import { readFileSync } from 'node:fs';
import { badRequest, conflict, notFound, unavailable } from '../shared/errors.js';
import { now } from '../shared/util.js';
import { createJobBatches } from './job-batches.js';
import { CHARGING, createJobBilling } from './job-billing.js';
import { buildPrompt, MAX_PROMPT_LENGTH } from './prompts.js';

const REFUND_INTERVAL_MS = 5 * 60_000;
const MAX_REFS = 4;
const JOB_DEADLINE_MS = 12 * 60_000;

/**
 * 生成任务：一张图一个任务。创建时逐张扣费（idemKey = gen:<任务ID>），进内存队列；
 * 工作循环按全站并发、每人并发取任务，逐张轮换首选接口，成功存图，全部失败就退费。
 * 进程重启时把「生成中」的任务放回队列重跑，没退成的费用再退一次。
 */
export function createJobs({ db, settings, providers, images, wallet, styles, log = console }) {
  const running = new Map();
  let refundTimer = null;
  const billing = createJobBilling({ db, wallet, log });
  const batches = createJobBatches({ db, settings, images, providers, styles });

  const get = (id) => db.prepare('SELECT * FROM generations WHERE id = ? AND deleted_at IS NULL').get(id);

  function validate(user, input) {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) throw badRequest('先写点提示词');
    if (prompt.length > MAX_PROMPT_LENGTH) throw badRequest(`提示词最多 ${MAX_PROMPT_LENGTH} 字`);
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

  async function create(user, input) {
    const v = validate(user, input);
    if (!providers.hasCandidates({ needEdit: v.refIds.length > 0 })) {
      throw unavailable(v.refIds.length ? '暂时没有可用的改图接口，请先不加参考图' : '生图服务还没配置好，请稍后再来', 'NO_PROVIDER');
    }
    const mode = v.refIds.length ? 'edit' : 'text';
    const cost = settings.get('pricing')[mode];
    const item = {
      mode, cost, prompt: v.prompt, final_prompt: buildPrompt({ prompt: v.prompt, style: v.style, safety: settings.get('safety'), noText: v.noText }),
      style_id: v.style?.id ?? null, ratio: v.ratio.id, size: v.ratio.size, ref_ids: JSON.stringify(v.refIds),
      no_text: Number(v.noText), is_public: Number(v.isPublic), remix_of: v.remixOf
    };
    return submit(user, batches.reserve(user.id, Array(v.count).fill(item)), { remixOf: v.remixOf });
  }

  async function submit(user, reservation, options) {
    const balance = await billing.chargeBatch(user, reservation);
    try {
      batches.enqueue(reservation, options);
    } catch (error) {
      await billing.cancelBatch(reservation, error.message);
      throw error;
    }
    kick();
    return { batchId: options.retryBatchId ?? reservation.batchId, ids: reservation.ids, balance };
  }

  /** 取下一个能跑的任务：最早排队、且这个用户没超过每人并发 */
  function next(limits) {
    const busy = db.prepare("SELECT user_id, COUNT(*) AS n FROM generations WHERE status = 'running' AND deleted_at IS NULL GROUP BY user_id").all();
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
      const started = now();
      const claimed = db.prepare(`UPDATE generations SET status = 'running', started_at = ?
        WHERE id = ? AND status = 'queued' AND deleted_at IS NULL`).run(started, job.id).changes;
      if (!claimed) continue;
      const controller = new AbortController();
      running.set(job.id, controller);
      const claimedJob = { ...job, started_at: started };
      run(claimedJob, controller.signal).catch(async (err) => {
        log.error?.(`任务 ${job.id} 异常：${err.stack || err.message}`);
        await fail(claimedJob, '生成任务异常，请稍后再试');
      }).finally(() => {
        running.delete(job.id);
        kick();
      });
    }
  }

  async function saveResult(job, { buffer, candidate, signal, started, attempted }) {
    if (signal.aborted) return;
    let saved;
    try {
      saved = await images.saveGenerated(job.id, buffer);
    } finally {
      if (signal.aborted) images.removeGenerated(job.id);
    }
    if (signal.aborted) return;
    const host = providers.hostOf(candidate.provider);
    providers.markOk(candidate);
    db.prepare('INSERT INTO attempts (generation_id, provider_id, provider, model, ok, ms, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(job.id, candidate.provider.id, host, candidate.model, Date.now() - attempted, now());
    const done = now();
    const result = db.prepare(`
      UPDATE generations SET status = 'done', provider = ?, model = ?, width = ?, height = ?, ext = ?, bytes = ?,
        duration_ms = ?, finished_at = ?, published_at = CASE WHEN is_public = 1 THEN ? ELSE published_at END, error = ''
      WHERE id = ? AND status = 'running' AND deleted_at IS NULL
    `).run(host, candidate.model, saved.width, saved.height, saved.ext, saved.bytes, Date.now() - started, done, done, job.id);
    if (!result.changes) images.removeGenerated(job.id);
  }

  async function run(job, signal) {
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
      if (signal.aborted) return;
      const t = Date.now();
      const host = providers.hostOf(c.provider);
      try {
        const buffer = await providers.generateOnce(c, { prompt: job.final_prompt, size: job.size, refs, signal });
        await saveResult(job, { buffer, candidate: c, signal, started, attempted: t });
        return;
      } catch (err) {
        if (signal.aborted) {
          if (err !== signal.reason && err.name !== 'AbortError') log.warn?.(`已取消的任务 ${job.id}：${err.message}`);
          return;
        }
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
    const result = db.prepare(`UPDATE generations SET status = 'failed', error = ?, finished_at = ?, duration_ms = ?
      WHERE id = ? AND status = 'running' AND deleted_at IS NULL`)
      .run(error, now(), job.started_at ? Date.now() - Date.parse(job.started_at) : null, job.id);
    if (result.changes) await billing.refund(job.id);
  }

  return {
    create,
    kick,
    get,
    refund: billing.refund,
    retryRefunds: billing.retryRefunds,
    retryQuote: (user, batchId) => batches.retryQuote(user.id, batchId),
    retry(user, batchId, confirmation) {
      const reservation = batches.reserveRetry(user.id, batchId, confirmation);
      return submit(user, reservation, { retryBatchId: batchId });
    },
    running: () => running.size,
    start() {
      // 上次进程退出时还在生成的，放回队列重跑（费用已扣过，不再扣）
      db.prepare(`UPDATE generations SET status = 'failed', error = '已删除', finished_at = COALESCE(finished_at, deleted_at)
        WHERE deleted_at IS NOT NULL AND status IN ('running','queued')`).run();
      const n = db.prepare("UPDATE generations SET status = 'queued', started_at = NULL WHERE status = 'running' AND deleted_at IS NULL").run().changes;
      if (n) log.info?.(`${n} 个中断的任务重新排队`);
      // 只有整批扣费完成且明确入队的任务可以出图，旧版滞留的扣费记录也按取消处理。
      billing.recoverCharging();
      kick();
      const retry = () => billing.retryRefunds().catch((err) => log.error?.(`补退任务异常：${err.message}`));
      retry();
      refundTimer = setInterval(retry, REFUND_INTERVAL_MS);
      refundTimer.unref();
    },
    stop() {
      clearInterval(refundTimer);
    },
    async remove(user, id, { cancelOnly = false } = {}) {
      const job = get(id);
      if (!job || job.error === CHARGING || (job.user_id !== user.id && user.role !== 'admin')) throw notFound('作品不存在');
      if (job.status === 'queued' || job.status === 'running') {
        const at = now();
        db.prepare(`UPDATE generations SET deleted_at = ?, is_public = 0, status = 'failed', error = '已删除',
          finished_at = ?, duration_ms = ? WHERE id = ?`)
          .run(at, at, job.started_at ? Date.now() - Date.parse(job.started_at) : null, id);
        running.get(id)?.abort();
        await billing.refund(id);
        return;
      }
      if (cancelOnly) throw conflict('这张图已结束，作品状态已更新');
      db.prepare('UPDATE generations SET deleted_at = ?, is_public = 0 WHERE id = ?').run(now(), id);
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
