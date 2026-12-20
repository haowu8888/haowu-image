import { createReadStream, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { AppError, badRequest } from '../shared/errors.js';

const MAX_BODY_BYTES = 64 * 1024;
const GZIP_MIN_BYTES = 1024;
const COMPRESSIBLE_EXT = new Set(['.html', '.css', '.js', '.svg', '.json']);
const acceptsGzip = (req) => /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
const makeEtag = (stat) => `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
const matchesEtag = (req, etag) => String(req?.headers?.['if-none-match'] || '').split(',').map((s) => s.trim()).includes(etag);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

export function createRouter() {
  const routes = [];
  return {
    add(method, path, handler, opts = {}) {
      const keys = [];
      const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
      routes.push({ method, pattern, keys, handler, opts });
    },
    match(method, pathname) {
      let pathMatched = false;
      for (const r of routes) {
        const m = r.pattern.exec(pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue;
        const params = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        return { route: r, params };
      }
      return pathMatched ? { methodNotAllowed: true } : null;
    }
  };
}

/** 读原始请求体；超过 maxBytes 直接 413（上传图片时放大上限） */
export async function readBuffer(req, maxBytes = MAX_BODY_BYTES) {
  if (Number(req.headers['content-length'] || 0) > maxBytes) throw new AppError(413, 'BODY_TOO_LARGE', '请求内容太大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new AppError(413, 'BODY_TOO_LARGE', '请求内容太大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readRawBody(req) {
  return (await readBuffer(req)).toString('utf8');
}

export function parseBody(text, contentType) {
  if (!text) return {};
  const type = String(contentType || '').split(';')[0].trim();
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(text));
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed;
  } catch {
    throw badRequest('请求内容不是有效的 JSON');
  }
}

export async function readBody(req) {
  return parseBody(await readRawBody(req), req.headers['content-type']);
}

export function sendJson(res, status, data) {
  const raw = Buffer.from(JSON.stringify(data));
  const useGzip = raw.length >= GZIP_MIN_BYTES && acceptsGzip(res.req);
  const body = useGzip ? gzipSync(raw, { level: 5 }) : raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length
  };
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  res.end(body);
}

export function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

export function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

export function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

export function setCookie(res, name, value, { maxAgeSec, secure }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

/** 取客户端 IP：只信任 trustProxy 层反向代理追加的 X-Forwarded-For */
export function clientIp(req, trustProxy) {
  const remote = req.socket.remoteAddress || '';
  if (!trustProxy) return remote;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  chain.push(remote);
  return chain[Math.max(0, chain.length - 1 - trustProxy)] || remote;
}

export function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data: blob:",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "form-action 'self'"
  ].join('; '));
}

/** 发一个本地文件（生成的图片）；immutable 是因为同一个地址的内容永远不变 */
export function sendFile(req, res, file, { download, cache = 'private, max-age=31536000, immutable' } = {}) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return false;
  }
  const etag = makeEtag(stat);
  const headers = { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': cache, ETag: etag };
  if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`;
  if (!download && matchesEtag(req, etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
  return true;
}

/** 静态文件；/、/admin、/login 这类无扩展名路径映射到同名 .html */
export function serveStatic(req, res, publicDir, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (!extname(rel)) rel += '.html';
  const file = normalize(join(publicDir, rel));
  if (!file.startsWith(publicDir + sep)) return false;
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = extname(file);
  const etag = makeEtag(stat);
  const compressible = COMPRESSIBLE_EXT.has(ext) && stat.size >= GZIP_MIN_BYTES;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    ETag: etag
  };
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (matchesEtag(req, etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  if (compressible && acceptsGzip(req)) {
    const gz = gzipSync(readFileSync(file), { level: 5 });
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else res.end(gz);
    return true;
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
  return true;
}

