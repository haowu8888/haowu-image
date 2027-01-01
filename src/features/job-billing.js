import { tx } from '../db/connection.js';
import { AppError } from '../shared/errors.js';
import { now } from '../shared/util.js';

const REFUND_ERROR_LENGTH = 500;
const DECLINED_CODES = new Set(['INSUFFICIENT_POINTS', 'USER_NOT_FOUND', 'USER_DISABLED', 'IDEM_KEY_REUSED']);
export const CHARGING = '扣费中';
export const CHARGE_CANCELLED = '批次扣费未完成';
export const PENDING_REFUNDS = `status = 'failed' AND error != '${CHARGING}' AND cost > 0 AND refunded = 0
  AND (charged = 1 OR charge_in_flight = 1)`;

export function createJobBilling({ db, wallet, log }) {
  const refunding = new Set();
  const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

  function cancelCharging(batchId, chargeError = '') {
    tx(db, () => {
      db.prepare(`
        DELETE FROM generations WHERE batch_id = ? AND error = ?
          AND ((charged = 0 AND charge_in_flight = 0) OR refunded = 1 OR cost = 0)
      `).run(batchId, CHARGING);
      db.prepare(`
        UPDATE generations SET error = ?, is_public = 0, finished_at = ?, retry_of = NULL,
          refund_last_error = CASE WHEN charge_in_flight = 1 THEN ? ELSE refund_last_error END
        WHERE batch_id = ? AND error = ?
      `).run(CHARGE_CANCELLED, now(), chargeError.slice(0, REFUND_ERROR_LENGTH), batchId, CHARGING);
    });
  }

  async function refund(id) {
    const job = db.prepare(`SELECT * FROM generations WHERE id = ? AND ${PENDING_REFUNDS}`).get(id);
    if (!job || refunding.has(id)) return;
    refunding.add(id);
    try {
      db.prepare('UPDATE generations SET refund_last_attempt_at = ? WHERE id = ?').run(now(), id);
      const idemKey = `gen:${id}`;
      if (job.charge_in_flight && !wallet.remote) {
        const debit = db.prepare('SELECT 1 FROM local_ledger WHERE idem_key = ? AND user_id = ? AND amount < 0')
          .get(idemKey, job.user_id);
        if (!debit) {
          db.prepare("UPDATE generations SET charge_in_flight = 0, refund_last_error = '' WHERE id = ?").run(id);
          return;
        }
      }
      await wallet.refund(userById(job.user_id), idemKey);
      db.prepare(`
        UPDATE generations SET refunded = 1, charged = 1, charge_in_flight = 0, refund_last_error = '' WHERE id = ?
      `).run(id);
    } catch (err) {
      // 通行证的 CONSUME_NOT_FOUND 只能证明查询时没有流水。原扣费请求可能仍在途中。
      db.prepare('UPDATE generations SET refund_last_error = ? WHERE id = ?').run(err.message.slice(0, REFUND_ERROR_LENGTH), id);
      log.error?.(`退费失败 ${id}：${err.message}（稍后重试）`);
    } finally {
      refunding.delete(id);
    }
  }

  async function chargeOne(user, id, cost) {
    if (cost > 0) db.prepare('UPDATE generations SET charge_in_flight = 1 WHERE id = ?').run(id);
    try {
      const balance = await wallet.consume(user, cost, `gen:${id}`, `生成图片 ${id}`);
      db.prepare('UPDATE generations SET charged = ?, charge_in_flight = 0 WHERE id = ?').run(Number(cost > 0), id);
      return balance;
    } catch (err) {
      if (err instanceof AppError && err.status < 500 && DECLINED_CODES.has(err.code)) {
        db.prepare('UPDATE generations SET charge_in_flight = 0 WHERE id = ?').run(id);
      }
      throw err;
    }
  }

  async function chargeBatch(user, { batchId, ids, cost }) {
    let balance;
    try {
      for (const id of ids) balance = await chargeOne(user, id, cost);
      return balance;
    } catch (err) {
      const pending = await cancelBatch({ batchId, ids }, err.message);
      if (!(err instanceof AppError)) throw err;
      const current = userById(user.id).balance;
      const need = cost * ids.length;
      const reason = err.code === 'INSUFFICIENT_POINTS' ? `积分不够，本次需要 ${need} 积分，余额 ${current}` : err.message;
      const note = pending ? '，积分正在核对或退回' : '';
      throw new AppError(err.status, err.code, reason + note, { ...err.extra, need, balance: current, refundPending: pending });
    }
  }

  async function cancelBatch({ batchId, ids }, error) {
    cancelCharging(batchId, error);
    for (const id of ids) await refund(id);
    const pending = Boolean(db.prepare(`SELECT 1 FROM generations WHERE batch_id = ? AND ${PENDING_REFUNDS}`).get(batchId));
    db.prepare('DELETE FROM generations WHERE batch_id = ? AND (refunded = 1 OR charged = 0 AND charge_in_flight = 0)').run(batchId);
    return pending;
  }

  async function retryRefunds() {
    const rows = db.prepare(`SELECT id FROM generations WHERE ${PENDING_REFUNDS} ORDER BY finished_at, created_at, id`).all();
    for (const { id } of rows) await refund(id);
  }

  function recoverCharging() {
    const interrupted = db.prepare('SELECT DISTINCT batch_id FROM generations WHERE error = ?').all(CHARGING);
    for (const { batch_id } of interrupted) cancelCharging(batch_id);
  }

  return { chargeBatch, cancelBatch, refund, retryRefunds, recoverCharging };
}
