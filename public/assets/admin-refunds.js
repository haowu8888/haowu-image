import { $, api, esc, formatTime } from './ui.js';

const PAGE_SIZE = 50;
const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_HOURS = 24;

function durationSince(iso) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / MINUTE_MS));
  const hours = Math.floor(minutes / HOUR_MINUTES);
  if (hours >= DAY_HOURS) return `${Math.floor(hours / DAY_HOURS)} 天 ${hours % DAY_HOURS} 小时`;
  if (hours) return `${hours} 小时 ${minutes % HOUR_MINUTES} 分钟`;
  return `${minutes} 分钟`;
}

function refundRow(item) {
  return `<tr>
    <td><b>${esc(item.id)}</b><div class="muted">批次 ${esc(item.batchId)} · 用户 ${item.userId}</div></td>
    <td class="num">${item.cost}</td>
    <td><span class="pill warn">${item.debitConfirmed ? '待退款' : '待核对扣费'}</span><div class="muted">${esc(item.reason)}</div></td>
    <td>${durationSince(item.pendingSince)}<div class="muted">${esc(formatTime(item.pendingSince))}</div></td>
    <td class="err-cell">${esc(item.lastError || '—')}</td>
    <td class="muted">${esc(formatTime(item.attemptedAt) || '—')}</td>
  </tr>`;
}

export async function refunds() {
  const route = location.hash;
  const cursor = Math.max(0, Number(new URLSearchParams(route.split('?')[1]).get('cursor')) || 0);
  const { items, next } = await api(`/api/admin/refunds?cursor=${cursor}`);
  if (location.hash !== route) return;
  $('#view').innerHTML = `
    <h2>积分对账</h2>
    <div class="panel">
      ${items.length ? `<div class="table-wrap"><table class="tbl">
        <thead><tr><th>任务 ID</th><th class="num">积分</th><th>状态</th><th>待处理时长</th><th>最近一次错误</th><th>最近一次尝试</th></tr></thead>
        <tbody>${items.map(refundRow).join('')}</tbody>
      </table></div>` : '<div class="muted">当前没有待对账的积分记录</div>'}
      ${cursor || next !== null ? `<div class="toolbar">
        ${cursor ? `<a class="btn sm" href="#refunds?cursor=${Math.max(0, cursor - PAGE_SIZE)}">上一页</a>` : ''}
        ${next === null ? '' : `<a class="btn sm" href="#refunds?cursor=${next}">下一页</a>`}
      </div>` : ''}
    </div>`;
}
