import { createHash, randomBytes } from 'node:crypto';

export const now = () => new Date().toISOString();
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const ALPHABET = '0123456789abcdefghijkmnopqrstuvwxyz';
/** 短 ID（作品、上传、批次），去掉了易混的 l */
export function shortId(len = 12) {
  const bytes = randomBytes(len);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export function audit(db, userId, action, detail = {}) {
  db.prepare('INSERT INTO audit_logs (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)')
    .run(userId ?? null, action, JSON.stringify(detail), now());
}

/** 只留尾号，后台展示密钥用 */
export const maskKey = (key) => (key ? `••••${String(key).slice(-4)}` : '');
