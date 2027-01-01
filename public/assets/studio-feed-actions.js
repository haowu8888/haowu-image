import { $, api, confirmDialog, setBalance, toast, toastError } from './ui.js';
import { openLightbox } from './lightbox.js';
import { saveViewMode } from './studio-feed-view.js';
import { sampleFor } from './studio-welcome.js';

const SEARCH_DELAY_MS = 260;

export function bindFeedControls(feed) {
  const element = $('#feed');
  element.addEventListener('click', (event) => {
    const sample = event.target.closest('[data-sample]');
    if (sample) return feed.onSample(sampleFor(sample));
    handleFeedClick(feed, event).catch(toastError);
  });
  element.addEventListener('input', (event) => {
    if (event.target.id === 'feedSearch') {
      feed.query = event.target.value;
      feed.syncSearchClear();
      clearTimeout(feed.searchTimer);
      feed.searchTimer = setTimeout(() => feed.loadMine().catch(toastError), SEARCH_DELAY_MS);
    }
  });
  element.addEventListener('change', (event) => {
    if (event.target.id === 'feedStyle') {
      feed.styleFilter = event.target.value;
      feed.loadMine(false).catch(toastError);
    } else if (event.target.id === 'feedMode') {
      feed.modeFilter = event.target.value;
      feed.loadMine(false).catch(toastError);
    } else if (event.target.matches('[data-select-image]')) {
      feed.selectImage(event.target);
    }
  });
}

function openFeedItem(feed, id) {
  const item = feed.items.find((i) => i.id === id);
  if (!item) return;
  const doneItems = feed.items.filter((i) => i.status === 'done');
  openLightbox(item, {
    mine: true,
    me: feed.me,
    items: doneItems,
    onChange: (it, prevPublic) => {
      if (prevPublic !== undefined && prevPublic !== it.isPublic) {
        feed.counts.public = Math.max(0, feed.counts.public + (it.isPublic ? 1 : -1));
      }
      feed.replaceTile(it);
    },
    onDelete: (gid) => feed.removeItem(gid),
    onUseAsRef: feed.useAsRef,
    onReuse: feed.reuse
  });
}

function handleFilters(feed, target) {
  if (target.closest('#feedSearchClear')) {
    feed.query = '';
    const input = $('#feedSearch');
    input.value = '';
    input.focus();
    feed.syncSearchClear();
    return feed.loadMine();
  }
  if (target.closest('[data-reset-filters]')) {
    feed.filter = 'all';
    feed.query = '';
    feed.styleFilter = '';
    feed.modeFilter = '';
    feed.shellRendered = false;
    return feed.loadMine();
  }
  const view = target.closest('[data-view]')?.dataset.view;
  if (view) {
    if (view !== feed.viewMode) {
      feed.viewMode = view;
      saveViewMode(view);
      feed.renderFeed();
    }
    return true;
  }
  const filter = target.closest('[data-filter]')?.dataset.filter;
  if (filter) {
    if (filter !== feed.filter) {
      feed.filter = filter;
      feed.updateHeaderStats();
      return feed.loadMine();
    }
    return true;
  }
}

async function clearFailed(feed) {
  if (!(await confirmDialog({
    title: `清理全部 ${feed.counts.failed} 条失败记录？`,
    message: '待核对和待退的积分仍会自动处理。',
    ok: '全部清理',
    danger: true
  }))) return;
  const r = await api('/api/generations/failed', { method: 'DELETE' });
  toast(`已清理 ${r.removed} 条失败记录`, 'ok');
  await feed.loadMine();
}

async function remove(feed, id, cancel) {
  if (cancel && !(await confirmDialog({
    title: '取消这张图的生成？', message: '已扣积分会原路退回。', ok: '取消生成', danger: true
  }))) return;
  const url = `/api/generations/${encodeURIComponent(id)}`;
  const result = cancel ? await api(`${url}/cancel`, { method: 'POST' }) : await api(url, { method: 'DELETE' });
  setBalance(result.balance);
  feed.removeItem(id);
}

async function retry(feed, batchId) {
  if (feed.retrying.has(batchId)) return;
  feed.retrying.add(batchId);
  const url = `/api/generations/batch/${encodeURIComponent(batchId)}/retry`;
  try {
    const quote = await api(url);
    const expired = quote.expiredRefCount
      ? `有 ${quote.expiredRefCount} 张参考图已过期。${quote.mode === 'text' ? '本次将改为文字生图。' : '本次将使用仍有效的参考图。'}`
      : '';
    if (!(await confirmDialog({
      title: `重试 ${quote.ids.length} 张失败作品？`,
      message: `本次需要 ${quote.total} 积分。新作品仅自己可见。${expired}`,
      ok: '确认重试'
    }))) return;
    const result = await api(url, { method: 'POST', body: quote });
    setBalance(result.balance);
    for (const id of quote.ids) feed.pending.delete(id);
    for (const item of result.items) feed.pending.set(item.id, { queuePos: 0 });
    feed.poll();
    await feed.loadMine();
    toast(`已提交 ${result.items.length} 张重试作品`, 'ok');
  } finally {
    feed.retrying.delete(batchId);
  }
}

async function download(feed, button) {
  const batchId = button.dataset.downloadBatch;
  const ids = feed.items.filter((item) => item.batchId === batchId && feed.selected.has(item.id)).map((item) => item.id);
  if (!ids.length) return;
  button.disabled = true;
  try {
    const q = new URLSearchParams({ ids: ids.join(',') });
    const zip = await api(`/api/generations/batch/${encodeURIComponent(batchId)}/download?${q}`, { format: 'blob' });
    const url = URL.createObjectURL(zip);
    const link = document.createElement('a');
    link.href = url;
    link.download = `xianying-${batchId}.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } finally {
    button.disabled = false;
  }
}

async function handleFeedClick(feed, event) {
  const { target } = event;
  const filters = handleFilters(feed, target);
  if (filters) return filters;
  if (target.closest('#clearFailed')) return clearFailed(feed);
  const retryBatch = target.closest('[data-retry-batch]');
  if (retryBatch) return retry(feed, retryBatch.dataset.retryBatch);
  const downloadBatch = target.closest('[data-download-batch]');
  if (downloadBatch) return download(feed, downloadBatch);
  if (target.closest('[data-select-image], .batch-select, a[download]')) return;
  const cancel = target.closest('[data-cancel]');
  if (cancel) return remove(feed, cancel.dataset.cancel, true);
  const dismiss = target.closest('[data-dismiss]');
  if (dismiss) return remove(feed, dismiss.dataset.dismiss, false);
  const open = target.closest('[data-open]');
  if (open) return openFeedItem(feed, open.dataset.open);
  const reuse = target.closest('[data-reuse]');
  if (reuse) return feed.reuse(feed.items.find((item) => item.id === reuse.dataset.reuse));
  const ref = target.closest('[data-ref]');
  if (ref) return feed.useAsRef(ref.dataset.ref);
}
