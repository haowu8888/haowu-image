import { $, $$, api, icons, setBalance, toast, toastError } from './ui.js';
import { bindFeedControls } from './studio-feed-actions.js';
import { batchHtml, downloadLabel, feedShell, gridCardHtml, readViewMode } from './studio-feed-view.js';
import { emptyStudio } from './studio-welcome.js';

const POLL_MS = 2500;
const SECOND_MS = 1000;

export class StudioFeed {
  items = [];
  next = null;
  pending = new Map();
  selected = new Set();
  retrying = new Set();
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
    bindFeedControls(this);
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
    this.loadingRequest = null;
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

  listQuery() {
    const qs = new URLSearchParams({ limit: '40' });
    if (this.query.trim()) qs.set('q', this.query.trim());
    if (this.styleFilter) qs.set('style', this.styleFilter);
    if (this.modeFilter) qs.set('mode', this.modeFilter);
    if (this.filter === 'public') qs.set('public', '1');
    return qs.toString();
  }

  async loadMine(more = false) {
    clearTimeout(this.searchTimer);
    const query = this.listQuery();
    if (more && (this.loadingRequest || !this.next || this.loadedQuery !== query)) return;
    const request = Symbol();
    this.loadingRequest = request;
    const current = () => this.loadingRequest === request && this.listQuery() === query;
    try {
      const requestQuery = more ? `${query}&cursor=${this.next}` : query;
      const r = await api(`/api/generations?${requestQuery}`);
      if (!current()) return;
      const seen = new Set(this.items.map((item) => item.id));
      this.items = more ? this.items.concat(r.items.filter((item) => !seen.has(item.id))) : r.items;
      this.next = r.next;
      this.loadedQuery = query;
      if (r.counts) this.counts = r.counts;
      for (const it of r.items) if (it.status === 'queued' || it.status === 'running') this.pending.set(it.id, { queuePos: 0 });
      this.renderFeed();
      if (this.pending.size) this.poll();
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (this.loadingRequest === request) this.loadingRequest = null;
    }
  }

  selectImage(input) {
    const id = input.dataset.selectImage;
    if (input.checked) this.selected.add(id);
    else this.selected.delete(id);
    const batch = input.closest('[data-batch]');
    const button = $('[data-download-batch]', batch);
    const count = $$('[data-select-image]:checked', batch).length;
    button.disabled = count === 0;
    button.textContent = downloadLabel(count);
  }

  cardOptions() {
    return { selected: this.selected, pendingText: (item) => this.pendingText(item) };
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
    feed.innerHTML = feedShell(this);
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
      body = `<div class="work-grid">${this.items.map((item) => gridCardHtml(item, this.cardOptions())).join('')}</div>`;
    } else {
      body = `<div class="batch-list">${this.batches().map((b) => batchHtml(b, this.cardOptions())).join('')}</div>`;
    }
    bodyEl.innerHTML = body + (this.next ? '<button class="btn more" id="more">加载更早的作品</button>' : '');
    $('#more')?.addEventListener('click', () => this.loadMine(true).catch(toastError));
  }

  pendingText(it) {
    const p = this.pending.get(it.id);
    if (it.status === 'queued') return p?.queuePos > 1 ? `排队第 ${p.queuePos} 位` : '马上开始';
    const s = it.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(it.startedAt)) / SECOND_MS)) : 0;
    return `${s} 秒 · 通常 30–60 秒`;
  }

  removeItem(id) {
    const removed = this.items.find((i) => i.id === id);
    if (removed) {
      this.loadingRequest = null;
      if (this.next) this.next -= 1;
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
    this.selected.delete(id);
    this.renderFeed();
  }

  replaceTile(it) {
    this.counts.public = this.items.filter((x) => x.status === 'done' && x.isPublic).length + (this.next ? Math.max(0, this.counts.public - this.items.filter((x) => x.status === 'done' && x.isPublic).length) : 0);
    this.updateHeaderStats();
    if (this.filter === 'public' && !it.isPublic) return this.loadMine(false).catch(toastError);
    if (this.viewMode === 'grid') {
      const card = $(`.work-card[data-id="${CSS.escape(it.id)}"]`);
      if (!card) return this.renderFeed();
      card.outerHTML = gridCardHtml(it, this.cardOptions());
      return;
    }
    const batch = this.batches().find((b) => b.id === it.batchId);
    if (batch) {
      const el = $(`.batch[data-batch="${CSS.escape(batch.id)}"]`);
      if (el) {
        el.outerHTML = batchHtml(batch, this.cardOptions());
        return;
      }
    }
    this.renderFeed();
  }

  applyStatus(g) {
    const i = this.items.findIndex((item) => item.id === g.id);
    if (i < 0) {
      if (g.status === 'done' || g.status === 'failed') this.pending.delete(g.id);
      return;
    }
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
