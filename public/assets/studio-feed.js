import { $, $$, api, confirmDialog, esc, icons, ratioIcon, setBalance, timeAgo, toast, toastError } from './ui.js';
import { openLightbox } from './lightbox.js';
import { emptyStudio, sampleFor } from './studio-welcome.js';

const POLL_MS = 2500;
const SECOND_MS = 1000;
const VIEW_KEY = 'xy-feed-view';

function readViewMode() {
  try {
    return localStorage.getItem(VIEW_KEY) === 'batch' ? 'batch' : 'grid';
  } catch {
    return 'grid';
  }
}

function saveViewMode(mode) {
  try {
    localStorage.setItem(VIEW_KEY, mode);
  } catch {
    // 忽略无痕模式等存储限制
  }
}

function ratioNumbers(ratio) {
  const [w, h] = String(ratio || '1:1').split(':').map(Number);
  return w > 0 && h > 0 ? [w, h] : [1, 1];
}

export class StudioFeed {
  items = [];
  next = null;
  pending = new Map();
  counts = { done: 0, failed: 0, public: 0, active: 0 };
  viewMode = readViewMode();
  filter = 'all';
  query = '';
  styleFilter = '';
  modeFilter = '';
  searchTimer = null;
  shellRendered = false;

  constructor({ me, onSample, useAsRef, reuse }) {
    this.me = me;
    this.onSample = onSample;
    this.useAsRef = useAsRef;
    this.reuse = reuse;
    const feed = $('#feed');
    feed.addEventListener('click', (event) => this.onClick(event).catch(toastError));
    feed.addEventListener('input', (event) => {
      if (event.target.id === 'feedSearch') {
        this.query = event.target.value;
        this.syncSearchClear();
        clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => this.loadMine(false).catch(toastError), 260);
      }
    });
    feed.addEventListener('change', (event) => {
      if (event.target.id === 'feedStyle') {
        this.styleFilter = event.target.value;
        this.loadMine(false).catch(toastError);
      } else if (event.target.id === 'feedMode') {
        this.modeFilter = event.target.value;
        this.loadMine(false).catch(toastError);
      }
    });
    feed.addEventListener('keydown', (e) => {
      const trigger = e.target.closest('.tile[role=button], .work-media[role=button]');
      if (trigger && trigger === e.target && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        this.openItem(trigger.dataset.id);
      }
    });
    if (!me.user) return;
    // 生成中的秒数每秒刷新
    setInterval(() => {
      for (const el of $$('[data-timer]')) {
        const it = this.items.find((i) => i.id === el.dataset.timer);
        if (it) el.textContent = this.pendingText(it);
      }
    }, SECOND_MS);
  }

  hasActiveFilters() {
    return Boolean(this.filter === 'public' || this.query.trim() || this.styleFilter || this.modeFilter);
  }

  hasAnyWorks() {
    return this.items.length > 0 || (this.counts.done + this.counts.failed + this.counts.active) > 0;
  }

  add(items) {
    const reset = this.hasActiveFilters();
    this.filter = 'all';
    this.query = '';
    this.styleFilter = '';
    this.modeFilter = '';
    this.counts.active += items.length;
    for (const it of items) this.pending.set(it.id, { queuePos: 0 });
    if (reset) {
      this.shellRendered = false;
      this.loadMine(false).catch(toastError);
    } else {
      this.items.unshift(...items);
      this.renderFeed();
    }
    this.poll();
    $('#feed').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async loadMine(more = false) {
    const qs = new URLSearchParams({ limit: '40' });
    if (more && this.next) qs.set('cursor', String(this.next));
    if (this.query.trim()) qs.set('q', this.query.trim());
    if (this.styleFilter) qs.set('style', this.styleFilter);
    if (this.modeFilter) qs.set('mode', this.modeFilter);
    if (this.filter === 'public') qs.set('public', '1');
    const r = await api(`/api/generations?${qs}`);
    this.items = more ? this.items.concat(r.items) : r.items;
    this.next = r.next;
    if (r.counts) this.counts = r.counts;
    for (const it of r.items) if (it.status === 'queued' || it.status === 'running') this.pending.set(it.id, { queuePos: 0 });
    this.renderFeed();
    if (this.pending.size) this.poll();
  }

  batches(source = this.items) {
    const list = [];
    const byId = new Map();
    for (const it of source) {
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

  countLabel() {
    const base = `${this.counts.done} 张`;
    return this.counts.active ? `${base} · ${this.counts.active} 张显影中` : base;
  }

  syncSearchClear() {
    const btn = $('#feedSearchClear');
    if (btn) btn.hidden = !this.query;
  }

  updateHeaderStats() {
    const count = $('#feed .feed-count');
    if (count) count.textContent = this.countLabel();
    const pubBtn = $('#feed [data-filter="public"]');
    if (pubBtn) pubBtn.textContent = this.counts.public ? `仅公开 (${this.counts.public})` : '仅公开';
    const failBtn = $('#clearFailed');
    if (failBtn) {
      failBtn.hidden = this.counts.failed === 0;
      failBtn.innerHTML = `${icons.trash}清理失败 (${this.counts.failed})`;
    }
    for (const b of $$('#feed [data-filter]')) {
      const on = b.dataset.filter === this.filter;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    }
    for (const b of $$('#feed [data-view]')) {
      const on = b.dataset.view === this.viewMode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  ensureShell() {
    const feed = $('#feed');
    if (this.shellRendered && $('#feedBody')) {
      this.updateHeaderStats();
      this.syncSearchClear();
      return;
    }
    const styles = (this.me.styles || []).filter((s) => s.id !== 'none');
    feed.innerHTML = `
      <div class="feed-head">
        <div class="feed-title">
          <h1>我的作品</h1>
          <span class="feed-count">${this.countLabel()}</span>
        </div>
        <div class="feed-tools">
          <div class="feed-seg" role="tablist" aria-label="筛选作品">
            <button type="button" role="tab" aria-selected="${this.filter === 'all'}" data-filter="all" class="${this.filter === 'all' ? 'on' : ''}">全部</button>
            <button type="button" role="tab" aria-selected="${this.filter === 'public'}" data-filter="public" class="${this.filter === 'public' ? 'on' : ''}">${this.counts.public ? `仅公开 (${this.counts.public})` : '仅公开'}</button>
          </div>
          <div class="feed-seg" role="group" aria-label="视图切换">
            <button type="button" data-view="grid" aria-pressed="${this.viewMode === 'grid'}" class="${this.viewMode === 'grid' ? 'on' : ''}" title="网格画廊视图">${icons.grid}<span>网格</span></button>
            <button type="button" data-view="batch" aria-pressed="${this.viewMode === 'batch'}" class="${this.viewMode === 'batch' ? 'on' : ''}" title="按批次查看（保留原画幅比例）">${icons.batches}<span>批次</span></button>
          </div>
        </div>
      </div>
      <div class="feed-bar">
        <div class="feed-search">
          ${icons.search}
          <input id="feedSearch" type="search" value="${esc(this.query)}" placeholder="搜索提示词…" aria-label="搜索我的作品">
          <button id="feedSearchClear" type="button" aria-label="清空搜索" ${this.query ? '' : 'hidden'}>${icons.x}</button>
        </div>
        <select class="feed-select" id="feedStyle" aria-label="按风格筛选">
          <option value="">全部风格</option>
          ${styles.map((s) => `<option value="${esc(s.id)}" ${this.styleFilter === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>
        <select class="feed-select" id="feedMode" aria-label="按模式筛选">
          <option value="" ${!this.modeFilter ? 'selected' : ''}>全部模式</option>
          <option value="text" ${this.modeFilter === 'text' ? 'selected' : ''}>文生图</option>
          <option value="edit" ${this.modeFilter === 'edit' ? 'selected' : ''}>参考图改图</option>
        </select>
        <button class="btn sm ghost danger feed-clear-fail" id="clearFailed" type="button" ${this.counts.failed ? '' : 'hidden'}>${icons.trash}清理失败 (${this.counts.failed})</button>
      </div>
      <div class="feed-body" id="feedBody"></div>`;
    this.shellRendered = true;
  }

  renderFeed() {
    const feed = $('#feed');
    if (!this.hasAnyWorks() && !this.hasActiveFilters()) {
      this.shellRendered = false;
      feed.innerHTML = emptyStudio(this.me);
      return;
    }
    this.ensureShell();
    const bodyEl = $('#feedBody');
    let body;
    if (!this.items.length) {
      if (this.hasActiveFilters()) {
        body = `<div class="empty studio-empty"><b>没有符合条件的作品</b>换个关键词或筛选条件试试。
          <button class="btn sm" type="button" data-reset-filters>重置筛选</button></div>`;
      } else {
        body = `<div class="empty studio-empty"><b>还没有作品</b></div>`;
      }
    } else if (this.viewMode === 'grid') {
      body = `<div class="work-grid">${this.items.map((item) => this.gridCardHtml(item)).join('')}</div>`;
    } else {
      body = `<div class="batch-list">${this.batches(this.items).map((b) => this.batchHtml(b)).join('')}</div>`;
    }
    bodyEl.innerHTML = body + (this.next ? '<button class="btn more" id="more">加载更早的作品</button>' : '');
    $('#more')?.addEventListener('click', () => this.loadMine(true).catch(toastError));
  }

  mediaBadgesHtml(it, { showRatio = false } = {}) {
    const left = [
      it.isPublic ? `<span class="tag pub">${icons.globe.replace('<svg', '<svg width="11" height="11"')}公开</span>` : '',
      it.mode === 'edit' ? '<span class="tag accent">改图</span>' : ''
    ].filter(Boolean).join('');
    const right = showRatio ? `<span class="tag ratio">${esc(it.ratio)}</span>` : '';
    return `${left ? `<div class="tile-badges">${left}</div>` : ''}${right ? `<div class="tile-corner">${right}</div>` : ''}`;
  }

  gridCardHtml(it) {
    const styleTag = it.styleName && it.styleId !== 'none' ? it.styleName : '';
    const metaText = [styleTag, timeAgo(it.createdAt)].filter(Boolean).join(' · ');
    let media;
    if (it.status === 'done') {
      media = `<div class="work-media" data-id="${esc(it.id)}" tabindex="0" role="button" aria-label="查看大图">
        <img src="${esc(it.thumb)}" alt="${esc(it.prompt.slice(0, 60))}" loading="lazy">
        ${this.mediaBadgesHtml(it, { showRatio: true })}
        <div class="tile-acts">
          <a href="${esc(it.original)}" download title="下载原图" aria-label="下载原图">${icons.download}</a>
          <button type="button" data-ref="${esc(it.id)}" title="用它改图" aria-label="用它改图">${icons.image}</button>
        </div>
      </div>`;
    } else if (it.status === 'failed') {
      media = `<div class="work-media failed" data-id="${esc(it.id)}">
        ${this.mediaBadgesHtml(it, { showRatio: true })}
        <div class="dev"><b>没显影出来</b><span>${esc(it.error || '生成失败')}</span>
          <button class="btn sm" type="button" data-dismiss="${esc(it.id)}">${icons.trash}移除</button>
        </div>
      </div>`;
    } else {
      media = `<div class="work-media pending" data-id="${esc(it.id)}">
        ${this.mediaBadgesHtml(it, { showRatio: true })}
        <div class="dev"><b>显影中</b><small data-timer="${esc(it.id)}">${this.pendingText(it)}</small></div>
      </div>`;
    }
    return `<article class="work-card" data-id="${esc(it.id)}">
      ${media}
      <div class="work-body">
        <div class="work-prompt" title="${esc(it.prompt)}">${esc(it.prompt)}</div>
        <div class="work-foot">
          <span class="work-meta" title="${esc(metaText)}">${esc(metaText)}</span>
          <button class="work-reuse" type="button" data-reuse="${esc(it.id)}" title="把参数填回创作面板">${icons.redo}<span>复用</span></button>
        </div>
      </div>
    </article>`;
  }

  batchHtml(b) {
    const f = b.items[0];
    const metaTags = `
      ${f.mode === 'edit' ? '<span class="tag accent">改图</span>' : ''}
      ${f.styleName && f.styleId !== 'none' ? `<span class="tag">${esc(f.styleName)}</span>` : ''}
      <span class="tag">${ratioIcon(f.ratio, 10)} ${esc(f.ratio)}</span>
      ${b.items.length > 1 ? `<span class="tag">${b.items.length} 张</span>` : ''}
      <span class="batch-time">${esc(timeAgo(f.createdAt))}</span>`;

    if (b.items.length === 1) {
      const [w, h] = ratioNumbers(f.ratio);
      const tileW = Math.min(340, Math.max(180, Math.round(340 * (w / h))));
      return `<article class="batch single" data-batch="${esc(b.id)}">
        <div class="batch-media">${this.tileHtml(f, { width: tileW })}</div>
        <div class="batch-side">
          <div class="batch-prompt" title="${esc(f.prompt)}">${esc(f.prompt)}</div>
          <div class="batch-meta">${metaTags}</div>
          <div class="batch-side-acts">
            <button class="btn sm" type="button" data-reuse="${esc(f.id)}">${icons.redo}复用参数</button>
            ${f.status === 'done' ? `
              <button class="btn sm" type="button" data-ref="${esc(f.id)}">${icons.image}用它改图</button>
              <a class="btn sm" href="${esc(f.original)}" download>${icons.download}下载原图</a>
              <button class="btn sm ghost" type="button" data-open="${esc(f.id)}">查看大图</button>
            ` : ''}
          </div>
        </div>
      </article>`;
    }

    const cols = Math.min(b.items.length, 4);
    const [w, h] = ratioNumbers(f.ratio);
    const shape = w < h ? 'portrait' : 'wide';
    return `<article class="batch" data-batch="${esc(b.id)}">
      <div class="batch-head">
        <div style="flex:1;min-width:0">
          <div class="batch-prompt" title="${esc(f.prompt)}">${esc(f.prompt)}</div>
          <div class="batch-meta">${metaTags}</div>
        </div>
        <div class="batch-actions">
          <button class="btn sm ghost" type="button" data-reuse="${esc(f.id)}" title="把这组参数填回创作面板">${icons.redo}复用</button>
        </div>
      </div>
      <div class="batch-grid" data-cols="${cols}" data-shape="${shape}">${b.items.map((item) => this.tileHtml(item)).join('')}</div>
    </article>`;
  }

  tileHtml(it, { width } = {}) {
    const ar = it.ratio.replace(':', ' / ');
    const style = width ? `aspect-ratio:${ar};--tile-w:${width}px` : `aspect-ratio:${ar}`;
    if (it.status === 'done') {
      return `<div class="tile" data-id="${esc(it.id)}" style="${style}" tabindex="0" role="button" aria-label="查看大图">
        <img src="${esc(it.thumb)}" alt="${esc(it.prompt.slice(0, 60))}" loading="lazy">
        ${this.mediaBadgesHtml(it)}
        <div class="tile-acts">
          <a href="${esc(it.original)}" download title="下载原图" aria-label="下载原图">${icons.download}</a>
          <button type="button" data-ref="${esc(it.id)}" title="用它改图" aria-label="用它改图">${icons.image}</button>
        </div>
      </div>`;
    }
    if (it.status === 'failed') {
      return `<div class="tile failed" data-id="${esc(it.id)}" style="${style}">
        <div class="dev"><b>没显影出来</b><span>${esc(it.error || '生成失败')}</span><button class="btn sm" type="button" data-dismiss="${esc(it.id)}">${icons.trash}移除</button></div>
      </div>`;
    }
    return `<div class="tile pending" data-id="${esc(it.id)}" style="${style}">
      <div class="dev"><b>显影中</b><small data-timer="${esc(it.id)}">${this.pendingText(it)}</small></div>
    </div>`;
  }

  pendingText(it) {
    const p = this.pending.get(it.id);
    if (it.status === 'queued') return p?.queuePos > 1 ? `排队第 ${p.queuePos} 位` : '马上开始';
    const s = it.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(it.startedAt)) / SECOND_MS)) : 0;
    return `${s} 秒 · 通常 30–60 秒`;
  }

  async onClick(e) {
    const sample = e.target.closest('[data-sample]');
    if (sample) return this.onSample(sampleFor(sample));
    if (e.target.closest('#feedSearchClear')) {
      this.query = '';
      const input = $('#feedSearch');
      if (input) {
        input.value = '';
        input.focus();
      }
      this.syncSearchClear();
      return this.loadMine(false);
    }
    if (e.target.closest('[data-reset-filters]')) {
      this.filter = 'all';
      this.query = '';
      this.styleFilter = '';
      this.modeFilter = '';
      this.shellRendered = false;
      return this.loadMine(false);
    }
    if (e.target.closest('#clearFailed')) {
      if (!(await confirmDialog({
        title: `清理全部 ${this.counts.failed} 条失败记录？`,
        message: '不会影响已完成的作品，待退积分仍会自动退回。',
        ok: '全部清理',
        danger: true
      }))) return;
      const r = await api('/api/generations/failed', { method: 'DELETE' });
      toast(`已清理 ${r.removed} 条失败记录`, 'ok');
      return this.loadMine(false);
    }
    const viewBtn = e.target.closest('[data-view]');
    if (viewBtn) {
      const next = viewBtn.dataset.view === 'batch' ? 'batch' : 'grid';
      if (next !== this.viewMode) {
        this.viewMode = next;
        saveViewMode(next);
        this.renderFeed();
      }
      return;
    }
    const filterBtn = e.target.closest('[data-filter]');
    if (filterBtn) {
      const next = filterBtn.dataset.filter === 'public' ? 'public' : 'all';
      if (next !== this.filter) {
        this.filter = next;
        this.updateHeaderStats();
        return this.loadMine(false);
      }
      return;
    }
    const openBtn = e.target.closest('[data-open]');
    if (openBtn) return this.openItem(openBtn.dataset.open);
    const reuseBtn = e.target.closest('[data-reuse]');
    if (reuseBtn) return this.reuse(this.items.find((i) => i.id === reuseBtn.dataset.reuse));
    const refBtn = e.target.closest('[data-ref]');
    if (refBtn) {
      e.stopPropagation();
      return this.useAsRef(refBtn.dataset.ref);
    }
    if (e.target.closest('a[download]')) return;
    const dismiss = e.target.closest('[data-dismiss]');
    if (dismiss) {
      try {
        await api(`/api/generations/${dismiss.dataset.dismiss}`, { method: 'DELETE' });
        this.removeItem(dismiss.dataset.dismiss);
      } catch (err) {
        toastError(err);
      }
      return;
    }
    const trigger = e.target.closest('.tile:not(.pending):not(.failed), .work-media:not(.pending):not(.failed)');
    if (trigger) this.openItem(trigger.dataset.id);
  }

  openItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    const doneItems = this.items.filter((i) => i.status === 'done');
    openLightbox(item, {
      mine: true,
      me: this.me,
      items: doneItems,
      onChange: (it, prevPublic) => {
        if (prevPublic !== undefined && prevPublic !== it.isPublic) {
          this.counts.public = Math.max(0, this.counts.public + (it.isPublic ? 1 : -1));
        }
        this.replaceTile(it);
      },
      onDelete: (gid) => this.removeItem(gid),
      onUseAsRef: this.useAsRef,
      onReuse: this.reuse
    });
  }

  removeItem(id) {
    const removed = this.items.find((i) => i.id === id);
    if (removed) {
      if (removed.status === 'done') {
        this.counts.done = Math.max(0, this.counts.done - 1);
        if (removed.isPublic) this.counts.public = Math.max(0, this.counts.public - 1);
      } else if (removed.status === 'failed') {
        this.counts.failed = Math.max(0, this.counts.failed - 1);
      } else {
        this.counts.active = Math.max(0, this.counts.active - 1);
      }
    }
    this.items = this.items.filter((i) => i.id !== id);
    this.pending.delete(id);
    this.renderFeed();
  }

  replaceTile(it) {
    this.counts.public = this.items.filter((x) => x.status === 'done' && x.isPublic).length + (this.next ? Math.max(0, this.counts.public - this.items.filter((x) => x.status === 'done' && x.isPublic).length) : 0);
    this.updateHeaderStats();
    if (this.filter === 'public' && !it.isPublic) return this.loadMine(false).catch(toastError);
    if (this.viewMode === 'grid') {
      const card = $(`.work-card[data-id="${CSS.escape(it.id)}"]`);
      if (!card) return this.renderFeed();
      card.outerHTML = this.gridCardHtml(it);
      return;
    }
    const batch = this.batches().find((b) => b.id === it.batchId);
    if (batch && batch.items.length === 1) {
      const el = $(`.batch[data-batch="${CSS.escape(batch.id)}"]`);
      if (el) {
        el.outerHTML = this.batchHtml(batch);
        return;
      }
    }
    const old = $(`.tile[data-id="${CSS.escape(it.id)}"]`);
    if (!old) return this.renderFeed();
    old.outerHTML = this.tileHtml(it);
  }

  applyStatus(g) {
    const i = this.items.findIndex((item) => item.id === g.id);
    if (i < 0) return;
    const prev = this.items[i].status;
    const changed = prev !== g.status;
    this.items[i] = { ...this.items[i], ...g };
    if (g.status === 'done' || g.status === 'failed') {
      this.pending.delete(g.id);
      if (prev === 'queued' || prev === 'running') {
        this.counts.active = Math.max(0, this.counts.active - 1);
        if (g.status === 'done') {
          this.counts.done += 1;
          if (g.isPublic) this.counts.public += 1;
        } else {
          this.counts.failed += 1;
        }
      }
      if (g.status === 'failed') toast(g.error || '有一张没生成出来', 'err');
    } else this.pending.set(g.id, { queuePos: g.queuePos });
    if (changed) this.replaceTile(this.items[i]);
  }

  async poll() {
    clearTimeout(this.pollTimer);
    if (!this.pending.size || this.polling) return;
    this.polling = true;
    const ids = [...this.pending.keys()];
    try {
      const r = await api('/api/generations/status', { method: 'POST', body: { ids } });
      this.pollError = false;
      for (const g of r.items) this.applyStatus(g);
      const seen = new Set(r.items.map((g) => g.id));
      for (const id of ids) if (!seen.has(id)) this.removeItem(id);
      setBalance(r.balance);
      this.updateHeaderStats();
    } catch (error) {
      if (!this.pollError) toastError(error);
      this.pollError = true;
    } finally {
      this.polling = false;
    }
    if (this.pending.size) this.pollTimer = setTimeout(() => this.poll(), POLL_MS);
  }
}
