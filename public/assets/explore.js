// 广场：公开作品瀑布流，按最新 / 热门 / 精选和风格筛选；#作品ID 直接打开大图
import { $, api, esc, icons, renderTopbar, toastError } from './ui.js';
import { openLightbox } from './lightbox.js';

const state = { me: null, sort: 'new', style: '', items: [], next: null, loading: false };

init().catch(toastError);

async function init() {
  const initialGallery = api('/api/gallery?sort=new').catch((err) => ({ __err: err }));
  state.me = await api('/api/me');
  renderTopbar(state.me, 'explore');
  $('#styleFilter').innerHTML = `<button data-style="" class="on">全部风格</button>`
    + state.me.styles.filter((s) => s.id !== 'none').map((s) => `<button data-style="${esc(s.id)}">${esc(s.name)}</button>`).join('');
  $('#sorts').onclick = (e) => pick(e, 'sort');
  $('#styleFilter').onclick = (e) => pick(e, 'style');
  $('#more').onclick = () => load(true);
  const first = await initialGallery;
  if (first.__err) {
    $('#grid').innerHTML = `<div class="empty"><b>作品加载失败</b>${esc(first.__err.message)}
      <button class="btn sm" type="button" data-retry>重新加载</button></div>`;
  } else {
    state.items = first.items;
    state.next = first.next;
    render(null);
  }
  const id = location.hash.slice(1);
  if (id) openById(id);
  // 滚到底自动加载
  new IntersectionObserver((entries) => {
    if (entries[0].isIntersecting && state.next !== null && !state.loading) load(true);
  }, { rootMargin: '600px' }).observe($('#more').parentElement);
}

function pick(e, key) {
  const b = e.target.closest('button');
  if (!b) return;
  for (const x of e.currentTarget.children) x.classList.toggle('on', x === b);
  state[key] = b.dataset[key];
  load();
}

async function load(more = false) {
  if (more && state.loading) return;
  const request = Symbol();
  state.loading = request;
  $('#more').hidden = true;
  try {
    const q = new URLSearchParams({ sort: state.sort });
    if (state.style) q.set('style', state.style);
    if (more && state.next !== null) q.set('cursor', state.next);
    const r = await api(`/api/gallery?${q}`);
    if (state.loading !== request) return;
    state.items = more ? state.items.concat(r.items) : r.items;
    state.next = r.next;
    render(more ? r.items : null);
  } catch (err) {
    if (state.loading !== request) return;
    if (more) {
      $('#more').hidden = false;
      return toastError(err);
    }
    state.next = null;
    $('#grid').innerHTML = `<div class="empty"><b>作品加载失败</b>${esc(err.message)}
      <button class="btn sm" type="button" data-retry>重新加载</button></div>`;
  } finally {
    if (state.loading === request) state.loading = false;
  }
}

function cardHtml(g) {
  return `<button class="card" data-id="${esc(g.id)}" aria-label="查看作品">
    <img src="${esc(g.thumb)}" alt="${esc(g.prompt.slice(0, 60))}" loading="lazy" style="aspect-ratio:${g.ratio.replace(':', ' / ')}">
    ${g.featured ? `<span class="tag accent star">${icons.star.replace('<svg', '<svg width="11" height="11"')}精选</span>` : ''}
    <div class="cap"><span class="by">${esc(g.author)}</span><span class="lk">${icons.heart}${g.likes}</span></div>
  </button>`;
}

function emptyGallery() {
  if (state.style || state.sort !== 'new') {
    const title = state.sort === 'featured' && !state.style ? '还没有精选作品' : '没有符合条件的作品';
    return `<div class="empty"><b>${title}</b><a class="btn" href="/explore">查看全部最新作品</a></div>`;
  }
  return `<div class="empty"><b>广场还空着</b>创作时开启「公开到广场」，就能在这里展示你的作品。
    <a class="btn primary" href="/">去创作</a></div>`;
}

function render(appended) {
  const grid = $('#grid');
  if (appended) grid.insertAdjacentHTML('beforeend', appended.map(cardHtml).join(''));
  else grid.innerHTML = state.items.map(cardHtml).join('') || emptyGallery();
  $('#more').hidden = state.next === null;
}

$('#grid').addEventListener('click', (e) => {
  if (e.target.closest('[data-retry]')) return load();
  const card = e.target.closest('.card');
  if (card) openById(card.dataset.id);
});

async function openById(id) {
  let item = state.items.find((g) => g.id === id);
  if (!item) {
    try {
      item = await api(`/api/gallery/${encodeURIComponent(id)}`);
    } catch (err) {
      return toastError(err);
    }
  }
  openLightbox(item, {
    me: state.me,
    hashKey: id,
    items: state.items,
    onChange: (it) => {
      const card = $(`.card[data-id="${CSS.escape(it.id)}"] .lk`);
      if (card) card.innerHTML = `${icons.heart}${it.likes}`;
    }
  });
}
