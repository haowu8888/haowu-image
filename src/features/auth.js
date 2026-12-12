import { randomBytes } from 'node:crypto';
import { tx } from '../db/connection.js';
import { forbidden, unauthorized } from '../shared/errors.js';
import { now, sha256 } from '../shared/util.js';

export const SESSION_COOKIE = 'xy_session';
export const SESSION_TTL_SEC = 30 * 86400;

/** 本站会话。账号只从通行证单点登录来（本地开发用 devLogin），本站不存密码 */
export function createAuth(db, config) {
  const roleFor = (email) => (config.adminEmails.has(email.toLowerCase()) ? 'admin' : 'user');

  function createSession(userId) {
    const token = randomBytes(32).toString('base64url');
    const t = now();
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString(), t);
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(t, userId);
    return token;
  }

  /** 按邮箱建号或更新；管理员身份每次登录按 ADMIN_EMAILS 重算（从名单删掉就降回普通用户） */
  function upsert({ email, displayName = '', passUserId = null, balance }) {
    return tx(db, () => {
      const role = roleFor(email);
      let user = passUserId ? db.prepare('SELECT * FROM users WHERE pass_user_id = ?').get(passUserId) : null;
      user ||= db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (user) {
        db.prepare('UPDATE users SET email = ?, display_name = ?, role = ?, pass_user_id = COALESCE(?, pass_user_id), balance = COALESCE(?, balance) WHERE id = ?')
          .run(email, displayName || user.display_name, role, passUserId, Number.isInteger(balance) ? balance : null, user.id);
        return user.id;
      }
      return Number(db.prepare(`
        INSERT INTO users (pass_user_id, email, display_name, role, balance, created_at) VALUES (?, ?, ?, ?, ?, ?)
      `).run(passUserId, email, displayName, role, Number.isInteger(balance) ? balance : 0, now()).lastInsertRowid);
    });
  }

  return {
    createSession,
    upsert,
    signInPass({ user, balance }) {
      const userId = upsert({ email: user.email, displayName: user.displayName || '', passUserId: user.id, balance });
      const row = db.prepare('SELECT status FROM users WHERE id = ?').get(userId);
      if (row.status !== 'active') throw forbidden('账号已被停用');
      return createSession(userId);
    },
    userByToken(token) {
      if (!token) return null;
      const row = db.prepare(`
        SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?
      `).get(sha256(token), now());
      return row && row.status === 'active' ? row : null;
    },
    logout(token) {
      if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    },
    require(user) {
      if (!user) throw unauthorized();
      return user;
    },
    requireAdmin(user) {
      if (!user) throw unauthorized();
      if (user.role !== 'admin') throw forbidden();
      return user;
    },
    purgeExpired() {
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
    }
  };
}
