import { $, api, confirmDialog, esc, formatTime, toast, toastError } from './ui.js';
import { matchesKeywords, modelLookupDialog } from './admin-provider-models.js';
import { providerForm } from './admin-provider-form.js';

const view = $('#view');
const PROTOCOL_LABEL = {
  auto: '自动适配',
  images: '标准 /images',
  chat: 'Chat / CLIProxyAPI'
};
const RANGE_OPTIONS = [
  ['all', '全部'],
  ['30d', '近 30 天'],
  ['7d', '近 7 天'],
  ['24h', '近 24 小时']
];
const TEST_SIZES = ['1024x1024', '1536x2048', '2048x1536', '1152x2048', '2048x1152', '2048x2048'];
const DEFAULT_TEST_PROMPT = '一只坐在阳光窗台上的橘猫，温暖简约插画风格';

const formatBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const formatSec = (ms) => (ms ? `${(ms / 1000).toFixed(1)}s` : '—');
const formatRemain = (sec) => (sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60 ? `${sec % 60}秒` : ''}` : `${sec}秒`);

function attemptBadge({ ok }) {
  return ok ? '<span class="pill ok">成功</span>' : '<span class="pill bad">失败</span>';
}

function renderRecentAttempts(attempts) {
  return `<details class="prov-attempts">
    <summary title="从左到右由新到旧，展开查看详情"><span class="prov-attempt-badges">${attempts.map(attemptBadge).join('')}</span></summary>
    <ul>${attempts.map((attempt) => `<li>
      ${attemptBadge(attempt)}
      <time class="muted" datetime="${esc(attempt.createdAt)}">${esc(formatTime(attempt.createdAt))}</time>
      <span class="muted">${attempt.ms} ms</span>
      ${attempt.error ? `<div class="err-cell">${esc(attempt.error)}</div>` : ''}
    </li>`).join('')}</ul>
  </details>`;
}

function formatTestResult(r) {
  if (!r.ok) return `<span class="pill bad">失败</span> <span class="muted">${esc(r.error)}</span>`;
  const cpaHint = r.detected
    ? `<span class="pill warn">检测到 ${esc(r.detected)}${r.protocol === 'images' ? '（如有 Gemini 模型建议选自动适配）' : ''}</span> `
    : '';
  const totalHint = Number.isInteger(r.total) ? `共 ${r.total} 个模型，` : '';
  return `<span class="pill ok">连通 ${r.ms}ms</span> ${cpaHint}${r.missing?.length ? `<span class="pill bad">接口里没有：${esc(r.missing.join(', '))}</span> ` : ''}<span class="muted">${totalHint}疑似生图模型：${esc((r.models || []).join(', ') || '（列表里没有）')}</span>`;
}

let listQuery = '';
let statsRange = 'all';

export async function providers() {
  const { items, summary = { total: 0, ok: 0, failed: 0, avgMs: null } } = await api(`/api/admin/providers?range=${encodeURIComponent(statsRange)}`);
  const rate = summary.total ? Math.round((summary.ok / summary.total) * 100) : null;
  view.innerHTML = `
    <h2>生图接口 <small>文生图和改图分别按权重轮询，权重相同时按列表顺序轮换。支持标准 OpenAI /images 与 CLIProxyAPI /chat/completions。</small></h2>
    <div class="stats">
      <div class="stat"><span>总调用数</span><b>${summary.total}</b></div>
      <div class="stat"><span>成功数</span><b class="num-ok">${summary.ok}${rate === null ? '' : `<small>${rate}%</small>`}</b></div>
      <div class="stat"><span>失败数</span><b class="${summary.failed ? 'num-bad' : ''}">${summary.failed}</b></div>
      <div class="stat"><span>平均耗时</span><b>${formatSec(summary.avgMs)}</b></div>
    </div>
    <div class="toolbar">
      <button class="btn primary" id="addProv">添加接口</button>
      <button class="btn" id="testAllProv" ${items.length ? '' : 'disabled'}>全部测活</button>
      <input class="input" id="provSearch" value="${esc(listQuery)}" placeholder="按接口名 / 地址 / 模型查找…" aria-label="查找生图接口">
      <div class="range-tabs" role="group" aria-label="统计时间范围">
        ${RANGE_OPTIONS.map(([val, label]) => `<button type="button" class="btn sm ${statsRange === val ? 'on' : ''}" data-range="${val}">${label}</button>`).join('')}
      </div>
      <span class="muted" id="provCount"></span>
    </div>
    <div class="prov" id="provList"></div>`;

  const listEl = $('#provList');
  const searchEl = $('#provSearch');
  const countEl = $('#provCount');

  function renderList() {
    const q = searchEl.value.trim();
    listQuery = searchEl.value;
    const filtered = q
      ? items.filter((p) => matchesKeywords(`${p.name} ${p.baseUrl} ${p.models} ${PROTOCOL_LABEL[p.protocol] || p.protocol}`, q))
      : items;
    countEl.textContent = items.length
      ? (q ? `匹配 ${filtered.length} / ${items.length} 个接口` : `共 ${items.length} 个接口`)
      : '';
    if (!items.length) {
      listEl.innerHTML = '<div class="empty"><b>还没有接口</b>添加一个 OpenAI 兼容或 CLIProxyAPI 生图接口，或用 scripts/import-env.js 从 article 配置导入。</div>';
      return;
    }
    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty"><b>没有匹配的接口或模型</b>换个关键词试试，或清空搜索框查看全部 ${items.length} 个接口。</div>`;
      return;
    }
    const sortingDisabled = Boolean(q);
    listEl.innerHTML = filtered.map((p, i) => {
      const coolingDetails = p.coolingDetails || [];
      const modelStats = p.modelStats || [];
      const st = p.stats || { total: 0, ok: 0, failed: 0, avgMs: null };
      return `
      <div class="prov-row" data-id="${p.id}">
        <div class="order">
          <button data-up="${i}" ${sortingDisabled || i === 0 ? 'disabled' : ''} aria-label="上移" title="${sortingDisabled ? '清空搜索后可调整排序' : '上移'}">▲</button>
          <button data-down="${i}" ${sortingDisabled || i === filtered.length - 1 ? 'disabled' : ''} aria-label="下移" title="${sortingDisabled ? '清空搜索后可调整排序' : '下移'}">▼</button>
        </div>
        <div class="prov-info">
          <div class="nm">${esc(p.name)} ${p.enabled ? '<span class="pill ok">启用</span>' : '<span class="pill">停用</span>'}
            <span class="pill">${esc(PROTOCOL_LABEL[p.protocol] || p.protocol)}</span>
            <span class="pill">权重 ${p.weight}</span>
            ${p.supportsEdit ? '<span class="pill">可改图</span>' : ''}
            ${coolingDetails.map((c) => `<span class="pill ${c.level === 'fatal' ? 'bad' : 'warn'}" title="${esc(c.reason || c.label)}">冷却：${esc(c.model)} · ${esc(c.label)}（剩 ${formatRemain(c.remainingSec)}）</span>`).join('')}
          </div>
          <div class="sub">${esc(p.baseUrl)} · 密钥 ${esc(p.apiKey)}</div>
          <div class="sub">模型：${esc(p.models.split(',').join('、'))}</div>
          <div class="sub prov-stats">
            <span>总调用 <b>${st.total}</b></span>
            <span>成功 <b class="num-ok">${st.ok}</b></span>
            <span>失败 <b class="${st.failed ? 'num-bad' : ''}">${st.failed}</b></span>
            ${st.total ? `<span>成功率 <b>${Math.round((st.ok / st.total) * 100)}%</b></span>` : ''}
            ${st.avgMs ? `<span>平均耗时 <b>${formatSec(st.avgMs)}</b></span>` : ''}
          </div>
          ${modelStats.length ? `<details class="prov-models-detail">
            <summary>按模型细分统计（${modelStats.length}）</summary>
            <div class="table-wrap"><table class="tbl compact">
              <thead><tr><th>模型</th><th class="num">总数</th><th class="num">成功</th><th class="num">失败</th><th class="num">成功率</th><th class="num">均耗时</th><th>最近调用</th></tr></thead>
              <tbody>${modelStats.map((m) => `<tr>
                <td><code>${esc(m.model)}</code></td>
                <td class="num">${m.total}</td>
                <td class="num num-ok">${m.ok}</td>
                <td class="num ${m.failed ? 'num-bad' : ''}">${m.failed}</td>
                <td class="num"><span class="pill ${m.ok / m.total >= 0.8 ? 'ok' : m.ok / m.total >= 0.4 ? 'warn' : 'bad'}">${Math.round((m.ok / m.total) * 100)}%</span></td>
                <td class="num">${formatSec(m.avgMs)}</td>
                <td>${renderRecentAttempts(m.recentAttempts)}</td>
              </tr>`).join('')}</tbody>
            </table></div>
          </details>` : ''}
          <div class="test-out" id="test-${p.id}"></div>
        </div>
        <div class="toolbar">
          ${coolingDetails.length ? `<button class="btn sm" data-reset-cool="${p.id}">解除冷却</button>` : ''}
          <button class="btn sm" data-models="${p.id}">查找模型</button>
          <button class="btn sm" data-test="${p.id}">测试连接</button>
          <button class="btn sm" data-test-gen="${p.id}">测试生图</button>
          <button class="btn sm" data-edit="${p.id}">编辑</button>
          <button class="btn sm" data-toggle="${p.id}">${p.enabled ? '停用' : '启用'}</button>
          <button class="btn sm danger" data-del="${p.id}">删除</button>
        </div>
      </div>`;
    }).join('');
  }

  renderList();
  searchEl.addEventListener('input', renderList);
  $('#addProv').onclick = () => providerForm(providers);
  $('#testAllProv').onclick = () => testAllProviders(items).catch(toastError);
  view.onclick = (event) => handleProviderAction(event, items).catch(toastError);
}

async function testAllProviders(items) {
  const btn = $('#testAllProv');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '测活中…';
  for (const p of items) {
    const out = $(`#test-${p.id}`);
    if (out) out.innerHTML = '<span class="muted">测试连接中…</span>';
  }
  try {
    const { items: results } = await api('/api/admin/providers/test-all', { method: 'POST', body: {} });
    let okCount = 0;
    let failCount = 0;
    for (const r of results) {
      if (r.ok) okCount += 1;
      else failCount += 1;
      const out = $(`#test-${r.id}`);
      if (out) out.innerHTML = formatTestResult(r);
    }
    toast(`全部测活完成：${okCount} 个正常，${failCount} 个异常`, failCount ? 'err' : 'ok');
  } finally {
    btn.disabled = false;
    btn.textContent = '全部测活';
  }
}

async function handleProviderAction(event, items) {
  const button = event.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if (d.range) {
    if (d.range !== statsRange) {
      statsRange = d.range;
      await providers();
    }
    return;
  }
  if (d.resetCool) {
    await api(`/api/admin/providers/${d.resetCool}/reset-cooldown`, { method: 'POST' });
    toast('已解除冷却', 'ok');
    return providers();
  }
  if (d.models) return modelLookupDialog(items.find((p) => p.id === Number(d.models)), providers);
  if (d.test) return testProvider(d.test);
  if (d.testGen) return testGenerateDialog(items.find((p) => p.id === Number(d.testGen)));
  if (d.edit) return providerForm(providers, items.find((p) => p.id === Number(d.edit)));
  if (d.toggle) {
    const p = items.find((item) => item.id === Number(d.toggle));
    await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body: { enabled: !p.enabled } });
  } else if (d.del) {
    if (!(await confirmDialog({ title: '删除这个接口？', ok: '删除', danger: true }))) return;
    await api(`/api/admin/providers/${d.del}`, { method: 'DELETE' });
  } else if (d.up !== undefined || d.down !== undefined) {
    const ids = items.map((p) => p.id);
    const i = Number(d.up ?? d.down);
    const j = d.up !== undefined ? i - 1 : i + 1;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await api('/api/admin/providers/order', { method: 'PUT', body: { ids } });
  } else return;
  await providers();
}

async function testProvider(id) {
  const out = $(`#test-${id}`);
  out.innerHTML = '<span class="muted">测试连接中…</span>';
  const r = await api(`/api/admin/providers/${id}/test`, { method: 'POST' });
  out.innerHTML = formatTestResult(r);
}

function testGenerateDialog(p) {
  if (!p) return;
  const models = p.models.split(',').map((s) => s.trim()).filter(Boolean);
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(560px,94vw)">
    <h3>测试生图 · ${esc(p.name)}</h3>
    <div class="form-grid">
      <label class="field"><span>模型</span><select class="input" name="model">${models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}</select></label>
      <label class="field"><span>尺寸（size）</span><select class="input" name="size">${TEST_SIZES.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label>
    </div>
    <label class="field"><span>测试提示词</span><textarea class="textarea" name="prompt" rows="3" maxlength="1000">${esc(DEFAULT_TEST_PROMPT)}</textarea></label>
    <div class="hint">会真实调用一次接口出图（不会写入作品库，结果会记入「调用记录」）。当前协议：<b>${esc(PROTOCOL_LABEL[p.protocol] || p.protocol)}</b></div>
    <div id="tgOut"></div>
    <div class="acts"><button class="btn ghost" value="close" formnovalidate>关闭</button><button class="btn primary" id="tgRun" value="run">开始生图</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  const out = $('#tgOut', d);
  const runBtn = $('#tgRun', d);
  let timer = null;
  let tested = false;

  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'run') return;
    e.preventDefault();
    const f = new FormData(form);
    const started = Date.now();
    runBtn.disabled = true;
    const tick = () => {
      runBtn.textContent = `生图中 ${((Date.now() - started) / 1000).toFixed(1)}s…`;
    };
    tick();
    timer = setInterval(tick, 200);
    out.innerHTML = '<div class="test-gen-result"><span class="muted">正在请求上游接口出图，请稍候…</span></div>';
    try {
      const r = await api(`/api/admin/providers/${p.id}/test-generate`, {
        method: 'POST',
        body: { model: f.get('model'), size: f.get('size'), prompt: f.get('prompt') }
      });
      tested = true;
      const rowOut = $(`#test-${p.id}`);
      if (r.ok) {
        const protoText = PROTOCOL_LABEL[r.protocol] || r.protocol;
        out.innerHTML = `<div class="test-gen-result">
          <div><span class="pill ok">生图成功 ${(r.ms / 1000).toFixed(1)}s</span> <span class="pill">${esc(protoText)}</span> <span class="muted">${esc(r.model)} · ${r.width}×${r.height} ${esc(r.format)} · ${formatBytes(r.bytes)}</span></div>
          <img class="test-gen-preview" src="${esc(r.preview)}" alt="测试生图结果">
        </div>`;
        if (rowOut) rowOut.innerHTML = `<span class="pill ok">生图成功 ${(r.ms / 1000).toFixed(1)}s</span> <span class="pill">${esc(protoText)}</span> <span class="muted">${esc(r.model)} · ${r.width}×${r.height}</span>`;
      } else {
        out.innerHTML = `<div class="test-gen-result">
          <div><span class="pill bad">生图失败 ${(r.ms / 1000).toFixed(1)}s</span> <span class="muted">${esc(r.model)}</span></div>
          <pre class="err-pre">${esc(r.error)}</pre>
        </div>`;
        if (rowOut) rowOut.innerHTML = `<span class="pill bad">生图失败 ${(r.ms / 1000).toFixed(1)}s</span> <span class="muted">${esc(r.error)}</span>`;
      }
    } catch (err) {
      out.innerHTML = `<div class="test-gen-result"><span class="pill bad">请求异常</span><pre class="err-pre">${esc(err.message)}</pre></div>`;
    } finally {
      clearInterval(timer);
      runBtn.disabled = false;
      runBtn.textContent = '开始生图';
    }
  });
  d.addEventListener('close', () => {
    clearInterval(timer);
    d.remove();
    if (tested) providers().catch(toastError);
  });
  d.showModal();
}
