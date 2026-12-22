import { $, api, confirmDialog, copyText, esc, toast, toastError } from './ui.js';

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
const MAX_VISIBLE_MODELS = 120;

const formatBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const formatSec = (ms) => (ms ? `${(ms / 1000).toFixed(1)}s` : '—');
const formatRemain = (sec) => (sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60 ? `${sec % 60}秒` : ''}` : `${sec}秒`);
const parseModelList = (raw) => [...new Set(String(raw || '').split(',').map((s) => s.trim()).filter(Boolean))];

function matchesKeywords(text, query) {
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const hay = String(text || '').toLowerCase();
  return tokens.every((t) => hay.includes(t));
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
    <h2>生图接口 <small>文生图和改图分别按列表逐张轮换。支持标准 OpenAI /images 与 CLIProxyAPI /chat/completions。</small></h2>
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
              <thead><tr><th>模型</th><th class="num">总数</th><th class="num">成功</th><th class="num">失败</th><th class="num">成功率</th><th class="num">均耗时</th><th>最近报错</th></tr></thead>
              <tbody>${modelStats.map((m) => `<tr>
                <td><code>${esc(m.model)}</code></td>
                <td class="num">${m.total}</td>
                <td class="num num-ok">${m.ok}</td>
                <td class="num ${m.failed ? 'num-bad' : ''}">${m.failed}</td>
                <td class="num"><span class="pill ${m.ok / m.total >= 0.8 ? 'ok' : m.ok / m.total >= 0.4 ? 'warn' : 'bad'}">${Math.round((m.ok / m.total) * 100)}%</span></td>
                <td class="num">${formatSec(m.avgMs)}</td>
                <td class="err-cell">${esc(m.lastError || '—')}</td>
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
  $('#addProv').onclick = () => providerForm();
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
  if (d.models) return modelLookupDialog(items.find((p) => p.id === Number(d.models)));
  if (d.test) return testProvider(d.test);
  if (d.testGen) return testGenerateDialog(items.find((p) => p.id === Number(d.testGen)));
  if (d.edit) return providerForm(items.find((p) => p.id === Number(d.edit)));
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

/** 可复用的上游模型查找与勾选面板（用于添加/编辑弹窗和独立查找弹窗） */
function createModelPicker({ container, modelsInput, getLookupPayload }) {
  const state = {
    loading: false,
    loaded: false,
    ms: 0,
    detected: null,
    error: '',
    allModels: [],
    imageSet: new Set(),
    tab: 'image',
    query: '',
    showAll: false
  };

  function selectedList() {
    return parseModelList(modelsInput.value);
  }

  function toggleModel(id) {
    const cur = selectedList();
    const idx = cur.indexOf(id);
    if (idx >= 0) cur.splice(idx, 1);
    else cur.push(id);
    modelsInput.value = cur.join(',');
    modelsInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function renderResults() {
    const body = $('[data-mp-body]', container);
    if (!body) return;
    const selected = selectedList();
    const selectedSet = new Set(selected);
    const imageList = state.allModels.filter((m) => state.imageSet.has(m));
    const source = state.tab === 'image'
      ? imageList
      : state.tab === 'selected'
        ? selected
        : state.allModels;
    const matched = source.filter((m) => matchesKeywords(m, state.query));
    const otherAllMatches = state.tab === 'image' && state.query.trim()
      ? state.allModels.filter((m) => matchesKeywords(m, state.query)).length
      : 0;
    const limit = state.showAll ? matched.length : MAX_VISIBLE_MODELS;
    const visible = matched.slice(0, limit);

    body.innerHTML = `
      <div class="mp-tabs">
        <button type="button" class="btn sm ${state.tab === 'image' ? 'on' : ''}" data-mp-tab="image">疑似生图 (${imageList.length})</button>
        <button type="button" class="btn sm ${state.tab === 'all' ? 'on' : ''}" data-mp-tab="all">全部 (${state.allModels.length})</button>
        <button type="button" class="btn sm ${state.tab === 'selected' ? 'on' : ''}" data-mp-tab="selected">已选 (${selected.length})</button>
      </div>
      <div class="mp-list">
        ${visible.length
          ? visible.map((m) => {
            const on = selectedSet.has(m);
            const isImg = state.imageSet.has(m);
            return `<button type="button" class="mp-item ${on ? 'on' : ''}" data-mp-model="${esc(m)}" title="点击${on ? '取消选择' : '加入模型列表'}">
              <span class="mp-check">${on ? '✓' : '+'}</span>
              <span class="mp-id">${esc(m)}</span>
              ${state.tab !== 'image' && isImg ? '<span class="pill">生图</span>' : ''}
            </button>`;
          }).join('')
          : `<div class="mp-empty muted">${
            otherAllMatches > 0
              ? `「疑似生图」里没找到，但「全部」中有 ${otherAllMatches} 个匹配 <button type="button" class="btn sm" data-mp-tab="all">切到全部查看</button>`
              : (state.allModels.length ? '没有匹配的模型，换个关键词试试' : '上游 /models 返回了空列表')
          }</div>`}
      </div>
      ${matched.length > visible.length
        ? `<div class="mp-more"><span class="muted">已显示前 ${visible.length} / ${matched.length} 个，建议输入关键词筛选</span><button type="button" class="btn sm ghost" data-mp-more>显示全部</button></div>`
        : ''}`;
  }

  function render() {
    if (!state.loading && !state.loaded && !state.error) {
      container.innerHTML = '';
      container.hidden = true;
      return;
    }
    container.hidden = false;
    if (state.loading) {
      container.innerHTML = '<div class="model-picker"><div class="muted">正在从上游 /models 获取模型列表…</div></div>';
      return;
    }
    if (state.error) {
      container.innerHTML = `<div class="model-picker">
        <div class="mp-head"><span class="pill bad">获取失败</span><span class="muted">${esc(state.error)}</span></div>
      </div>`;
      return;
    }

    const imageCount = state.allModels.filter((m) => state.imageSet.has(m)).length;
    container.innerHTML = `<div class="model-picker">
      <div class="mp-head">
        <span class="pill ok">连通 ${state.ms}ms</span>
        ${state.detected ? `<span class="pill warn">检测到 ${esc(state.detected)}</span>` : ''}
        <span class="muted">共 ${state.allModels.length} 个模型，疑似生图 ${imageCount} 个</span>
      </div>
      <div class="mp-bar">
        <input class="input" type="search" data-mp-search value="${esc(state.query)}" placeholder="搜索模型 ID（空格支持多关键词，如 gemini flash）">
      </div>
      <div class="mp-body" data-mp-body></div>
    </div>`;

    const search = $('[data-mp-search]', container);
    if (search) {
      search.addEventListener('input', () => {
        state.query = search.value;
        state.showAll = false;
        renderResults();
      });
    }
    renderResults();
  }

  container.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-mp-tab]');
    if (tabBtn) {
      state.tab = tabBtn.dataset.mpTab;
      state.showAll = false;
      renderResults();
      return;
    }
    const moreBtn = e.target.closest('[data-mp-more]');
    if (moreBtn) {
      state.showAll = true;
      renderResults();
      return;
    }
    const itemBtn = e.target.closest('[data-mp-model]');
    if (itemBtn) {
      toggleModel(itemBtn.dataset.mpModel);
    }
  });

  modelsInput.addEventListener('input', () => {
    if (state.loaded) renderResults();
  });

  async function fetchModels() {
    if (state.loading) return;
    const payload = getLookupPayload();
    if (!payload.baseUrl && !payload.id) return toast('请先填写接口地址', 'err');
    if (!payload.apiKey && !payload.id) return toast('请先填写密钥', 'err');
    state.loading = true;
    state.error = '';
    render();
    try {
      const r = await api('/api/admin/providers/models', { method: 'POST', body: payload });
      state.loading = false;
      if (!r.ok) {
        state.loaded = false;
        state.error = r.error || '获取模型失败';
        render();
        return;
      }
      state.loaded = true;
      state.ms = r.ms;
      state.detected = r.detected;
      state.allModels = r.models || [];
      state.imageSet = new Set(r.imageModels || []);
      state.tab = state.imageSet.size > 0 ? 'image' : 'all';
      state.showAll = false;
      render();
      $('[data-mp-search]', container)?.focus();
    } catch (err) {
      state.loading = false;
      state.loaded = false;
      state.error = err.message || String(err);
      render();
    }
  }

  return { fetchModels, render };
}

function modelLookupDialog(p) {
  if (!p) return;
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(680px,95vw)">
    <div class="panel-head" style="margin:0">
      <h3>查找模型 · ${esc(p.name)}</h3>
      <button type="button" class="btn sm ghost" id="mlReload">重新拉取</button>
    </div>
    <div class="sub" style="font-size:12px;color:var(--faint);word-break:break-all">${esc(p.baseUrl)}</div>
    <div id="mlPicker"></div>
    <label class="field">
      <span class="field-row"><span>已选模型（逗号分隔，点击上方列表勾选或手动编辑）</span><button type="button" class="btn sm ghost" id="mlCopy">复制</button></span>
      <input class="input" name="models" value="${esc(p.models)}" placeholder="gemini-3-pro-image-preview,gpt-image-1" required>
    </label>
    <div class="acts">
      <button class="btn ghost" value="close" formnovalidate>关闭</button>
      <button class="btn primary" id="mlSave" value="save">保存模型</button>
    </div>
  </form>`;
  document.body.append(d);

  const form = $('form', d);
  const modelsInput = $('input[name="models"]', d);
  const saveBtn = $('#mlSave', d);
  const picker = createModelPicker({
    container: $('#mlPicker', d),
    modelsInput,
    getLookupPayload: () => ({ id: p.id })
  });

  $('#mlReload', d).onclick = () => picker.fetchModels();
  $('#mlCopy', d).onclick = () => copyText(modelsInput.value.trim());

  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'save') return;
    e.preventDefault();
    const models = parseModelList(modelsInput.value).join(',');
    if (!models) return toast('至少选择一个模型', 'err');
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    try {
      await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body: { models } });
      d.close();
      toast('模型已保存', 'ok');
      await providers();
    } catch (err) {
      toastError(err);
      saveBtn.disabled = false;
      saveBtn.textContent = '保存模型';
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
  picker.fetchModels();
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

function providerForm(p) {
  const proto = p?.protocol || 'auto';
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(620px,95vw)">
    <h3>${p ? '编辑接口' : '添加接口'}</h3>
    <label class="field"><span>名称</span><input class="input" name="name" value="${esc(p?.name || '')}" required maxlength="40"></label>
    <label class="field"><span>接口地址（一般以 /v1 结尾）</span><input class="input" name="baseUrl" value="${esc(p?.baseUrl || '')}" placeholder="https://example.com/v1" required></label>
    <label class="field"><span>密钥${p ? `（当前 ${esc(p.apiKey)}，留空不改）` : ''}</span><input class="input" name="apiKey" type="password" autocomplete="off" ${p ? '' : 'required'}></label>
    <div class="field">
      <span class="field-row">
        <span>模型（多个用逗号分隔，轮流作为首选）</span>
        <button type="button" class="btn sm" id="fetchModelsBtn">查找上游模型</button>
      </span>
      <input class="input" name="models" value="${esc(p?.models || '')}" placeholder="gemini-3-pro-image-preview,gpt-image-1" required>
      <div id="formModelPicker" hidden></div>
    </div>
    <label class="field"><span>接口协议</span>
      <select class="input" name="protocol">
        <option value="auto" ${proto === 'auto' ? 'selected' : ''}>自动适配（推荐：按模型自动选 /images 或 /chat/completions）</option>
        <option value="chat" ${proto === 'chat' ? 'selected' : ''}>Chat 生图（仅 /chat/completions，适合 Gemini 类生图模型）</option>
        <option value="images" ${proto === 'images' ? 'selected' : ''}>标准 OpenAI（仅 /images/generations 与 /images/edits）</option>
      </select>
    </label>
    <label class="switch"><span>支持改图（带参考图生图）</span><input type="checkbox" name="supportsEdit" ${p?.supportsEdit !== false ? 'checked' : ''}></label>
    <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" id="provSave" value="yes">保存</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  const saveBtn = $('#provSave', d);
  const modelsInput = $('input[name="models"]', d);
  const picker = createModelPicker({
    container: $('#formModelPicker', d),
    modelsInput,
    getLookupPayload: () => ({
      id: p?.id,
      baseUrl: $('input[name="baseUrl"]', d).value.trim(),
      apiKey: $('input[name="apiKey"]', d).value.trim()
    })
  });
  $('#fetchModelsBtn', d).onclick = () => picker.fetchModels();

  let saving = false;
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'yes') return;
    e.preventDefault();
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    const f = new FormData(form);
    const body = {
      name: f.get('name'), baseUrl: f.get('baseUrl'), models: f.get('models'),
      protocol: f.get('protocol'), supportsEdit: f.get('supportsEdit') === 'on'
    };
    if (f.get('apiKey')) body.apiKey = f.get('apiKey');
    try {
      if (p) await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body });
      else await api('/api/admin/providers', { method: 'POST', body });
      d.close();
      toast('已保存', 'ok');
      await providers();
    } catch (err) {
      toastError(err);
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
}
