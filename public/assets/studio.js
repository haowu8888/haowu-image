import { $, api, confirmDialog, esc, icons, login, ratioIcon, renderTopbar, setBalance, styleArt, toast, toastError } from './ui.js';
import { draftValues, loadDraft, saveDraft as writeDraft } from './studio-drafts.js';
import { StudioFeed } from './studio-feed.js';
import { createPromptPicker } from './studio-prompts.js';
import { ReferenceImages } from './studio-refs.js';
import { renderGuest } from './studio-welcome.js';

const promptEl = $('#prompt');
const promptPicker = createPromptPicker();
const COMPACT_STYLES = 6;
const UNDO_MS = 20_000;
const state = { me: null, styleId: null, ratio: null, count: 1, remixOf: null, submitting: false, lastRandomPrompt: null, undoPrompt: '', undoTimer: null };
let refs;
let feed;

init().catch(toastError);

async function init() {
  state.me = await api('/api/me');
  renderTopbar(state.me, 'studio');
  await restoreDraft();
  refs = new ReferenceImages(state.me, updateCost);
  feed = new StudioFeed({ me: state.me, onSample: applySample, reuse, useAsRef: (id) => refs.useAsRef(id) });
  renderComposer();
  bindComposer();
  const remix = new URLSearchParams(location.search).get('remix');
  if (remix) await applyRemix(remix);
  if (state.me.user) await feed.loadMine();
  else await renderGuest(state.me);
}

async function restoreDraft() {
  const ask = () => confirmDialog({
    title: '继续登录前的创作？', message: '这个账号已有草稿。载入刚才的内容会替换原草稿。', ok: '载入刚才的内容'
  });
  let draft;
  try {
    draft = await loadDraft(state.me, window, ask);
  } catch (error) {
    toast(`无法读取草稿：${error.message}`, 'err');
    draft = draftValues({}, state.me);
  }
  promptEl.value = draft.prompt;
  state.styleId = draft.styleId;
  state.ratio = draft.ratio;
  state.count = draft.count;
  $('#noText').checked = draft.noText;
  $('#isPublic').checked = false;
}

function saveDraft() {
  const { me, styleId, ratio, count } = state;
  try {
    writeDraft(me, { styleId, ratio, count, prompt: promptEl.value, noText: $('#noText').checked }, window);
  } catch (error) {
    toast(`草稿保存失败：${error.message}`, 'err');
  }
}

function applySample(sample) {
  promptEl.value = sample.prompt;
  const style = state.me.styles.find((s) => s.id === sample.styleId);
  if (style) state.styleId = style.id;
  state.remixOf = null;
  state.lastRandomPrompt = null;
  renderComposer();
  saveDraft();
  promptEl.focus({ preventScroll: true });
  promptEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function renderStyles() {
  const { styles } = state.me;
  const toggle = $('#showStyles');
  const expanded = toggle.getAttribute('aria-expanded') === 'true';
  toggle.hidden = styles.length <= COMPACT_STYLES;
  toggle.textContent = expanded ? '收起风格 −' : `全部风格 · ${styles.length} ＋`;
  const selected = styles.find((s) => s.id === state.styleId);
  const visible = expanded ? styles : styles.slice(0, COMPACT_STYLES);
  if (selected && !visible.includes(selected)) visible[visible.length - 1] = selected;
  $('#styles').innerHTML = visible.map((s) => `
    <button class="style-card ${s.id === state.styleId ? 'on' : ''}" data-style="${esc(s.id)}" title="${esc(s.description)}" type="button" aria-pressed="${s.id === state.styleId}">
      ${styleArt(s)}<span>${esc(s.name)}</span>
    </button>`).join('');
  $('#styleDesc').textContent = selected?.description || '';
  updateRandomTitle();
}

function updateRandomTitle() {
  const rand = $('#randomPrompt');
  if (!rand || !state.me) return;
  if (refs?.items.length) {
    rand.title = '随机填入一条参考图改图提示词';
    return;
  }
  const selected = state.me.styles.find((s) => s.id === state.styleId);
  rand.title = selected && selected.id !== 'none'
    ? `按「${selected.name}」风格随机填入提示词`
    : '随机填入一条画面描述';
}

function renderComposer() {
  const { me } = state;
  renderStyles();
  $('#ratios').innerHTML = me.ratios.map((r) => `<button type="button" aria-pressed="${r === state.ratio}" data-ratio="${esc(r)}" class="${r === state.ratio ? 'on' : ''}">${ratioIcon(r, 14)}${esc(r)}</button>`).join('');
  $('#counts').innerHTML = Array.from({ length: me.limits.maxBatch }, (_, i) => i + 1)
    .map((n) => `<button type="button" aria-pressed="${n === state.count}" data-count="${n}" class="${n === state.count ? 'on' : ''}">${n} 张</button>`).join('');
  refs.render();
  const enh = $('#enhance');
  enh.hidden = !me.enhance;
  enh.innerHTML = `${icons.wand}AI 优化${me.pricing.enhance ? ` · ${me.pricing.enhance} 积分` : ''}`;
  $('#randomPrompt').innerHTML = `${icons.dice}随机提示词`;
  updateRandomTitle();
}

function updateCost() {
  const { me } = state;
  const unit = refs.items.length ? me.pricing.edit : me.pricing.text;
  const total = unit * state.count;
  const busy = refs.busy;
  const go = $('#go');
  go.disabled = busy || state.submitting;
  go.innerHTML = `${icons.sparkle}<span>${busy ? '参考图上传中…' : state.submitting ? '提交中…' : `显影 ${state.count} 张`}</span><span class="cost">· ${total} 积分</span>`;
  $('#costNote').textContent = me.user ? '· 失败退分' : '· 登录后生成';
  go.title = `每张 ${unit} 积分，失败自动退回`;
  const buy = $('#buy');
  buy.hidden = !(me.user && me.pass);
  if (me.pass) buy.href = me.pass.shopUrl;
  $('#count').textContent = `${promptEl.value.length} / ${promptEl.maxLength}`;
  updateRandomTitle();
}

function bindComposer() {
  promptEl.addEventListener('input', () => {
    state.lastRandomPrompt = null;
    updateCost();
    saveDraft();
  });
  promptEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) generate();
  });
  $('#randomPrompt').onclick = rollPrompt;
  $('#clearPrompt').onclick = () => {
    clearTimeout(state.undoTimer);
    $('#undoPrompt')?.remove();
    promptEl.value = '';
    state.remixOf = null;
    state.lastRandomPrompt = null;
    $('#isPublic').checked = false;
    updatePrivacy();
    updateCost();
    saveDraft();
    promptEl.focus();
  };
  $('#showStyles').onclick = (event) => {
    const toggle = event.currentTarget;
    toggle.setAttribute('aria-expanded', toggle.getAttribute('aria-expanded') !== 'true');
    renderStyles();
  };
  $('#styles').onclick = (e) => {
    const b = e.target.closest('[data-style]');
    if (!b) return;
    state.styleId = b.dataset.style;
    renderStyles();
    $(`[data-style="${CSS.escape(state.styleId)}"]`).focus({ preventScroll: true });
    saveDraft();
  };
  $('#ratios').onclick = (e) => {
    const b = e.target.closest('[data-ratio]');
    if (!b) return;
    state.ratio = b.dataset.ratio;
    renderComposer();
    $(`[data-ratio="${CSS.escape(state.ratio)}"]`).focus({ preventScroll: true });
    saveDraft();
  };
  $('#counts').onclick = (e) => {
    const b = e.target.closest('[data-count]');
    if (!b) return;
    state.count = Number(b.dataset.count);
    renderComposer();
    $(`[data-count="${state.count}"]`).focus({ preventScroll: true });
    saveDraft();
  };

  $('#noText').onchange = saveDraft;
  $('#isPublic').onchange = updatePrivacy;
  updatePrivacy();
  $('#enhance').onclick = enhance;
  $('#go').onclick = generate;
}

function updatePrivacy() {
  const show = $('#isPublic').checked;
  $('#visibility').innerHTML = show ? `${icons.globe}所有人可见` : `${icons.lock}仅自己可见`;
}

function rollPrompt() {
  const mode = refs.items.length ? 'edit' : 'text';
  const prev = promptEl.value;
  const next = promptPicker.pick({ styleId: state.styleId, mode, current: prev });
  if (prev.trim() && prev !== state.lastRandomPrompt) {
    state.undoPrompt = prev;
    showUndo('撤销');
  }
  promptEl.value = next;
  state.lastRandomPrompt = next;
  state.remixOf = null;
  updateCost();
  saveDraft();
  const btn = $('#randomPrompt');
  btn.classList.remove('rolling');
  void btn.offsetWidth;
  btn.classList.add('rolling');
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
    state.lastRandomPrompt = null;
    promptEl.value = r.prompt;
    setBalance(r.balance);
    saveDraft();
    showUndo('撤销优化');
  } catch (err) {
    toastError(err);
  } finally {
    btn.disabled = false;
    renderComposer();
  }
}

function showUndo(label = '撤销优化') {
  clearTimeout(state.undoTimer);
  $('#undoPrompt')?.remove();
  const b = document.createElement('button');
  b.className = 'chip-btn';
  b.id = 'undoPrompt';
  b.type = 'button';
  b.textContent = label;
  b.onclick = () => {
    clearTimeout(state.undoTimer);
    promptEl.value = state.undoPrompt;
    state.lastRandomPrompt = null;
    b.remove();
    updateCost();
    saveDraft();
    promptEl.focus();
  };
  $('#clearPrompt').after(b);
  state.undoTimer = setTimeout(() => b.remove(), UNDO_MS);
}

async function generate() {
  const { me } = state;
  if (state.submitting || refs.busy) return;
  if (!me.user) return login(me);
  const prompt = promptEl.value.trim();
  if (!prompt) {
    promptEl.focus();
    return toast('先写点画面描述', 'err');
  }
  state.submitting = true;
  updateCost();
  try {
    const r = await api('/api/generations', {
      method: 'POST',
      body: {
        prompt, styleId: state.styleId, ratio: state.ratio, count: state.count,
        refIds: refs.ids,
        noText: $('#noText').checked, isPublic: $('#isPublic').checked, remixOf: state.remixOf
      }
    });
    state.remixOf = null;
    setBalance(r.balance);
    feed.add(r.items);
    $('#isPublic').checked = false;
    updatePrivacy();
  } catch (err) {
    setBalance(err.data?.balance);
    if (err.code === 'INSUFFICIENT_POINTS' && me.pass) {
      toast(`${err.message}，可以去通行证购买`, 'err');
    } else toastError(err);
  } finally {
    state.submitting = false;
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
    state.lastRandomPrompt = null;
    renderComposer();
    saveDraft();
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
  refs.restore(item.refIds || []);
  state.lastRandomPrompt = null;
  renderComposer();
  saveDraft();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('参数已填回创作面板', 'ok');
}
