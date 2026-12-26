import { $, api, copyText, esc, toast, toastError } from './ui.js';

const MAX_VISIBLE_MODELS = 120;
const parseModelList = (raw) => [...new Set(String(raw || '').split(',').map((s) => s.trim()).filter(Boolean))];

export function matchesKeywords(text, query) {
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const hay = String(text || '').toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/** 可复用的上游模型查找与勾选面板（用于添加/编辑弹窗和独立查找弹窗） */
export function createModelPicker({ container, modelsInput, getLookupPayload }) {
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

export function modelLookupDialog(p, refresh) {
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
      await refresh();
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
