import { $, api, esc, formatTime } from './ui.js';

const view = $('#view');
const sec = (ms) => (ms != null ? `${(ms / 1000).toFixed(1)} 秒` : '—');
const SOURCE_LABEL = { gateway: '生图网关', studio: '创作台', test: '接口测试' };

export async function logs(tab = 'gateway', cursor = 0, filters = {}) {
  if (tab === 'attempts') return renderAttempts(cursor, { source: 'gateway', ok: '', q: '', ...filters });
  return renderGateway(cursor, { status: '', mode: '', q: '', ...filters });
}

function tabsHtml(active) {
  return `
    <h2>调用记录 <small>查看统一生图网关（/v1/images/*）请求日志与全部上游接口调用明细及报错</small></h2>
    <div class="log-tabs">
      <button class="btn ${active === 'gateway' ? 'on' : ''}" data-tab="gateway">网关请求记录</button>
      <button class="btn ${active === 'attempts' ? 'on' : ''}" data-tab="attempts">上游调用明细（含历史网关报错）</button>
    </div>`;
}

function bindTabs() {
  for (const btn of view.querySelectorAll('[data-tab]')) {
    btn.onclick = () => logs(btn.dataset.tab, 0, {});
  }
}

async function renderGateway(cursor, filters) {
  const qs = new URLSearchParams({ cursor, status: filters.status || '', mode: filters.mode || '', q: filters.q || '' });
  const r = await api(`/api/admin/gateway-logs?${qs}`);
  view.innerHTML = `
    ${tabsHtml('gateway')}
    <form class="toolbar" id="gwFilter">
      <select class="input" name="status" style="min-width:110px">
        ${[['', '全部状态'], ['failed', '仅失败'], ['done', '仅成功']].map(([v, t]) => `<option value="${v}" ${filters.status === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <select class="input" name="mode" style="min-width:110px">
        ${[['', '全部模式'], ['text', '文生图'], ['edit', '参考图改图']].map(([v, t]) => `<option value="${v}" ${filters.mode === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <input class="input" name="q" value="${esc(filters.q || '')}" placeholder="请求 ID / 密钥名 / 接口 / 模型 / 提示词 / 报错">
      <button class="btn">筛选</button>
      <button class="btn ghost" type="button" id="gwRefresh">刷新</button>
    </form>
    <div class="panel table-wrap">
      ${r.items.length ? `<table class="tbl"><thead><tr>
        <th>时间</th><th>请求</th><th>模式 / 尺寸</th><th>命中接口 / 模型</th><th class="num">尝试</th><th class="num">耗时</th><th>状态 / 详情</th>
      </tr></thead><tbody>
        ${r.items.map((item) => `<tr>
          <td class="muted" style="white-space:nowrap">${esc(formatTime(item.createdAt))}</td>
          <td><div><code>${esc(item.id)}</code>${item.keyName ? ` <span class="pill">${esc(item.keyName)}</span>` : ''}</div><div class="muted">req: ${esc(item.requestedModel)}</div></td>
          <td style="white-space:nowrap"><span class="pill">${item.mode === 'edit' ? `改图(${item.refCount})` : '文生图'}</span> <span class="muted">${esc(item.size)}${item.n > 1 ? ` ×${item.n}` : ''}</span></td>
          <td>${item.provider ? `<div>${esc(item.provider)}</div><div class="muted">${esc(item.model)}</div>` : '<span class="muted">—</span>'}</td>
          <td class="num">${item.attemptsCount}</td>
          <td class="num" style="white-space:nowrap">${sec(item.durationMs)}</td>
          <td>
            <div>${item.status === 'done' ? '<span class="pill ok">成功</span>' : '<span class="pill bad">失败</span>'}
              ${item.error ? `<span class="err-cell">${esc(item.error)}</span>` : ''}</div>
            <details class="log-detail" ${item.status === 'failed' ? 'open' : ''}><summary>提示词与上游尝试明细（${item.attempts.length}）</summary>
              <pre>${esc(item.attempts.length
                ? item.attempts.map((a) => `${a.ok ? '✓' : '✗'} ${a.provider} ${a.model} ${a.ms}ms${a.error ? ` — ${a.error}` : ''}`).join('\n')
                : '（未触发上游调用）')}\n\nPrompt:\n${esc(item.prompt)}</pre>
            </details>
          </td>
        </tr>`).join('')}
      </tbody></table>` : '<div class="empty"><b>还没有网关请求记录</b>调用 /v1/images/generations 或 /v1/images/edits 后会在这里显示；若想看部署前的历史报错，可切换到「上游调用明细」。</div>'}
    </div>
    <div class="toolbar">${cursor ? '<button class="btn" id="prev">上一页</button>' : ''}${r.next !== null ? '<button class="btn" id="next">下一页</button>' : ''}</div>`;
  bindTabs();
  $('#gwFilter').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    renderGateway(0, { status: f.get('status'), mode: f.get('mode'), q: f.get('q') });
  };
  $('#gwRefresh').onclick = () => renderGateway(cursor, filters);
  $('#prev')?.addEventListener('click', () => renderGateway(Math.max(0, cursor - 50), filters));
  $('#next')?.addEventListener('click', () => renderGateway(r.next, filters));
}

async function renderAttempts(cursor, filters) {
  const qs = new URLSearchParams({ cursor, source: filters.source || '', ok: filters.ok || '', q: filters.q || '' });
  const r = await api(`/api/admin/attempts?${qs}`);
  view.innerHTML = `
    ${tabsHtml('attempts')}
    <form class="toolbar" id="atFilter">
      <select class="input" name="source" style="min-width:120px">
        ${[['', '全部来源'], ['gateway', '生图网关'], ['studio', '创作台'], ['test', '接口测试']].map(([v, t]) => `<option value="${v}" ${filters.source === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <select class="input" name="ok" style="min-width:110px">
        ${[['', '全部结果'], ['0', '仅失败'], ['1', '仅成功']].map(([v, t]) => `<option value="${v}" ${filters.ok === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <input class="input" name="q" value="${esc(filters.q || '')}" placeholder="任务/请求 ID / 接口 / 模型 / 报错">
      <button class="btn">筛选</button>
      <button class="btn ghost" type="button" id="atRefresh">刷新</button>
    </form>
    <div class="panel table-wrap">
      ${r.items.length ? `<table class="tbl"><thead><tr>
        <th>时间</th><th>来源 / ID</th><th>接口</th><th>模型</th><th class="num">耗时</th><th>结果</th><th>错误信息</th>
      </tr></thead><tbody>
        ${r.items.map((a) => `<tr>
          <td class="muted" style="white-space:nowrap">${esc(formatTime(a.createdAt))}</td>
          <td style="white-space:nowrap"><span class="pill">${esc(SOURCE_LABEL[a.source] || a.source)}</span> <code class="muted">${esc(a.generationId)}</code></td>
          <td>${esc(a.provider)}</td>
          <td>${esc(a.model)}</td>
          <td class="num" style="white-space:nowrap">${a.ms}ms</td>
          <td>${a.ok ? '<span class="pill ok">成功</span>' : '<span class="pill bad">失败</span>'}</td>
          <td class="err-cell">${esc(a.error || '—')}</td>
        </tr>`).join('')}
      </tbody></table>` : '<div class="empty"><b>没有匹配的上游调用记录</b></div>'}
    </div>
    <div class="toolbar">${cursor ? '<button class="btn" id="prev">上一页</button>' : ''}${r.next !== null ? '<button class="btn" id="next">下一页</button>' : ''}</div>`;
  bindTabs();
  $('#atFilter').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    renderAttempts(0, { source: f.get('source'), ok: f.get('ok'), q: f.get('q') });
  };
  $('#atRefresh').onclick = () => renderAttempts(cursor, filters);
  $('#prev')?.addEventListener('click', () => renderAttempts(Math.max(0, cursor - 60), filters));
  $('#next')?.addEventListener('click', () => renderAttempts(r.next, filters));
}
