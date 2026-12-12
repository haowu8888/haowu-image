// 创作台：左边写提示词、选参数，右边是自己的作品流（按批次分组），出图前轮询状态
import { $, $$, api, esc, icons, login, ratioIcon, renderTopbar, setBalance, swatchFor, timeAgo, toast, toastError } from './ui.js';
import { openLightbox } from './lightbox.js';

const DRAFT_KEY = 'xy-draft';
const POLL_MS = 2500;
const MAX_REFS = 4;

const state = {
  me: null,
  refs: [],          // { id, thumb, loading }
  styleId: 'none',
  ratio: '3:4',
  count: 1,
  remixOf: null,
  items: [],         // 我的作品，新的在前
  next: null,
  undoPrompt: null
};
const pending = new Map(); // id → { queuePos }
let pollTimer = null;

const promptEl = $('#prompt');

init().catch(toastError);

async function init() {
  state.me = await api('/api/me');
  renderTopbar(state.me, 'studio');
  loadDraft();
  renderComposer();
  bindComposer();
  const remix = new URLSearchParams(location.search).get('remix');
  if (remix) await applyRemix(remix);
  if (state.me.user) await loadMine();
  else await renderGuest();
}

// ---------- 草稿（只是本机便利，读写失败不影响使用） ----------
function loadDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
    if (d.prompt) promptEl.value = d.prompt;
    if (d.styleId && state.me.styles.some((s) => s.id === d.styleId)) state.styleId = d.styleId;
    if (d.ratio && state.me.ratios.includes(d.ratio)) state.ratio = d.ratio;
    if (d.count) state.count = Math.min(d.count, state.me.limits.maxBatch);
    $('#noText').checked = Boolean(d.noText);
    $('#isPublic').checked = Boolean(d.isPublic);
  } catch { /* 无痕模式等 */ }
  if (!state.me.styles.some((s) => s.id === state.styleId)) state.styleId = state.me.styles[0]?.id ?? null;
  if (!state.me.ratios.includes(state.ratio)) state.ratio = state.me.ratios[0];
}
function saveDraft() {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      prompt: promptEl.value, styleId: state.styleId, ratio: state.ratio, count: state.count,
      noText: $('#noText').checked, isPublic: $('#isPublic').checked
    }));
  } catch { /* 忽略 */ }
}

// ---------- 面板 ----------
function renderComposer() {
  const { me } = state;
  $('#styles').innerHTML = me.styles.map((s) => `
    <button class="style-card ${s.id === state.styleId ? 'on' : ''}" data-style="${esc(s.id)}" title="${esc(s.description)}" type="button" aria-pressed="${s.id === state.styleId}">
      ${s.cover ? `<img src="${esc(s.cover)}" alt="" loading="lazy">` : `<i class="sw" style="background:${swatchFor(s.id)}"></i>`}
      <span>${esc(s.name)}</span>
    </button>`).join('');
  $('#styleDesc').textContent = me.styles.find((s) => s.id === state.styleId)?.description || '';
  $('#ratios').innerHTML = me.ratios.map((r) => `<button type="button" data-ratio="${esc(r)}" class="${r === state.ratio ? 'on' : ''}">${ratioIcon(r, 14)}${esc(r)}</button>`).join('');
  $('#counts').innerHTML = Array.from({ length: me.limits.maxBatch }, (_, i) => i + 1)
    .map((n) => `<button type="button" data-count="${n}" class="${n === state.count ? 'on' : ''}">${n} 张</button>`).join('');
  renderRefs();
  const enh = $('#enhance');
  enh.hidden = !me.enhance;
  enh.innerHTML = `${icons.wand}AI 优化${me.pricing.enhance ? ` · ${me.pricing.enhance} 积分` : ''}`;
  updateCost();
}

function renderRefs() {
  $('#refs').innerHTML = state.refs.map((r, i) => `
    <div class="ref ${r.loading ? 'loading' : ''}">${r.thumb ? `<img src="${esc(r.thumb)}" alt="参考图 ${i + 1}">` : ''}
      ${r.loading ? '' : `<button class="x" data-unref="${i}" type="button" aria-label="移除参考图">${icons.x}</button>`}</div>`).join('')
    + (state.refs.length < MAX_REFS ? `<button class="ref-add" id="refAdd" type="button" aria-label="添加参考图">${icons.plus}</button>` : '');
  const add = $('#refAdd');
  if (add) {
    add.onclick = () => (state.me.user ? $('#file').click() : login(state.me));
    add.ondragover = (e) => { e.preventDefault(); add.classList.add('drag'); };
    add.ondragleave = () => add.classList.remove('drag');
    add.ondrop = (e) => {
      e.preventDefault();
      add.classList.remove('drag');
      uploadFiles([...e.dataTransfer.files]);
    };
  }
  $('#modeHint').textContent = state.refs.length ? '参考图改图' : '文字生图';
  updateCost();
}

function updateCost() {
  const { me } = state;
  const unit = state.refs.length ? me.pricing.edit : me.pricing.text;
  const total = unit * state.count;
  const busy = state.refs.some((r) => r.loading);
  const go = $('#go');
  go.disabled = busy;
  go.innerHTML = `${icons.sparkle}<span>${busy ? '参考图上传中…' : '显影'}</span><span class="cost">· ${total} 积分</span>`;
  $('#costNote').textContent = me.user ? `每张 ${unit} 积分，失败自动退回` : '登录后即可生成';
  const buy = $('#buy');
  buy.hidden = !(me.user && me.pass);
  if (me.pass) buy.href = me.pass.shopUrl;
  $('#count').textContent = `${promptEl.value.length} / 4000`;
}

function bindComposer() {
  promptEl.addEventListener('input', () => {
    updateCost();
    saveDraft();
  });
  promptEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) generate();
  });
  $('#clearPrompt').onclick = () => {
    promptEl.value = '';
    state.remixOf = null;
    updateCost();
    saveDraft();
    promptEl.focus();
  };
  $('#styles').onclick = (e) => {
    const b = e.target.closest('[data-style]');
    if (!b) return;
    state.styleId = b.dataset.style;
    renderComposer();
    saveDraft();
  };
  $('#ratios').onclick = (e) => {
    const b = e.target.closest('[data-ratio]');
    if (!b) return;
    state.ratio = b.dataset.ratio;
    renderComposer();
    saveDraft();
  };
  $('#counts').onclick = (e) => {
    const b = e.target.closest('[data-count]');
    if (!b) return;
    state.count = Number(b.dataset.count);
    renderComposer();
    saveDraft();
  };
  $('#refs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unref]');
    if (!b) return;
    state.refs.splice(Number(b.dataset.unref), 1);
    renderRefs();
  });
  $('#file').onchange = (e) => {
    uploadFiles([...e.target.files]);
    e.target.value = '';
  };
  // 在面板里粘贴图片 = 加参考图
  $('.composer').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    if (!state.me.user) return login(state.me);
    uploadFiles(files);
  });
  $('#noText').onchange = saveDraft;
  $('#isPublic').onchange = saveDraft;
  $('#enhance').onclick = enhance;
  $('#go').onclick = generate;
}

async function uploadFiles(files) {
  const room = MAX_REFS - state.refs.length;
  if (files.length > room) toast(`参考图最多 ${MAX_REFS} 张，多的没加`, 'err');
  for (const file of files.slice(0, room)) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      toast(`${file.name} 不是 PNG/JPG/WebP`, 'err');
      continue;
    }
    if (file.size > 12 * 1024 * 1024) {
      toast(`${file.name} 超过 12MB`, 'err');
      continue;
    }
    const slot = { loading: true, thumb: URL.createObjectURL(file) };
    state.refs.push(slot);
    renderRefs();
    try {
      const up = await api('/api/uploads', { method: 'POST', raw: file, headers: { 'Content-Type': file.type } });
      URL.revokeObjectURL(slot.thumb);
      Object.assign(slot, { id: up.id, thumb: up.thumb, loading: false });
    } catch (err) {
      state.refs.splice(state.refs.indexOf(slot), 1);
      toastError(err);
    }
    renderRefs();
  }
}

async function useAsRef(generationId) {
  if (state.refs.length >= MAX_REFS) return toast(`参考图最多 ${MAX_REFS} 张`, 'err');
  const slot = { loading: true, thumb: `/img/${generationId}/t` };
  state.refs.push(slot);
  renderRefs();
  try {
    const up = await api(`/api/uploads/from/${generationId}`, { method: 'POST' });
    Object.assign(slot, { id: up.id, thumb: up.thumb, loading: false });
    toast('已加为参考图，写下要怎么改', 'ok');
    promptEl.focus();
  } catch (err) {
    state.refs.splice(state.refs.indexOf(slot), 1);
    toastError(err);
  }
  renderRefs();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function enhance() {
  if (!state.me.user) return login(state.me);
  const text = promptEl.value.trim();
  if (!text) return toast('先写一句你想要的画面', 'err');
  const btn = $('#enhance');
  btn.disabled = true;
  btn.innerHTML = `${icons.wand}优化中…`;
  try {
    const r = await api('/api/prompt/enhance', { method: 'POST', body: { prompt: text, styleId: state.styleId } });
    state.undoPrompt = text;
    promptEl.value = r.prompt;
    setBalance(r.balance);
    saveDraft();
    showUndo();
  } catch (err) {
    toastError(err);
  } finally {
    btn.disabled = false;
    renderComposer();
  }
}

function showUndo() {
  $('#undoEnhance')?.remove();
  const b = document.createElement('button');
  b.className = 'chip-btn';
  b.id = 'undoEnhance';
  b.type = 'button';
  b.textContent = '撤销优化';
  b.onclick = () => {
    promptEl.value = state.undoPrompt;
    b.remove();
    updateCost();
    saveDraft();
  };
  $('#clearPrompt').after(b);
  setTimeout(() => b.remove(), 20_000);
}

async function generate() {
  const { me } = state;
  if (!me.user) return login(me);
  const prompt = promptEl.value.trim();
  if (!prompt) {
    promptEl.focus();
    return toast('先写点画面描述', 'err');
  }
  const go = $('#go');
  go.disabled = true;
  try {
    const r = await api('/api/generations', {
      method: 'POST',
      body: {
        prompt, styleId: state.styleId, ratio: state.ratio, count: state.count,
        refIds: state.refs.filter((x) => x.id).map((x) => x.id),
        noText: $('#noText').checked, isPublic: $('#isPublic').checked, remixOf: state.remixOf
      }
    });
    state.remixOf = null;
    setBalance(r.balance);
    state.items.unshift(...r.items);
    for (const it of r.items) pending.set(it.id, { queuePos: 0 });
    renderFeed();
    poll();
    $('#feed').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    if (err.code === 'INSUFFICIENT_POINTS' && me.pass) {
      toast(`${err.message}，可以去通行证购买`, 'err');
      setBalance(err.data.balance);
    } else toastError(err);
  } finally {
    updateCost();
  }
}

async function applyRemix(id) {
  try {
    const g = await api(`/api/gallery/${encodeURIComponent(id)}`);
    promptEl.value = g.prompt;
    if (state.me.styles.some((s) => s.id === g.styleId)) state.styleId = g.styleId;
    if (state.me.ratios.includes(g.ratio)) state.ratio = g.ratio;
    state.remixOf = g.id;
    renderComposer();
    toast('已填好同款参数，可以改改再生成', 'ok');
  } catch (err) {
    toastError(err);
  }
  history.replaceState(null, '', '/');
}

function reuse(item) {
  promptEl.value = item.prompt;
  if (state.me.styles.some((s) => s.id === item.styleId)) state.styleId = item.styleId;
  if (state.me.ratios.includes(item.ratio)) state.ratio = item.ratio;
  $('#noText').checked = Boolean(item.noText);
  state.refs = (item.refIds || []).map((id) => ({ id, thumb: `/upload/${id}`, loading: false }));
  renderComposer();
  saveDraft();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('参数已填回左侧', 'ok');
}

// ---------- 作品流 ----------
async function loadMine(more = false) {
  const r = await api(`/api/generations?limit=40${more && state.next ? `&cursor=${state.next}` : ''}`);
  state.items = more ? state.items.concat(r.items) : r.items;
  state.next = r.next;
  for (const it of r.items) if (it.status === 'queued' || it.status === 'running') pending.set(it.id, { queuePos: 0 });
  renderFeed();
  if (pending.size) poll();
}

function batches() {
  const list = [];
  const byId = new Map();
  for (const it of state.items) {
    let b = byId.get(it.batchId);
    if (!b) {
      b = { id: it.batchId, items: [] };
      byId.set(it.batchId, b);
      list.push(b);
    }
    b.items.push(it);
  }
  return list;
}

function renderFeed() {
  const feed = $('#feed');
  const total = state.items.filter((i) => i.status === 'done').length;
  if (!state.items.length) {
    feed.innerHTML = `<div class="feed-head"><h1>我的作品</h1></div>
      <div class="empty"><b>暗房还空着</b>在左边写一句画面描述，点「显影」就开始了。<br>不知道写什么？去<a href="/explore" style="color:var(--accent)">广场</a>找灵感，点「做同款」。</div>`;
    return;
  }
  feed.innerHTML = `<div class="feed-head"><h1>我的作品</h1><span>${total} 张${state.next ? '+' : ''}</span></div>`
    + batches().map((b) => batchHtml(b)).join('')
    + (state.next ? '<button class="btn more" id="more">加载更早的</button>' : '');
  $('#more')?.addEventListener('click', () => loadMine(true).catch(toastError));
}

function batchHtml(b) {
  const f = b.items[0];
  return `<article class="batch" data-batch="${esc(b.id)}">
    <div class="batch-head">
      <div style="flex:1;min-width:0">
        <div class="batch-prompt" title="${esc(f.prompt)}">${esc(f.prompt)}</div>
        <div class="batch-meta">
          ${f.mode === 'edit' ? '<span class="tag accent">改图</span>' : ''}
          ${f.styleName && f.styleId !== 'none' ? `<span class="tag">${esc(f.styleName)}</span>` : ''}
          <span class="tag">${ratioIcon(f.ratio, 10)} ${esc(f.ratio)}</span>
          <span>${esc(timeAgo(f.createdAt))}</span>
        </div>
      </div>
      <div class="batch-actions">
        <button class="btn sm ghost" data-reuse="${esc(f.id)}" title="把这组的参数填回左侧">${icons.redo}复用</button>
      </div>
    </div>
    <div class="batch-grid">${b.items.map(tileHtml).join('')}</div>
  </article>`;
}

function tileHtml(it) {
  const ar = it.ratio.replace(':', ' / ');
  if (it.status === 'done') {
    return `<div class="tile" data-id="${esc(it.id)}" style="aspect-ratio:${ar}" tabindex="0" role="button" aria-label="查看大图">
      <img src="${esc(it.thumb)}" alt="${esc(it.prompt.slice(0, 60))}" loading="lazy">
      <div class="tile-badges">${it.isPublic ? `<span class="tag">${icons.globe.replace('<svg', '<svg width="11" height="11"')}公开</span>` : ''}</div>
      <div class="tile-acts">
        <a href="${esc(it.original)}" download title="下载原图" aria-label="下载原图">${icons.download}</a>
        <button data-ref="${esc(it.id)}" title="用它改图" aria-label="用它改图">${icons.image}</button>
      </div>
    </div>`;
  }
  if (it.status === 'failed') {
    return `<div class="tile failed" data-id="${esc(it.id)}" style="aspect-ratio:${ar}">
      <div class="dev"><b>没显影出来</b><span>${esc(it.error || '生成失败')}</span><button class="btn sm" data-dismiss="${esc(it.id)}">${icons.trash}移除</button></div>
    </div>`;
  }
  return `<div class="tile pending" data-id="${esc(it.id)}" style="aspect-ratio:${ar}">
    <div class="dev"><b>显影中</b><small data-timer="${esc(it.id)}">${pendingText(it)}</small></div>
  </div>`;
}

function pendingText(it) {
  const p = pending.get(it.id);
  if (it.status === 'queued') return p?.queuePos > 1 ? `排队第 ${p.queuePos} 位` : '马上开始';
  const s = it.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(it.startedAt)) / 1000)) : 0;
  return `${s} 秒 · 通常 30–60 秒`;
}

$('#feed').addEventListener('click', async (e) => {
  const reuseBtn = e.target.closest('[data-reuse]');
  if (reuseBtn) return reuse(state.items.find((i) => i.id === reuseBtn.dataset.reuse));
  const refBtn = e.target.closest('[data-ref]');
  if (refBtn) {
    e.stopPropagation();
    return useAsRef(refBtn.dataset.ref);
  }
  if (e.target.closest('a[download]')) return;
  const dismiss = e.target.closest('[data-dismiss]');
  if (dismiss) {
    try {
      await api(`/api/generations/${dismiss.dataset.dismiss}`, { method: 'DELETE' });
      removeItem(dismiss.dataset.dismiss);
    } catch (err) {
      toastError(err);
    }
    return;
  }
  const tile = e.target.closest('.tile:not(.pending):not(.failed)');
  if (tile) openItem(tile.dataset.id);
});
$('#feed').addEventListener('keydown', (e) => {
  const tile = e.target.closest('.tile[role=button]');
  if (tile && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    openItem(tile.dataset.id);
  }
});

function openItem(id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  openLightbox(item, {
    mine: true,
    me: state.me,
    onChange: (it) => replaceTile(it),
    onDelete: (gid) => removeItem(gid),
    onUseAsRef: useAsRef,
    onReuse: reuse
  });
}

function removeItem(id) {
  state.items = state.items.filter((i) => i.id !== id);
  pending.delete(id);
  renderFeed();
}

function replaceTile(it) {
  const old = $(`.tile[data-id="${CSS.escape(it.id)}"]`);
  if (!old) return renderFeed();
  old.outerHTML = tileHtml(it);
}

async function poll() {
  clearTimeout(pollTimer);
  if (!pending.size) return;
  try {
    const r = await api('/api/generations/status', { method: 'POST', body: { ids: [...pending.keys()] } });
    for (const g of r.items) {
      const i = state.items.findIndex((x) => x.id === g.id);
      if (i < 0) continue;
      const changed = state.items[i].status !== g.status;
      state.items[i] = { ...state.items[i], ...g };
      if (g.status === 'done' || g.status === 'failed') {
        pending.delete(g.id);
        if (g.status === 'failed') toast(g.error || '有一张没生成出来', 'err');
      } else pending.set(g.id, { queuePos: g.queuePos });
      if (changed) replaceTile(state.items[i]);
    }
    // 服务端已经找不到的（被删了）不再轮询
    const seen = new Set(r.items.map((g) => g.id));
    for (const id of [...pending.keys()]) if (!seen.has(id)) pending.delete(id);
    if (r.balance !== undefined) setBalance(r.balance);
  } catch { /* 网络抖动，下一轮再试 */ }
  if (pending.size) pollTimer = setTimeout(poll, POLL_MS);
}

// 生成中的秒数每秒刷新
setInterval(() => {
  for (const el of $$('[data-timer]')) {
    const it = state.items.find((i) => i.id === el.dataset.timer);
    if (it) el.textContent = pendingText(it);
  }
}, 1000);

// ---------- 未登录 ----------
async function renderGuest() {
  const feed = $('#feed');
  feed.innerHTML = `<div class="hero">
      <h1>写一句话，<br>把它<em>显影</em>成画面。</h1>
      <p>描述你脑海里的场景，选个风格，几十秒后照片就从暗房里浮现出来。也可以上传参考图，让它按你的意思改。</p>
      <div class="row"><button class="btn primary go" id="heroLogin" style="padding:0 26px">${icons.sparkle}登录开始创作</button><a class="btn go" href="/explore" style="padding:0 22px">去广场看看</a></div>
    </div>
    <div class="feed-head"><h1 style="font-size:20px">大家在画什么</h1></div>
    <div class="masonry" id="guestGallery"></div>`;
  $('#heroLogin').onclick = () => login(state.me);
  try {
    let r = await api('/api/gallery?sort=featured');
    if (r.items.length < 6) r = await api('/api/gallery?sort=hot');
    if (r.items.length < 6) r = await api('/api/gallery?sort=new');
    $('#guestGallery').innerHTML = r.items.slice(0, 20).map((g) => `
      <a class="card" href="/explore#${esc(g.id)}"><img src="${esc(g.thumb)}" alt="${esc(g.prompt.slice(0, 60))}" loading="lazy" style="aspect-ratio:${g.ratio.replace(':', ' / ')}">
      <div class="cap"><span class="by">${esc(g.author)}</span></div></a>`).join('') || '<div class="empty"><b>广场还空着</b>来当第一个公开作品的人吧。</div>';
  } catch { /* 广场加载失败不影响首屏 */ }
}
