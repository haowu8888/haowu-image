import { tx } from '../db/connection.js';
import { paymentRequired } from '../shared/errors.js';
import { now } from '../shared/util.js';

const BALANCE_TTL_MS = 30_000;

/**
 * 积分钱包。接了通行证：扣费 / 退费都调通行证（idemKey 幂等），本地 users.balance 只是缓存；
 * 没接（本地开发）：余额就记在 users.balance，流水在 local_ledger。两种实现接口一样。
 */
export function createWallet(db, pass) {
  const setCache = (userId, balance) => {
    if (Number.isInteger(balance)) db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balance, userId);
    return balance;
  };
  const refreshedAt = new Map();
  const inflight = new Map();

  if (pass) {
    function syncRemote(user) {
      const existing = inflight.get(user.id);
      if (existing) return existing;
      const task = pass.getUser(user.pass_user_id)
        .then((res) => {
          refreshedAt.set(user.id, Date.now());
          return setCache(user.id, res.balance);
        })
        .catch(() => {
          // 失败也短暂节流，避免通行证抖动时每个请求反复打 10s 超时
          refreshedAt.set(user.id, Date.now());
          return user.balance;
        })
        .finally(() => inflight.delete(user.id));
      inflight.set(user.id, task);
      return task;
    }

    return {
      remote: true,
      isStale(user) {
        return Date.now() - (refreshedAt.get(user.id) || 0) >= BALANCE_TTL_MS;
      },
      async balance(user, { force = false, background = false } = {}) {
        const last = refreshedAt.get(user.id) || 0;
        const stale = Date.now() - last >= BALANCE_TTL_MS;
        if (!force && !stale) return user.balance;
        const task = syncRemote(user);
        if (background && !force) return user.balance;
        return task;
      },
      async consume(user, amount, idemKey, note) {
        if (amount <= 0) return user.balance;
        try {
          return setCache(user.id, (await pass.consume({ userId: user.pass_user_id, amount, idemKey, note })).balance);
        } catch (err) {
          if (err.code === 'INSUFFICIENT_POINTS') {
            setCache(user.id, err.extra?.balance);
            throw paymentRequired(`积分不够：需要 ${amount}，还剩 ${err.extra?.balance ?? 0}`, 'INSUFFICIENT_POINTS', { balance: err.extra?.balance, need: amount });
          }
          throw err;
        }
      },
      async refund(user, idemKey) {
        return setCache(user.id, (await pass.refund({ userId: user.pass_user_id, idemKey })).balance);
      },
      async grant(user, amount, idemKey, note) {
        return setCache(user.id, (await pass.grant({ userId: user.pass_user_id, amount, idemKey, note })).balance);
      }
    };
  }

  const balanceOf = (userId) => db.prepare('SELECT balance FROM users WHERE id = ?').get(userId).balance;
  return {
    remote: false,
    isStale: () => false,
    async balance(user) {
      return balanceOf(user.id);
    },
    async consume(user, amount, idemKey, note) {
      if (amount <= 0) return balanceOf(user.id);
      return tx(db, () => {
        if (db.prepare('SELECT 1 FROM local_ledger WHERE idem_key = ?').get(idemKey)) return balanceOf(user.id);
        const balance = balanceOf(user.id);
        if (balance < amount) throw paymentRequired(`积分不够：需要 ${amount}，还剩 ${balance}`, 'INSUFFICIENT_POINTS', { balance, need: amount });
        db.prepare('INSERT INTO local_ledger (idem_key, user_id, amount, note, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(idemKey, user.id, -amount, note, now());
        db.prepare('UPDATE users SET balance = balance - ? WHERE id = ?').run(amount, user.id);
        return balance - amount;
      });
    },
    async refund(user, idemKey) {
      return tx(db, () => {
        const row = db.prepare('SELECT * FROM local_ledger WHERE idem_key = ? AND refunded_at IS NULL').get(idemKey);
        if (row && row.amount < 0) {
          db.prepare('UPDATE local_ledger SET refunded_at = ? WHERE idem_key = ?').run(now(), idemKey);
          db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(-row.amount, user.id);
        }
        return balanceOf(user.id);
      });
    },
    async grant(user, amount, idemKey, note) {
      return tx(db, () => {
        if (!db.prepare('SELECT 1 FROM local_ledger WHERE idem_key = ?').get(idemKey)) {
          db.prepare('INSERT INTO local_ledger (idem_key, user_id, amount, note, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(idemKey, user.id, amount, note, now());
          db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(amount, user.id);
        }
        return balanceOf(user.id);
      });
    }
  };
}
