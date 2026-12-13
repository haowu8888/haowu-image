import { $, $$, api, esc, icons, ratioIcon, setBalance, timeAgo, toast, toastError } from './ui.js';
import { openLightbox } from './lightbox.js';
import { emptyStudio, sampleFor } from './studio-welcome.js';

const POLL_MS = 2500;
const SECOND_MS = 1000;

export class StudioFeed {
  items = [];
  next = null;
  pending = new Map();

  constructor({ me, onSample, useAsRef, reuse }) {
    this.me = me;
    this.onSample = onSample;
    this.useAsRef = useAsRef;
    this.reuse = reuse;
    $('#feed').addEventListener('click', (event) => this.onClick(event).catch(toastError));
    $('#feed').addEventListener('keydown', (e) => {
      const tile = e.target.closest('.tile[role=button]');
      if (tile && tile === e.target && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        this.openItem(tile.dataset.id);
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

  add(items) {
    this.items.unshift(...items);
    for (const it of items) this.pending.set(it.id, { queuePos: 0 });
    this.renderFeed();
    this.poll();
    $('#feed').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async loadMine(more = false) {
    const r = await api(`/api/generations?limit=40${more && this.next ? `&cursor=${this.next}` : ''}`);
    this.items = more ? this.items.concat(r.items) : r.items;
    this.next = r.next;
    for (const it of r.items) if (it.status === 'queued' || it.status === 'running') this.pending.set(it.id, { queuePos: 0 });
    this.renderFeed();
    if (this.pending.size) this.poll();
  }

  batches() {
    const list = [];
    const byId = new Map();
    for (const it of this.items) {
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

  renderFeed() {
    const feed = $('#feed');
    const total = this.items.filter((i) => i.status === 'done').length;
    if (!this.items.length) {
      feed.innerHTML = emptyStudio(this.me);
      return;
    }
    feed.innerHTML = `<div class="feed-head"><h1>我的作品</h1><span>${total} 张${this.next ? '+' : ''}</span></div>`
      + this.batches().map((b) => this.batchHtml(b)).join('')
      + (this.next ? '<button class="btn more" id="more">加载更早的</button>' : '');
    $('#more')?.addEventListener('click', () => this.loadMine(true).catch(toastError));
  }

  batchHtml(b) {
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
          <button class="btn sm ghost" data-reuse="${esc(f.id)}" title="把这组参数填回创作面板">${icons.redo}复用</button>
        </div>
      </div>
      <div class="batch-grid">${b.items.map((item) => this.tileHtml(item)).join('')}</div>
    </article>`;
  }

  tileHtml(it) {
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
    const tile = e.target.closest('.tile:not(.pending):not(.failed)');
    if (tile) this.openItem(tile.dataset.id);
  }

  openItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    openLightbox(item, {
      mine: true,
      me: this.me,
      onChange: (it) => this.replaceTile(it),
      onDelete: (gid) => this.removeItem(gid),
      onUseAsRef: this.useAsRef,
      onReuse: this.reuse
    });
  }

  removeItem(id) {
    this.items = this.items.filter((i) => i.id !== id);
    this.pending.delete(id);
    this.renderFeed();
  }

  replaceTile(it) {
    const old = $(`.tile[data-id="${CSS.escape(it.id)}"]`);
    if (!old) return this.renderFeed();
    old.outerHTML = this.tileHtml(it);
  }

  applyStatus(g) {
    const i = this.items.findIndex((item) => item.id === g.id);
    if (i < 0) return;
    const changed = this.items[i].status !== g.status;
    this.items[i] = { ...this.items[i], ...g };
    if (g.status === 'done' || g.status === 'failed') {
      this.pending.delete(g.id);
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
      const total = this.items.filter((item) => item.status === 'done').length;
      const count = $('#feed .feed-head span');
      if (count) count.textContent = `${total} 张${this.next ? '+' : ''}`;
    } catch (error) {
      if (!this.pollError) toastError(error);
      this.pollError = true;
    } finally {
      this.polling = false;
    }
    if (this.pending.size) this.pollTimer = setTimeout(() => this.poll(), POLL_MS);
  }
}
