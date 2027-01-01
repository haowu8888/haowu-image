import { esc, icons, ratioIcon, timeAgo } from './ui.js';

const VIEW_KEY = 'xy-feed-view';

export function readViewMode() {
  try {
    return localStorage.getItem(VIEW_KEY) === 'batch' ? 'batch' : 'grid';
  } catch {
    return 'grid';
  }
}

export function saveViewMode(mode) {
  try {
    localStorage.setItem(VIEW_KEY, mode);
  } catch {
    // 此浏览器不允许持久化时，本页仍可切换视图。
  }
}

function ratioNumbers(ratio) {
  const [w, h] = String(ratio || '1:1').split(':').map(Number);
  return w > 0 && h > 0 ? [w, h] : [1, 1];
}

export function feedShell(feed) {
  const styles = (feed.me.styles || []).filter((s) => s.id !== 'none');
  return `
      <div class="feed-head">
        <div class="feed-title">
          <h1>我的作品</h1>
          <span class="feed-count">${feed.countLabel()}</span>
        </div>
        <div class="feed-tools">
          <div class="feed-seg" role="tablist" aria-label="筛选作品">
            <button type="button" role="tab" aria-selected="${feed.filter === 'all'}" data-filter="all" class="${feed.filter === 'all' ? 'on' : ''}">全部</button>
            <button type="button" role="tab" aria-selected="${feed.filter === 'public'}" data-filter="public" class="${feed.filter === 'public' ? 'on' : ''}">${feed.counts.public ? `仅公开 (${feed.counts.public})` : '仅公开'}</button>
          </div>
          <div class="feed-seg" role="group" aria-label="视图切换">
            <button type="button" data-view="grid" aria-pressed="${feed.viewMode === 'grid'}" class="${feed.viewMode === 'grid' ? 'on' : ''}" title="网格画廊视图">${icons.grid}<span>网格</span></button>
            <button type="button" data-view="batch" aria-pressed="${feed.viewMode === 'batch'}" class="${feed.viewMode === 'batch' ? 'on' : ''}" title="按批次查看（保留原画幅比例）">${icons.batches}<span>批次</span></button>
          </div>
        </div>
      </div>
      <div class="feed-bar">
        <div class="feed-search">
          ${icons.search}
          <input id="feedSearch" type="search" value="${esc(feed.query)}" placeholder="搜索提示词…" aria-label="搜索我的作品">
          <button id="feedSearchClear" type="button" aria-label="清空搜索" ${feed.query ? '' : 'hidden'}>${icons.x}</button>
        </div>
        <select class="feed-select" id="feedStyle" aria-label="按风格筛选">
          <option value="">全部风格</option>
          ${styles.map((s) => `<option value="${esc(s.id)}" ${feed.styleFilter === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>
        <select class="feed-select" id="feedMode" aria-label="按模式筛选">
          <option value="" ${!feed.modeFilter ? 'selected' : ''}>全部模式</option>
          <option value="text" ${feed.modeFilter === 'text' ? 'selected' : ''}>文生图</option>
          <option value="edit" ${feed.modeFilter === 'edit' ? 'selected' : ''}>参考图改图</option>
        </select>
        <button class="btn sm ghost danger feed-clear-fail" id="clearFailed" type="button" ${feed.counts.failed ? '' : 'hidden'}>${icons.trash}清理失败 (${feed.counts.failed})</button>
      </div>
      <div class="feed-body" id="feedBody"></div>`;
}

function mediaBadgesHtml(it, { showRatio = false } = {}) {
  const left = [
    it.isPublic ? `<span class="tag pub">${icons.globe.replace('<svg', '<svg width="11" height="11"')}公开</span>` : '',
    it.mode === 'edit' ? '<span class="tag accent">改图</span>' : ''
  ].filter(Boolean).join('');
  const right = showRatio ? `<span class="tag ratio">${esc(it.ratio)}</span>` : '';
  return `${left ? `<div class="tile-badges">${left}</div>` : ''}${right ? `<div class="tile-corner">${right}</div>` : ''}`;
}

export function gridCardHtml(it, options) {
  const styleTag = it.styleName && it.styleId !== 'none' ? it.styleName : '';
  const metaText = [styleTag, timeAgo(it.createdAt)].filter(Boolean).join(' · ');
  let media;
  if (it.status === 'done') {
    media = `<div class="work-media" data-id="${esc(it.id)}">
      <img src="${esc(it.thumb)}" alt="${esc(it.prompt.slice(0, 60))}" loading="lazy">
      ${openIconButton(it)}
      ${mediaBadgesHtml(it, { showRatio: true })}
      <div class="tile-acts">
        <a href="${esc(it.original)}" download title="下载原图" aria-label="下载原图">${icons.download}</a>
        <button type="button" data-ref="${esc(it.id)}" title="用它改图" aria-label="用它改图">${icons.image}</button>
      </div>
    </div>`;
  } else if (it.status === 'failed') {
    media = `<div class="work-media failed" data-id="${esc(it.id)}">
      ${mediaBadgesHtml(it, { showRatio: true })}
      <div class="dev"><b>没显影出来</b><span>${esc(it.error || '生成失败')}</span>
        ${it.retryable ? retryButton(it.batchId) : ''}
        <button class="btn sm" type="button" data-dismiss="${esc(it.id)}">${icons.trash}移除</button>
      </div>
    </div>`;
  } else {
    media = `<div class="work-media pending" data-id="${esc(it.id)}">
      ${mediaBadgesHtml(it, { showRatio: true })}
      ${pendingHtml(it, options)}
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

export function batchHtml(b, options) {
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
      <div class="batch-media">${tileHtml(f, options, tileW)}</div>
      <div class="batch-side">
        <div class="batch-prompt" title="${esc(f.prompt)}">${esc(f.prompt)}</div>
        <div class="batch-meta">${metaTags}</div>
        <div class="batch-side-acts">
          <button class="btn sm" type="button" data-reuse="${esc(f.id)}">${icons.redo}复用参数</button>
          ${f.retryable ? retryButton(b.id) : ''}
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
        ${b.items.some((item) => item.retryable) ? retryButton(b.id) : ''}
        ${b.items.some((item) => item.status === 'done') ? downloadButton(b, options.selected) : ''}
        <button class="btn sm ghost" type="button" data-reuse="${esc(f.id)}" title="把这组参数填回创作面板">${icons.redo}复用</button>
      </div>
    </div>
    <div class="batch-grid" data-cols="${cols}" data-shape="${shape}">${b.items.map((item) => tileHtml(item, options)).join('')}</div>
  </article>`;
}

function tileHtml(it, options, width) {
  const ar = it.ratio.replace(':', ' / ');
  const style = width ? `aspect-ratio:${ar};--tile-w:${width}px` : `aspect-ratio:${ar}`;
  if (it.status === 'done') {
    return `<div class="tile" data-id="${esc(it.id)}" style="${style}">
      <img src="${esc(it.thumb)}" alt="${esc(it.prompt.slice(0, 60))}" loading="lazy">
      ${openIconButton(it)}
      ${mediaBadgesHtml(it)}
      ${width ? '' : `<label class="batch-select"><input type="checkbox" data-select-image="${esc(it.id)}"
        aria-label="选中这张原图" ${options.selected.has(it.id) ? 'checked' : ''}>选中</label>`}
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
    ${pendingHtml(it, options)}
  </div>`;
}

function openIconButton(item) {
  return `<button class="work-open" type="button" data-open="${esc(item.id)}" aria-label="查看大图"></button>`;
}

function pendingHtml(item, options) {
  return `<div class="dev"><b>${item.status === 'queued' ? '排队中' : '显影中'}</b>
    <small data-timer="${esc(item.id)}">${options.pendingText(item)}</small>
    <button class="btn sm ghost" type="button" data-cancel="${esc(item.id)}">取消生成</button></div>`;
}

function retryButton(batchId) {
  return `<button class="btn sm" type="button" data-retry-batch="${esc(batchId)}">${icons.redo}重试失败图片</button>`;
}

function downloadButton(batch, selected) {
  const count = batch.items.filter((item) => selected.has(item.id)).length;
  return `<button class="btn sm" type="button" data-download-batch="${esc(batch.id)}" ${count ? '' : 'disabled'}>
    ${downloadLabel(count)}</button>`;
}

export function downloadLabel(count) {
  return count ? `下载选中 (${count})` : '下载选中';
}
