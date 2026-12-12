// 大图查看：创作台（自己的作品）和广场共用
import { api, confirmDialog, copyText, esc, formatTime, icons, login, toast, toastError } from './ui.js';

/**
 * item：作品视图；opts.mine 表示是本人作品（能公开/删除/拿来改图）
 * 回调：onChange(item) 作品变了，onDelete(id)，onUseAsRef(id)，onReuse(item) 复用参数
 */
export function openLightbox(item, opts = {}) {
  const { mine, me } = opts;
  const d = document.createElement('dialog');
  const render = () => {
    d.innerHTML = `
      <div class="lightbox">
        <div class="lb-img">
          <button class="btn icon ghost lb-close" value="close" aria-label="关闭">${icons.x}</button>
          <img src="${esc(item.preview)}" alt="${esc(item.prompt.slice(0, 80))}">
        </div>
        <div class="lb-side">
          <div class="lb-side-body">
            ${item.author ? `<div style="display:flex;align-items:center;gap:10px"><span class="avatar" style="cursor:default">${esc(item.author.slice(0, 1).toUpperCase())}</span><div><b>${esc(item.author)}</b><div style="font-size:12px;color:var(--faint)">${esc(formatTime(item.publishedAt || item.createdAt))}</div></div></div>` : ''}
            <div>
              <div class="sec-title"><b>提示词</b><button class="chip-btn" data-act="copy">${icons.copy}复制</button></div>
              <div class="lb-prompt">${esc(item.prompt)}</div>
            </div>
            <dl class="lb-meta">
              <dt>风格</dt><dd>${esc(item.styleName || '不加风格')}</dd>
              <dt>画幅</dt><dd>${esc(item.ratio)}${item.width ? ` · ${item.width}×${item.height}` : ''}</dd>
              ${mine && item.mode === 'edit' ? '<dt>方式</dt><dd>参考图改图</dd>' : ''}
              ${mine && item.durationMs ? `<dt>耗时</dt><dd>${Math.round(item.durationMs / 1000)} 秒</dd>` : ''}
              ${item.likes || item.remixes ? `<dt>互动</dt><dd>${item.likes} 赞 · ${item.remixes} 次做同款</dd>` : ''}
              ${mine && item.hidden ? '<dt>状态</dt><dd style="color:var(--danger)">已被管理员从广场隐藏</dd>' : ''}
            </dl>
          </div>
          <div class="lb-side-foot">
            ${mine ? `
              <div class="row2">
                <a class="btn" href="${esc(item.original)}" download>${icons.download}下载原图</a>
                <button class="btn" data-act="ref">${icons.image}用它改图</button>
              </div>
              <div class="row2">
                <button class="btn" data-act="public">${item.isPublic ? `${icons.lock}取消公开` : `${icons.globe}公开到广场`}</button>
                <button class="btn" data-act="reuse">${icons.redo}复用参数</button>
              </div>
              <button class="btn ghost danger" data-act="delete">${icons.trash}删除这张</button>
            ` : `
              <div class="row2">
                <button class="btn like ${item.liked ? 'on' : ''}" data-act="like">${icons.heart}<span>${item.likes || ''} 赞</span></button>
                <a class="btn" href="${esc(item.original)}" download>${icons.download}下载</a>
              </div>
              <a class="btn primary" href="/?remix=${encodeURIComponent(item.id)}">${icons.remix}做同款</a>
            `}
          </div>
        </div>
      </div>`;
  };
  render();
  document.body.append(d);
  d.addEventListener('close', () => {
    d.remove();
    if (opts.hashKey && location.hash === `#${opts.hashKey}`) history.replaceState(null, '', location.pathname + location.search);
  });
  d.addEventListener('click', async (e) => {
    if (e.target === d) return d.close();
    const btn = e.target.closest('[data-act],[value=close]');
    if (!btn) return;
    if (btn.value === 'close') return d.close();
    const act = btn.dataset.act;
    try {
      if (act === 'copy') copyText(item.prompt);
      if (act === 'like') {
        if (!me?.user) return login(me);
        const r = await api(`/api/gallery/${item.id}/like`, { method: 'POST' });
        Object.assign(item, { liked: r.liked, likes: r.likes });
        render();
        opts.onChange?.(item);
      }
      if (act === 'public') {
        const next = await api(`/api/generations/${item.id}`, { method: 'PATCH', body: { isPublic: !item.isPublic } });
        Object.assign(item, next);
        toast(item.isPublic ? '已公开到广场' : '已取消公开', 'ok');
        render();
        opts.onChange?.(item);
      }
      if (act === 'ref') {
        d.close();
        opts.onUseAsRef?.(item.id);
      }
      if (act === 'reuse') {
        d.close();
        opts.onReuse?.(item);
      }
      if (act === 'delete') {
        if (!(await confirmDialog({ title: '删除这张图？', message: '删除后找不回来，广场上也会消失。', ok: '删除', danger: true }))) return;
        await api(`/api/generations/${item.id}`, { method: 'DELETE' });
        d.close();
        toast('已删除', 'ok');
        opts.onDelete?.(item.id);
      }
    } catch (err) {
      toastError(err);
    }
  });
  d.showModal();
  if (opts.hashKey) history.replaceState(null, '', `#${opts.hashKey}`);
  return d;
}
