import { $, api, esc, icons, login } from './ui.js';

const SAMPLES = [
  { styleId: 'cinematic', title: '山谷的第一束光', prompt: '清晨，金色阳光穿透低垂的云层，一条小路蜿蜒穿过青苔覆盖的山谷，远处雾气缭绕' },
  { styleId: 'cyberpunk', title: '东京雨夜', prompt: '雨后的东京街头，撑伞的人走过斑马线，蓝绿色和洋红色的霓虹招牌倒映在积水里，低机位' },
  { styleId: 'watercolor', title: '乘风出海', prompt: '海边的清早，两艘木船扬起白帆，浅蓝海面映着云影和粼粼日光，轻盈的笔触，保留纸张纹理' }
];

function examples(me) {
  const cards = SAMPLES.map(({ styleId, title }, index) => {
    const style = me.styles.find((s) => s.id === styleId);
    return `<button class="example" type="button" data-sample="${index}">
      <img src="/assets/covers/${styleId}.webp" alt="">
      <span class="example-info"><small>${esc(style?.name || '示例')}</small><strong>${title}</strong></span>
      <span class="example-arrow" aria-hidden="true">↗</span></button>`;
  });
  return `<section class="examples">
    <div class="example-head"><h2>试试这些灵感</h2><span>点击填入描述和风格</span></div>
    <div class="example-grid">${cards.join('')}</div>
  </section>`;
}

export function sampleFor(button) {
  return SAMPLES[Number(button.dataset.sample)];
}

export function emptyStudio(me) {
  return `<div class="feed-head"><h1>我的作品</h1></div>
    <div class="empty studio-empty"><b>从第一张作品开始</b>写下画面描述，或选一个示例。生成的图片会保存在这里。</div>
    ${examples(me)}`;
}

function galleryCard(g) {
  return `<a class="card" href="/explore#${esc(g.id)}"><img src="${esc(g.thumb)}" alt="${esc(g.prompt.slice(0, 60))}"
    loading="lazy" style="aspect-ratio:${g.ratio.replace(':', ' / ')}">
    <div class="cap"><span class="by">${esc(g.author)}</span></div></a>`;
}

async function loadHighlights() {
  const gallery = $('#guestGallery');
  gallery.innerHTML = '<div class="empty">正在加载公开作品…</div>';
  try {
    const { items } = await api('/api/gallery?sort=home');
    gallery.innerHTML = items.map(galleryCard).join('') ||
      '<div class="empty studio-empty"><b>广场还空着</b>生成后选择「公开到广场」，就能在这里展示你的作品。</div>';
  } catch (error) {
    gallery.innerHTML = `<div class="empty"><b>公开作品加载失败</b>${esc(error.message)}
      <button class="btn sm" type="button">重新加载</button></div>`;
    $('button', gallery).onclick = loadHighlights;
  }
}

export function renderGuest(me) {
  $('#feed').innerHTML = `<div class="hero">
    <h1>写一句话，<br>把它<em>显影</em>成画面。</h1>
    <p>写下想象中的场景，挑一种风格。也可以上传参考图，告诉我你想改哪里。</p>
    <div class="row"><button class="btn primary go" id="heroLogin">${icons.sparkle}登录开始创作</button>
      <a class="btn go" href="/explore">去广场看看</a></div></div>
    ${examples(me)}
    <section class="highlights"><h2>大家在画什么</h2><div class="masonry" id="guestGallery"></div></section>`;
  $('#heroLogin').onclick = () => login(me);
  return loadHighlights();
}
