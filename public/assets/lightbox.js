// 大图查看：创作台（自己的作品）和广场共用，支持左右切换、键盘快捷键与点击放大
import { api, confirmDialog, copyText, esc, formatTime, icons, login, toast, toastError } from './ui.js';

/**
 * item：当前作品视图；opts.items 可选作品列表，用于左右切图
 * opts.mine 表示是本人作品（能公开/删除/拿来改图）
 * 回调：onChange(item) 作品变了，onDelete(id)，onUseAsRef(id)，onReuse(item) 复用参数
 */
export function openLightbox(item, opts = {}) {
  const { mine, me } = opts;
  const list = Array.isArray(opts.items) && opts.items.length
    ? [...opts.items]
    : [item];
  let idx = list.findIndex((x) => x.id === item.id);
  if (idx < 0) {
    list.unshift(item);
    idx = 0;
  }
  let zoomed = false;
  const current = () => list[idx];

  const d = document.createElement('dialog');
  const syncHash = () => {
    if (opts.hashKey) history.replaceState(null, '', `#${current().id}`);
  };
  const render = () => {
    const it = current();
    const multi = list.length > 1;
    d.innerHTML = `
      <div class="lightbox">
        <div class="lb-img ${zoomed ? 'zoomed' : ''}">
          <button class="btn icon ghost lb-close" value="close" aria-label="关闭">${icons.x}</button>
          ${multi ? `<div class="lb-counter">${idx + 1} / ${list.length}</div>` : ''}
          ${multi ? `<button class="lb-nav prev" data-act="prev" ${idx === 0 ? 'disabled' : ''} aria-label="上一张（←）" title="上一张（←）">${icons.chevLeft}</button>` : ''}
          ${multi ? `<button class="lb-nav next" data-act="next" ${idx === list.length - 1 ? 'disabled' : ''} aria-label="下一张（→）" title="下一张（→）">${icons.chevRight}</button>` : ''}
          <img src="${esc(it.preview)}" alt="${esc(it.prompt.slice(0, 80))}" data-act="zoom" title="${zoomed ? '点击还原' : '点击查看细节'}">
        </div>
        <div class="lb-side">
          <div class="lb-side-body">
            ${it.author ? `<div style="display:flex;align-items:center;gap:10px"><span class="avatar" style="cursor:default">${esc(it.author.slice(0, 1).toUpperCase())}</span><div><b>${esc(it.author)}</b><div style="font-size:12px;color:var(--faint)">${esc(formatTime(it.publishedAt || it.createdAt))}</div></div></div>` : ''}
            <div>
              <div class="sec-title"><b>提示词</b><button class="chip-btn" data-act="copy">${icons.copy}复制</button></div>
              <div class="lb-prompt">${esc(it.prompt)}</div>
            </div>
            <dl class="lb-meta">
              <dt>风格</dt><dd>${esc(it.styleName || '不加风格')}</dd>
              <dt>画幅</dt><dd>${esc(it.ratio)}${it.width ? ` · ${it.width}×${it.height}` : ''}</dd>
              ${mine && it.mode === 'edit' ? '<dt>方式</dt><dd>参考图改图</dd>' : ''}
              ${mine && it.durationMs ? `<dt>耗时</dt><dd>${Math.round(it.durationMs / 1000)} 秒</dd>` : ''}
              ${it.likes || it.remixes ? `<dt>互动</dt><dd>${it.likes} 赞 · ${it.remixes} 次做同款</dd>` : ''}
              ${mine && it.hidden ? '<dt>状态</dt><dd style="color:var(--danger)">已被管理员从广场隐藏</dd>' : ''}
            </dl>
          </div>
          <div class="lb-side-foot">
            ${mine ? `
              <div class="row2">
                <a class="btn" href="${esc(it.original)}" download>${icons.download}下载原图</a>
                <button class="btn" data-act="ref">${icons.image}用它改图</button>
              </div>
              <div class="row2">
                <button class="btn" data-act="public">${it.isPublic ? `${icons.lock}取消公开` : `${icons.globe}公开到广场`}</button>
                <button class="btn" data-act="reuse">${icons.redo}复用参数</button>
              </div>
              <button class="btn ghost danger" data-act="delete">${icons.trash}删除这张</button>
            ` : `
              <div class="row2">
                <button class="btn like ${it.liked ? 'on' : ''}" data-act="like">${icons.heart}<span>${it.likes || ''} 赞</span></button>
                <a class="btn" href="${esc(it.original)}" download>${icons.download}下载</a>
              </div>
              <a class="btn primary" href="/?remix=${encodeURIComponent(it.id)}">${icons.remix}做同款</a>
            `}
          </div>
        </div>
      </div>`;
  };

  const step = (delta) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    idx = nextIdx;
    zoomed = false;
    render();
    syncHash();
  };

  const onKeyDown = (e) => {
    if (!d.open) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      step(1);
    }
  };

  render();
  document.body.append(d);
  window.addEventListener('keydown', onKeyDown);
  d.addEventListener('close', () => {
    window.removeEventListener('keydown', onKeyDown);
    d.remove();
    if (opts.hashKey && location.hash === `#${current()?.id}`) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  });
  d.addEventListener('click', async (e) => {
    if (e.target === d) return d.close();
    const btn = e.target.closest('[data-act],[value=close]');
    if (!btn) return;
    if (btn.value === 'close') return d.close();
    const act = btn.dataset.act;
    const it = current();
    try {
      if (act === 'prev') return step(-1);
      if (act === 'next') return step(1);
      if (act === 'zoom') {
        zoomed = !zoomed;
        const box = d.querySelector('.lb-img');
        if (box) box.classList.toggle('zoomed', zoomed);
        btn.title = zoomed ? '点击还原' : '点击查看细节';
        return;
      }
      if (act === 'copy') copyText(it.prompt);
      if (act === 'like') {
        if (!me?.user) return login(me);
        const r = await api(`/api/gallery/${it.id}/like`, { method: 'POST' });
        Object.assign(it, { liked: r.liked, likes: r.likes });
        render();
        opts.onChange?.(it);
      }
      if (act === 'public') {
        const prevPublic = it.isPublic;
        const next = await api(`/api/generations/${it.id}`, { method: 'PATCH', body: { isPublic: !it.isPublic } });
        Object.assign(it, next);
        toast(it.isPublic ? '已公开到广场' : '已取消公开', 'ok');
        render();
        opts.onChange?.(it, prevPublic);
      }
      if (act === 'ref') {
        d.close();
        opts.onUseAsRef?.(it.id);
      }
      if (act === 'reuse') {
        d.close();
        opts.onReuse?.(it);
      }
      if (act === 'delete') {
        if (!(await confirmDialog({ title: '删除这张图？', message: '删除后找不回来，广场上也会消失。', ok: '删除', danger: true }))) return;
        const deletedId = it.id;
        await api(`/api/generations/${deletedId}`, { method: 'DELETE' });
        toast('已删除', 'ok');
        list.splice(idx, 1);
        opts.onDelete?.(deletedId);
        if (!list.length) return d.close();
        idx = Math.min(idx, list.length - 1);
        zoomed = false;
        render();
        syncHash();
      }
    } catch (err) {
      toastError(err);
    }
  });
  d.showModal();
  syncHash();
  return d;
}
