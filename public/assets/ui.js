// 三个页面共用：接口请求、提示、确认框、顶栏、图标
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export class ApiError extends Error {
  constructor(status, error) {
    super(error.message || `请求失败（${status}）`);
    this.status = status;
    this.code = error.code;
    this.data = error;
  }
}

export async function api(path, { method = 'GET', body, raw, headers, format } = {}) {
  const init = { method, headers: { ...headers }, credentials: 'same-origin' };
  if (raw) init.body = raw;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, { message: '网络断了，检查一下网络再试' });
  }
  if (res.ok && format === 'blob') return res.blob();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || {});
  return data;
}

export function toast(message, type = '') {
  let box = $('.toasts');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toasts';
    box.setAttribute('role', 'status');
    document.body.append(box);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.append(el);
  setTimeout(() => el.remove(), type === 'err' ? 5000 : 2600);
}

export const toastError = (err) => toast(err.message || String(err), 'err');

/** 确认框，返回 Promise<boolean> */
export function confirmDialog({ title, message = '', ok = '确定', danger = false }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = `<form method="dialog" class="modal"><h3>${esc(title)}</h3>${message ? `<p>${esc(message)}</p>` : ''}
      <div class="acts"><button class="btn ghost" value="no">取消</button><button class="btn ${danger ? 'danger' : 'primary'}" value="yes">${esc(ok)}</button></div></form>`;
    document.body.append(d);
    d.addEventListener('close', () => {
      resolve(d.returnValue === 'yes');
      d.remove();
    });
    d.showModal();
  });
}

/** 输入框弹窗，返回输入值或 null */
export function promptDialog({ title, label = '', value = '', ok = '确定', type = 'text' }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = `<form method="dialog" class="modal"><h3>${esc(title)}</h3>
      <label class="field"><span>${esc(label)}</span><input class="input" name="v" type="${type}" value="${esc(value)}"></label>
      <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" value="yes">${esc(ok)}</button></div></form>`;
    document.body.append(d);
    d.addEventListener('close', () => {
      resolve(d.returnValue === 'yes' ? $('input', d).value : null);
      d.remove();
    });
    d.showModal();
    $('input', d).select();
  });
}

export function timeAgo(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} 天前`;
  return formatTime(iso);
}

export function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'ok');
  } catch {
    toast('复制失败，请手动选中复制', 'err');
  }
}

const I = (d, extra = '') => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
export const icons = {
  sparkle: I('<path d="M12 3l1.8 4.9L19 9.7l-5.2 1.8L12 16.5l-1.8-5L5 9.7l5.2-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>'),
  wand: I('<path d="M15 4V2M15 10V8M11 6h2M17 6h2M3 21l12-12"/><path d="M18.5 9.5l1 1M18.5 2.5l1-1"/>'),
  dice: I('<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r=".9" fill="currentColor"/><circle cx="15" cy="9" r=".9" fill="currentColor"/><circle cx="12" cy="12" r=".9" fill="currentColor"/><circle cx="9" cy="15" r=".9" fill="currentColor"/><circle cx="15" cy="15" r=".9" fill="currentColor"/>'),
  upload: I('<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3"/>'),
  plus: I('<path d="M12 5v14M5 12h14"/>'),
  x: I('<path d="M6 6l12 12M18 6L6 18"/>'),
  download: I('<path d="M12 4v12M7 11l5 5 5-5"/><path d="M4 20h16"/>'),
  trash: I('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  copy: I('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 011-1h10"/>'),
  heart: I('<path d="M12 20s-7-4.4-7-10a4 4 0 017-2.6A4 4 0 0119 10c0 5.6-7 10-7 10z"/>'),
  globe: I('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 3 2.5 15 0 18M12 3c-2.5 3-2.5 15 0 18"/>'),
  lock: I('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>'),
  redo: I('<path d="M20 7v5h-5"/><path d="M20 12a8 8 0 10-2.3 5.7"/>'),
  image: I('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>'),
  star: I('<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>'),
  remix: I('<path d="M4 7h11l-3-3M20 17H9l3 3"/><path d="M15 7a5 5 0 015 5M9 17a5 5 0 01-5-5"/>'),
  grid: I('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  batches: I('<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/>'),
  chevLeft: I('<path d="M15 18l-6-6 6-6"/>'),
  chevRight: I('<path d="M9 18l6-6-6-6"/>'),
  search: I('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>')
};

function syncAccount(id) {
  const key = 'xy-session-owner';
  const owner = String(id ?? 'guest');
  try {
    localStorage.setItem(key, owner);
  } catch (error) {
    console.error('无法同步标签页账号状态', error);
  }
  window.addEventListener('storage', (event) => {
    if (event.key === key && event.newValue !== owner) location.reload();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
}

/** 顶栏：品牌、导航、积分、头像菜单。me 来自 /api/me */
export function renderTopbar(me, active) {
  const bar = $('#topbar');
  syncAccount(me.user?.id);
  const u = me.user;
  const right = u
    ? `<a class="points" href="${esc(me.pass?.shopUrl || '#')}" ${me.pass ? 'target="_blank" rel="noopener"' : ''} title="积分余额，点击购买">${icons.sparkle.replace('<svg', '<svg width="14" height="14"')}<span id="balance">${u.balance}</span></a>
       <button class="avatar" id="avatar" aria-haspopup="menu" aria-label="账号菜单">${esc((u.name || u.email).slice(0, 1).toUpperCase())}</button>
       <div class="menu" id="menu" hidden role="menu">
         <div class="who">${esc(u.name)}<br>${esc(u.email)}</div>
         ${me.pass ? `<a href="${esc(me.pass.shopUrl)}" target="_blank" rel="noopener">购买积分</a><a href="${esc(me.pass.centerUrl)}" target="_blank" rel="noopener">账号中心</a>` : ''}
         ${u.role === 'admin' ? '<a href="/admin">后台管理</a>' : ''}
         <button id="logout">退出登录</button>
       </div>`
    : `<button class="btn primary sm" id="login">登录</button>`;
  bar.innerHTML = `
    <a class="brand" href="/"><span class="brand-mark"></span>${esc(me.siteName)}<small>AI 画室</small></a>
    <nav class="nav"><a href="/" class="${active === 'studio' ? 'active' : ''}">创作</a><a href="/explore" class="${active === 'explore' ? 'active' : ''}">广场</a></nav>
    <div class="topbar-right">${right}</div>`;
  if (u) {
    const menu = $('#menu');
    $('#avatar').onclick = (e) => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
    };
    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target)) menu.hidden = true;
    });
    $('#logout').onclick = async () => {
      try {
        await api('/auth/logout', { method: 'POST' });
        location.replace('/');
      } catch (error) {
        toastError(error);
      }
    };
    if (me.balanceStale) {
      api('/api/me/balance').then((r) => setBalance(r.balance)).catch(() => {});
    }
  } else {
    $('#login').onclick = () => login(me);
  }
  if (me.notice) {
    const n = document.createElement('div');
    n.className = 'notice';
    n.innerHTML = `<div>${esc(me.notice)}</div>`;
    bar.after(n);
  }
  const err = new URLSearchParams(location.search).get('loginError');
  if (err) {
    toast(`登录失败：${err}`, 'err');
    history.replaceState(null, '', location.pathname + location.hash);
  }
}

export function setBalance(n) {
  const el = $('#balance');
  if (el && Number.isInteger(n)) el.textContent = n;
}

/** 去登录：接了通行证跳过去；本地开发弹邮箱框 */
export async function login(me) {
  if (!me.devLogin) {
    location.href = `/auth/login?return=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
    return;
  }
  const email = await promptDialog({ title: '本地开发登录', label: '邮箱（没接通行证，只在本机可用）', value: 'dev@example.com', type: 'email' });
  if (!email) return;
  try {
    await api('/auth/dev', { method: 'POST', body: { email } });
    location.reload();
  } catch (err) {
    toastError(err);
  }
}

export function styleArt(style) {
  if (style.cover) return `<img src="${esc(style.cover)}" alt="" loading="lazy">`;
  if (style.id === 'none') return '<i class="blank-style" aria-hidden="true"></i>';
  return `<i class="custom-style" aria-hidden="true">${esc(style.name.slice(0, 1))}</i>`;
}

export function ratioIcon(id, max = 16) {
  const [w, h] = id.split(':').map(Number);
  const s = max / Math.max(w, h);
  return `<i class="ratio-ico" style="width:${Math.round(w * s)}px;height:${Math.round(h * s)}px"></i>`;
}
