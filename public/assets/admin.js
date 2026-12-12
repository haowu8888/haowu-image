// 后台：概览、生图接口、风格、价格与规则（含文本模型）、作品审核、用户。#分栏 切换
import { $, $$, api, confirmDialog, esc, formatTime, promptDialog, renderTopbar, swatchFor, toast, toastError } from './ui.js';

const view = $('#view');
let me;
const VIEWS = { overview, providers, styles, settings, works, users };

init().catch(toastError);

async function init() {
  me = await api('/api/me');
  renderTopbar(me, '');
  if (me.user?.role !== 'admin') {
    view.innerHTML = '<div class="empty"><b>没有权限</b>后台只对管理员开放。</div>';
    return;
  }
  window.addEventListener('hashchange', route);
  route();
}

function route() {
  const name = location.hash.slice(1) || 'overview';
  const fn = VIEWS[name] || overview;
  for (const a of $$('#adminNav a')) a.classList.toggle('on', a.getAttribute('href') === `#${name}`);
  view.innerHTML = '<div class="muted">加载中…</div>';
  fn().catch((err) => {
    view.innerHTML = `<div class="empty"><b>加载失败</b>${esc(err.message)}</div>`;
  });
}

const sec = (ms) => (ms ? `${(ms / 1000).toFixed(1)} 秒` : '—');

// ---------- 概览 ----------
async function overview() {
  const o = await api('/api/admin/overview');
  const rate = o.images24h + o.failed24h ? Math.round((o.images24h / (o.images24h + o.failed24h)) * 100) : null;
  view.innerHTML = `
    <h2>概览 <small>钱包：${o.walletMode === 'pass' ? 'Haowu 通行证' : '本地（开发模式）'}</small></h2>
    <div class="stats">
      <div class="stat"><span>用户</span><b>${o.users}<small>+${o.newUsers24h} 今日</small></b></div>
      <div class="stat"><span>24 小时出图</span><b>${o.images24h}<small>累计 ${o.images}</small></b></div>
      <div class="stat"><span>24 小时成功率</span><b>${rate === null ? '—' : `${rate}%`}<small>${o.failed24h} 失败</small></b></div>
      <div class="stat"><span>24 小时消耗积分</span><b>${o.points24h}</b></div>
      <div class="stat"><span>平均出图耗时</span><b>${sec(o.avgMs24h)}</b></div>
      <div class="stat"><span>排队 / 生成中</span><b>${o.queued}<small>/ ${o.running}</small></b></div>
      <div class="stat"><span>广场公开作品</span><b>${o.publicImages}</b></div>
      <div class="stat"><span>待补退费</span><b style="${o.pendingRefunds ? 'color:var(--gold)' : ''}">${o.pendingRefunds}</b></div>
    </div>
    <div class="panel"><h3>近 24 小时接口调用</h3>
      ${o.providerStats.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>接口</th><th>模型</th><th class="num">调用</th><th class="num">成功率</th><th class="num">平均耗时</th><th>最近</th></tr></thead><tbody>
        ${o.providerStats.map((s) => `<tr><td>${esc(s.provider)}</td><td>${esc(s.model)}</td><td class="num">${s.total}</td>
          <td class="num"><span class="pill ${s.ok / s.total >= 0.8 ? 'ok' : s.ok / s.total >= 0.4 ? 'warn' : 'bad'}">${Math.round((s.ok / s.total) * 100)}%</span></td>
          <td class="num">${sec(s.avgMs)}</td><td class="muted">${esc(formatTime(s.lastAt))}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="muted">还没有调用记录</div>'}
    </div>`;
}

// ---------- 生图接口 ----------
async function providers() {
  const { items } = await api('/api/admin/providers');
  view.innerHTML = `
    <h2>生图接口 <small>OpenAI 兼容格式；从上到下依次尝试，失败自动换下一个，刚失败的冷却 2 分钟</small></h2>
    <div class="toolbar"><button class="btn primary" id="addProv">添加接口</button></div>
    <div class="prov">${items.map((p, i) => `
      <div class="prov-row" data-id="${p.id}">
        <div class="order"><button data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="上移">▲</button><button data-down="${i}" ${i === items.length - 1 ? 'disabled' : ''} aria-label="下移">▼</button></div>
        <div>
          <div class="nm">${esc(p.name)} ${p.enabled ? '<span class="pill ok">启用</span>' : '<span class="pill">停用</span>'} ${p.supportsEdit ? '<span class="pill">可改图</span>' : ''}
            ${p.cooling.length ? `<span class="pill warn">冷却中：${esc(p.cooling.join(', '))}</span>` : ''}</div>
          <div class="sub">${esc(p.baseUrl)} · 密钥 ${esc(p.apiKey)}</div>
          <div class="sub">模型：${esc(p.models.split(',').join(' → '))}</div>
          <div class="test-out" id="test-${p.id}"></div>
        </div>
        <div class="toolbar">
          <button class="btn sm" data-test="${p.id}">测试连接</button>
          <button class="btn sm" data-edit="${p.id}">编辑</button>
          <button class="btn sm" data-toggle="${p.id}">${p.enabled ? '停用' : '启用'}</button>
          <button class="btn sm danger" data-del="${p.id}">删除</button>
        </div>
      </div>`).join('') || '<div class="empty"><b>还没有接口</b>添加一个 OpenAI 兼容的生图接口（/v1/images/generations），或用 scripts/import-env.js 从 article 配置导入。</div>'}
    </div>`;
  $('#addProv').onclick = () => providerForm();
  view.onclick = async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const d = t.dataset;
    try {
      if (d.test) {
        const out = $(`#test-${d.test}`);
        out.innerHTML = '<span class="muted">测试中…</span>';
        const r = await api(`/api/admin/providers/${d.test}/test`, { method: 'POST' });
        out.innerHTML = r.ok
          ? `<span class="pill ok">连通 ${r.ms}ms</span> ${r.missing.length ? `<span class="pill bad">接口里没有：${esc(r.missing.join(', '))}</span>` : ''} <span class="muted">可用生图模型：${esc(r.models.join(', ') || '（列表里没有）')}</span>`
          : `<span class="pill bad">失败</span> <span class="muted">${esc(r.error)}</span>`;
      }
      if (d.edit) providerForm(items.find((p) => p.id === Number(d.edit)));
      if (d.toggle) {
        const p = items.find((x) => x.id === Number(d.toggle));
        await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body: { enabled: !p.enabled } });
        providers();
      }
      if (d.del) {
        if (!(await confirmDialog({ title: '删除这个接口？', ok: '删除', danger: true }))) return;
        await api(`/api/admin/providers/${d.del}`, { method: 'DELETE' });
        providers();
      }
      if (d.up !== undefined || d.down !== undefined) {
        const ids = items.map((p) => p.id);
        const i = Number(d.up ?? d.down);
        const j = d.up !== undefined ? i - 1 : i + 1;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        await api('/api/admin/providers/order', { method: 'PUT', body: { ids } });
        providers();
      }
    } catch (err) {
      toastError(err);
    }
  };
}

function providerForm(p) {
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(520px,94vw)">
    <h3>${p ? '编辑接口' : '添加接口'}</h3>
    <label class="field"><span>名称</span><input class="input" name="name" value="${esc(p?.name || '')}" required maxlength="40"></label>
    <label class="field"><span>接口地址（一般以 /v1 结尾）</span><input class="input" name="baseUrl" value="${esc(p?.baseUrl || '')}" placeholder="https://example.com/v1" required></label>
    <label class="field"><span>密钥${p ? `（当前 ${esc(p.apiKey)}，留空不改）` : ''}</span><input class="input" name="apiKey" type="password" autocomplete="off" ${p ? '' : 'required'}></label>
    <label class="field"><span>模型（多个用逗号分隔，按顺序尝试）</span><input class="input" name="models" value="${esc(p?.models || '')}" placeholder="gpt-image-2.6-flare,gpt-image-2.6-sunburst" required></label>
    <label class="switch"><span>支持改图（/images/edits，参考图）</span><input type="checkbox" name="supportsEdit" ${p?.supportsEdit !== false ? 'checked' : ''}></label>
    <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" value="yes">保存</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'yes') return;
    e.preventDefault();
    const f = new FormData(form);
    const body = { name: f.get('name'), baseUrl: f.get('baseUrl'), models: f.get('models'), supportsEdit: f.get('supportsEdit') === 'on' };
    if (f.get('apiKey')) body.apiKey = f.get('apiKey');
    try {
      if (p) await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body });
      else await api('/api/admin/providers', { method: 'POST', body });
      d.close();
      toast('已保存', 'ok');
      providers();
    } catch (err) {
      toastError(err);
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
}

// ---------- 风格 ----------
async function styles() {
  const { items } = await api('/api/admin/styles');
  view.innerHTML = `
    <h2>风格 <small>选了风格，会把「风格提示词」接在用户描述后面；封面填一张作品 ID</small></h2>
    <div class="toolbar"><button class="btn primary" id="addStyle">新增风格</button></div>
    <div class="prov">${items.map((s) => `
      <div class="style-row">
        <div class="cv">${s.cover ? `<img src="${esc(s.cover)}" alt="">` : `<i style="background:${swatchFor(s.id)}"></i>`}</div>
        <div>
          <div class="nm" style="font-weight:600">${esc(s.name)} <span class="pill">${esc(s.id)}</span> <span class="pill">排序 ${s.sort}</span> ${s.enabled ? '' : '<span class="pill">已下架</span>'}</div>
          <div class="sub" style="font-size:12px;color:var(--muted)">${esc(s.description)}</div>
          <div class="sub" style="font-size:12px;color:var(--faint);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(s.prompt || '（不追加）')}</div>
        </div>
        <div class="toolbar"><button class="btn sm" data-edit="${esc(s.id)}">编辑</button><button class="btn sm danger" data-del="${esc(s.id)}">删除</button></div>
      </div>`).join('')}</div>`;
  $('#addStyle').onclick = () => styleForm();
  view.onclick = async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    try {
      if (t.dataset.edit) styleForm(items.find((s) => s.id === t.dataset.edit));
      if (t.dataset.del) {
        if (!(await confirmDialog({ title: '删除这个风格？', message: '已生成的作品不受影响。', ok: '删除', danger: true }))) return;
        await api(`/api/admin/styles/${t.dataset.del}`, { method: 'DELETE' });
        styles();
      }
    } catch (err) {
      toastError(err);
    }
  };
}

function styleForm(s) {
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(560px,94vw)">
    <h3>${s ? '编辑风格' : '新增风格'}</h3>
    <div class="form-grid">
      ${s ? '' : '<label class="field"><span>ID（小写字母数字，可留空）</span><input class="input" name="id" maxlength="24"></label>'}
      <label class="field"><span>名称（≤12 字）</span><input class="input" name="name" value="${esc(s?.name || '')}" required maxlength="12"></label>
      <label class="field"><span>排序（小的在前）</span><input class="input" name="sort" type="number" value="${s?.sort ?? 100}"></label>
      <label class="field"><span>封面作品 ID</span><input class="input" name="coverId" value="${esc(s?.coverId || '')}"></label>
    </div>
    <label class="field"><span>一句话说明（≤40 字）</span><input class="input" name="description" value="${esc(s?.description || '')}" maxlength="40"></label>
    <label class="field"><span>风格提示词（接在用户描述后面，英文效果更稳）</span><textarea class="textarea" name="prompt" rows="6" maxlength="2000">${esc(s?.prompt || '')}</textarea></label>
    <label class="switch"><span>上架</span><input type="checkbox" name="enabled" ${s?.enabled !== false ? 'checked' : ''}></label>
    <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" value="yes">保存</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'yes') return;
    e.preventDefault();
    const f = new FormData(form);
    const body = {
      name: f.get('name'), sort: Number(f.get('sort')), coverId: f.get('coverId'), description: f.get('description'),
      prompt: f.get('prompt'), enabled: f.get('enabled') === 'on'
    };
    try {
      if (s) await api(`/api/admin/styles/${s.id}`, { method: 'PUT', body });
      else await api('/api/admin/styles', { method: 'POST', body: { ...body, id: f.get('id') } });
      d.close();
      toast('已保存', 'ok');
      styles();
    } catch (err) {
      toastError(err);
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
}

// ---------- 价格与规则 ----------
async function settings() {
  const s = await api('/api/admin/settings');
  const L = s.limits;
  view.innerHTML = `
    <h2>价格与规则</h2>
    <form class="panel" id="fPricing"><h3>价格（积分 / 张）</h3>
      <div class="form-grid">
        <label class="field"><span>文字生图</span><input class="input" name="text" type="number" min="0" value="${s.pricing.text}"></label>
        <label class="field"><span>参考图改图</span><input class="input" name="edit" type="number" min="0" value="${s.pricing.edit}"></label>
        <label class="field"><span>提示词 AI 优化（每次）</span><input class="input" name="enhance" type="number" min="0" value="${s.pricing.enhance}"></label>
      </div>
      <p class="hint">积分在 Haowu 通行证里卖：通行证后台给应用「image」建积分商品、设新用户赠送。</p>
      <button class="btn primary">保存价格</button>
    </form>
    <form class="panel" id="fLimits"><h3>限额</h3>
      <div class="form-grid">
        <label class="field"><span>全站同时生成数</span><input class="input" name="concurrency" type="number" value="${L.concurrency}"></label>
        <label class="field"><span>每人同时生成数</span><input class="input" name="perUserRunning" type="number" value="${L.perUserRunning}"></label>
        <label class="field"><span>每人排队上限</span><input class="input" name="maxPending" type="number" value="${L.maxPending}"></label>
        <label class="field"><span>一次最多张数</span><input class="input" name="maxBatch" type="number" value="${L.maxBatch}"></label>
        <label class="field"><span>每人每天上限</span><input class="input" name="dailyPerUser" type="number" value="${L.dailyPerUser}"></label>
        <label class="field"><span>每张最多尝试接口数</span><input class="input" name="maxAttempts" type="number" value="${L.maxAttempts}"></label>
      </div>
      <button class="btn primary">保存限额</button>
    </form>
    <form class="panel" id="fRatios"><h3>画幅与尺寸</h3>
      <div class="form-grid">${s.ratios.map((r, i) => `
        <label class="field"><span>画幅</span><input class="input" name="id${i}" value="${esc(r.id)}"></label>
        <label class="field"><span>发给接口的 size</span><input class="input" name="size${i}" value="${esc(r.size)}"></label>`).join('')}
      </div>
      <p class="hint">各家中转支持的尺寸不一样，改了先用小量测试。清空画幅一栏即删除该项。</p>
      <button class="btn primary">保存画幅</button>
    </form>
    <form class="panel" id="fChat"><h3>提示词 AI 优化用的文本模型</h3>
      <div class="form-grid">
        <label class="field"><span>接口地址</span><input class="input" name="baseUrl" value="${esc(s.chat.baseUrl)}" placeholder="https://example.com/v1"></label>
        <label class="field"><span>密钥${s.chat.hasKey ? `（当前 ${esc(s.chat.apiKey)}，留空不改）` : ''}</span><input class="input" name="apiKey" type="password" autocomplete="off"></label>
        <label class="field"><span>模型</span><input class="input" name="model" value="${esc(s.chat.model)}" placeholder="gpt-6.1-sol"></label>
      </div>
      <div class="toolbar"><button class="btn primary">保存</button><button class="btn" type="button" id="chatTest">测试</button><span id="chatOut" class="muted"></span></div>
    </form>
    <form class="panel" id="fSafety"><h3>安全提示词 <small class="muted">接在每张图的提示词最后（来自 article 流水线实测版本），留空则不加</small></h3>
      <textarea class="textarea" name="safety" rows="4">${esc(s.safety)}</textarea>
      <button class="btn primary" style="margin-top:10px">保存</button>
    </form>
    <form class="panel" id="fNotice"><h3>站点公告 <small class="muted">显示在顶栏下面，留空不显示</small></h3>
      <input class="input" name="notice" value="${esc(s.notice)}" maxlength="300">
      <button class="btn primary" style="margin-top:10px">保存</button>
    </form>`;
  const save = async (body) => {
    try {
      await api('/api/admin/settings', { method: 'PUT', body });
      toast('已保存', 'ok');
    } catch (err) {
      toastError(err);
    }
  };
  const fd = (id) => Object.fromEntries(new FormData($(id)));
  const numbers = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)]));
  $('#fPricing').onsubmit = (e) => { e.preventDefault(); save({ pricing: numbers(fd('#fPricing')) }); };
  $('#fLimits').onsubmit = (e) => { e.preventDefault(); save({ limits: numbers(fd('#fLimits')) }); };
  $('#fRatios').onsubmit = (e) => {
    e.preventDefault();
    const f = fd('#fRatios');
    const ratios = s.ratios.map((_, i) => ({ id: f[`id${i}`].trim(), size: f[`size${i}`].trim() })).filter((r) => r.id);
    save({ ratios });
  };
  $('#fChat').onsubmit = (e) => { e.preventDefault(); save({ chat: fd('#fChat') }); };
  $('#chatTest').onclick = async () => {
    $('#chatOut').textContent = '测试中…';
    const r = await api('/api/admin/chat/test', { method: 'POST' }).catch((err) => ({ ok: false, error: err.message }));
    $('#chatOut').innerHTML = r.ok ? `<span class="pill ok">可用 ${r.ms}ms</span> 回复：${esc(r.reply)}` : `<span class="pill bad">失败</span> ${esc(r.error)}`;
  };
  $('#fSafety').onsubmit = (e) => { e.preventDefault(); save(fd('#fSafety')); };
  $('#fNotice').onsubmit = (e) => { e.preventDefault(); save(fd('#fNotice')); };
}

// ---------- 作品审核 ----------
async function works(cursor = 0, filters = { status: '', public: '1', q: '' }) {
  const q = new URLSearchParams({ cursor, ...filters });
  const r = await api(`/api/admin/generations?${q}`);
  const statusPill = { done: '<span class="pill ok">完成</span>', failed: '<span class="pill bad">失败</span>', queued: '<span class="pill warn">排队</span>', running: '<span class="pill warn">生成中</span>' };
  view.innerHTML = `
    <h2>作品审核 <small>隐藏 = 从广场撤下（作者自己还能看到）；精选会出现在广场「精选」和首页</small></h2>
    <form class="toolbar" id="wf">
      <select class="input" name="status" style="min-width:120px">
        ${[['', '全部状态'], ['done', '完成'], ['failed', '失败'], ['queued', '排队'], ['running', '生成中']].map(([v, t]) => `<option value="${v}" ${filters.status === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <label class="switch" style="gap:8px"><span>只看公开</span><input type="checkbox" name="public" ${filters.public === '1' ? 'checked' : ''}></label>
      <input class="input" name="q" value="${esc(filters.q)}" placeholder="作品 ID / 邮箱 / 提示词">
      <button class="btn">筛选</button>
    </form>
    <div class="works">${r.items.map((g) => `
      <div class="work">
        <div class="ph">${g.thumb ? `<a href="${esc(g.preview)}" target="_blank" rel="noopener" style="display:block;width:100%;height:100%"><img src="${esc(g.thumb)}" alt="" loading="lazy"></a>` : esc(g.error || g.status)}</div>
        <div class="bd">
          <div>${statusPill[g.status]} ${g.isPublic ? '<span class="pill">公开</span>' : ''} ${g.hidden ? '<span class="pill bad">已隐藏</span>' : ''} ${g.featured ? '<span class="pill warn">精选</span>' : ''}</div>
          <div class="pr">${esc(g.prompt)}</div>
          <div class="muted">${esc(g.email)} · ${esc(formatTime(g.createdAt))}</div>
          <div class="muted">${esc(g.id)} · ${esc(g.styleName || g.styleId || '无风格')} · ${esc(g.ratio)} · ${g.cost} 积分${g.refunded ? '（已退）' : ''}${g.provider ? ` · ${esc(g.provider)} ${esc(g.model)} ${sec(g.durationMs)}` : ''}</div>
          <details><summary>调用记录（${g.attempts.length}）与最终提示词</summary><pre>${esc(g.attempts.map((a) => `${a.ok ? '✓' : '✗'} ${a.provider} ${a.model} ${a.ms}ms ${a.error}`).join('\n'))}\n\n${esc(g.finalPrompt)}</pre></details>
        </div>
        <div class="acts">
          ${g.status === 'done' ? `<button class="btn sm" data-hide="${g.id}" data-v="${g.hidden ? 0 : 1}">${g.hidden ? '取消隐藏' : '隐藏'}</button>
          <button class="btn sm" data-feat="${g.id}" data-v="${g.featured ? 0 : 1}">${g.featured ? '取消精选' : '精选'}</button>` : ''}
          <button class="btn sm danger" data-del="${g.id}">删除</button>
        </div>
      </div>`).join('') || '<div class="empty" style="grid-column:1/-1"><b>没有作品</b></div>'}
    </div>
    <div class="toolbar">${cursor ? '<button class="btn" id="prev">上一页</button>' : ''}${r.next ? '<button class="btn" id="next">下一页</button>' : ''}</div>`;
  $('#wf').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    works(0, { status: f.get('status'), public: f.get('public') === 'on' ? '1' : '', q: f.get('q') });
  };
  $('#prev')?.addEventListener('click', () => works(Math.max(0, cursor - 60), filters));
  $('#next')?.addEventListener('click', () => works(r.next, filters));
  view.onclick = async (e) => {
    const t = e.target.closest('button[data-hide],button[data-feat],button[data-del]');
    if (!t) return;
    try {
      if (t.dataset.hide) await api(`/api/admin/generations/${t.dataset.hide}`, { method: 'PATCH', body: { hidden: t.dataset.v === '1' } });
      if (t.dataset.feat) await api(`/api/admin/generations/${t.dataset.feat}`, { method: 'PATCH', body: { featured: t.dataset.v === '1' } });
      if (t.dataset.del) {
        if (!(await confirmDialog({ title: '删除这张作品？', message: '图片文件一起删除，排队中的会退费。', ok: '删除', danger: true }))) return;
        await api(`/api/admin/generations/${t.dataset.del}`, { method: 'DELETE' });
      }
      works(cursor, filters);
    } catch (err) {
      toastError(err);
    }
  };
}

// ---------- 用户 ----------
async function users(cursor = 0, q = '') {
  const r = await api(`/api/admin/users?${new URLSearchParams({ cursor, q })}`);
  view.innerHTML = `
    <h2>用户 <small>余额以通行证为准，这里是最近一次同步的缓存</small></h2>
    <form class="toolbar" id="uf"><input class="input" name="q" value="${esc(q)}" placeholder="邮箱 / 昵称"><button class="btn">搜索</button></form>
    <div class="panel table-wrap"><table class="tbl"><thead><tr><th>ID</th><th>邮箱</th><th>昵称</th><th class="num">余额</th><th class="num">作品</th><th>注册</th><th>最近登录</th><th>状态</th><th></th></tr></thead><tbody>
      ${r.items.map((u) => `<tr>
        <td class="muted">${u.id}</td><td>${esc(u.email)} ${u.role === 'admin' ? '<span class="pill warn">管理员</span>' : ''}</td><td>${esc(u.name)}</td>
        <td class="num">${u.balance}</td><td class="num">${u.images}</td><td class="muted">${esc(formatTime(u.createdAt))}</td><td class="muted">${esc(formatTime(u.lastLoginAt))}</td>
        <td>${u.status === 'active' ? '<span class="pill ok">正常</span>' : '<span class="pill bad">停用</span>'}</td>
        <td><div class="toolbar" style="flex-wrap:nowrap"><button class="btn sm" data-grant="${u.id}">赠送</button><button class="btn sm" data-status="${u.id}" data-v="${u.status === 'active' ? 'disabled' : 'active'}">${u.status === 'active' ? '停用' : '启用'}</button></div></td>
      </tr>`).join('')}
    </tbody></table></div>
    <div class="toolbar">${cursor ? '<button class="btn" id="prev">上一页</button>' : ''}${r.next ? '<button class="btn" id="next">下一页</button>' : ''}</div>`;
  $('#uf').onsubmit = (e) => {
    e.preventDefault();
    users(0, new FormData(e.target).get('q'));
  };
  $('#prev')?.addEventListener('click', () => users(Math.max(0, cursor - 50), q));
  $('#next')?.addEventListener('click', () => users(r.next, q));
  view.onclick = async (e) => {
    const t = e.target.closest('button[data-grant],button[data-status]');
    if (!t) return;
    try {
      if (t.dataset.grant) {
        const v = await promptDialog({ title: '赠送积分', label: '积分数', value: '10', type: 'number' });
        if (!v) return;
        const res = await api(`/api/admin/users/${t.dataset.grant}/grant`, { method: 'POST', body: { amount: Number(v) } });
        toast(`已赠送，当前余额 ${res.balance}`, 'ok');
      }
      if (t.dataset.status) await api(`/api/admin/users/${t.dataset.status}`, { method: 'PATCH', body: { status: t.dataset.v } });
      users(cursor, q);
    } catch (err) {
      toastError(err);
    }
  };
}
