import { AppError, badGateway } from '../shared/errors.js';

const TIMEOUT_MS = 10_000;

/**
 * Haowu 通行证服务端接口：单点登录换用户、余额扣费/退回/赠送。
 * 认证用 HTTP Basic（应用 ID + 密钥），密钥只在服务端。
 */
export function createPassClient({ url, clientId, clientSecret, fetchImpl = fetch }) {
  const auth = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;

  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(url + path, {
        method,
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (err) {
      throw badGateway(`连不上 Haowu 通行证，请稍后再试（${err.message}）`, 'PASS_UNAVAILABLE');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // 余额不足等业务错误原样带回；通行证自己出错统一算 502
      const remote = data?.error || {};
      throw new AppError(res.status >= 500 ? 502 : res.status, remote.code || 'PASS_ERROR',
        remote.message || `通行证返回 ${res.status}`, remote);
    }
    return data;
  }

  async function changeBalance(path, input) {
    const data = await call('POST', path, input);
    if (!Number.isSafeInteger(data?.balance) || data.balance < 0) {
      throw badGateway('通行证未返回有效的积分余额', 'PASS_UNCONFIRMED');
    }
    return data;
  }

  return {
    url,
    authorizeUrl(redirectUri, state) {
      return `${url}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state })}`;
    },
    exchange: (code, redirectUri) => call('POST', '/oauth/token', { code, redirect_uri: redirectUri }),
    getUser: (passUserId) => call('GET', `/api/apps/v1/users/${passUserId}`),
    consume: (input) => changeBalance('/api/apps/v1/wallet/consume', input),
    refund: (input) => changeBalance('/api/apps/v1/wallet/refund', input),
    grant: (input) => call('POST', '/api/apps/v1/wallet/grant', input),
    ledger: (passUserId) => call('GET', `/api/apps/v1/users/${passUserId}/ledger`)
  };
}
