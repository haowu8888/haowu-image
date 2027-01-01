import { logs } from './admin-logs.js';
import { providers } from './admin-providers.js';
import { refunds } from './admin-refunds.js';
import { $, $$, api, confirmDialog, copyText, esc, formatTime, promptDialog, renderTopbar, styleArt, toast, toastError } from './ui.js';

const view = $('#view');
const VIEWS = { overview, providers, logs, styles, settings, works, users, refunds };
init().catch(toastError);

async function init() {
  const me = await api('/api/me');
  renderTopbar(me, '');
  if (me.user?.role !== 'admin') {
    view.innerHTML = '<div class="empty"><b>没有权限</b>后台只对管理员开放。</div>';
    return;
  }
  window.addEventListener('hashchange', route);
  route();
}

function route() {
  const name = location.hash.slice(1).split('?')[0] || 'overview';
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
      <div class="stat"><span>24 小时网关成功</span><b>${o.gateway24h}<small>${o.gatewayFailed24h} 失败</small></b></div>
      <div class="stat"><a href="#refunds"><span>待处理积分</span><b style="${o.pendingRefunds ? 'color:var(--gold)' : ''}">${o.pendingRefunds}</b></a></div>
    </div>
    <div class="panel"><div class="panel-head"><h3>近 24 小时接口调用</h3><a href="#logs">查看调用记录 →</a></div>
      ${o.providerStats.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>接口</th><th>模型</th><th class="num">调用</th><th class="num">成功率</th><th class="num">平均耗时</th><th>最近</th><th>最近报错</th></tr></thead><tbody>
        ${o.providerStats.map((s) => `<tr><td>${esc(s.provider)}</td><td>${esc(s.model)}</td><td class="num">${s.total}</td>
          <td class="num"><span class="pill ${s.ok / s.total >= 0.8 ? 'ok' : s.ok / s.total >= 0.4 ? 'warn' : 'bad'}">${Math.round((s.ok / s.total) * 100)}%</span></td>
          <td class="num">${sec(s.avgMs)}</td><td class="muted">${esc(formatTime(s.lastAt))}</td><td class="err-cell">${esc(s.lastError || '—')}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="muted">还没有调用记录</div>'}
    </div>`;
}

// ---------- 风格 ----------
async function styles() {
  const { items } = await api('/api/admin/styles');
  view.innerHTML = `
    <h2>风格 <small>可指定一张公开作品作封面。留空时优先展示同风格精选，其次展示内置示例。</small></h2>
    <div class="toolbar"><button class="btn primary" id="addStyle">新增风格</button></div>
    <div class="prov">${items.map((s) => `
      <div class="style-row">
        <div class="cv">${styleArt(s)}</div>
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
      <label class="field"><span>公开作品 ID（可留空）</span><input class="input" name="coverId" value="${esc(s?.coverId || '')}"></label>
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
  const [s, gwKeys] = await Promise.all([api('/api/admin/settings'), api('/api/admin/gateway-keys')]);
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
        <label class="field"><span>每张最多尝试次数（含切换模型）</span><input class="input" name="maxAttempts" type="number" value="${L.maxAttempts}"></label>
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
    <div class="panel" id="pGateway">
      <div class="panel-head">
        <h3>统一生图网关（多密钥管理）</h3>
        <div class="toolbar">
          <button class="btn sm" type="button" id="gwCopyBase">复制接口地址</button>
          <button class="btn sm primary" type="button" id="gwAddKey">创建新密钥</button>
        </div>
      </div>
      <p class="hint" style="margin-top:0">接口地址：<code>${esc(`${location.origin}/v1`)}</code> · 支持 <code>POST /v1/images/generations</code>、<code>POST /v1/images/edits</code> 与 <code>GET /v1/models</code>，请求头带 <code>Authorization: Bearer &lt;密钥&gt;</code>，<code>model</code> 填 <code>auto</code> 走全接口轮换。</p>
      <div id="gwNewKeyBox" hidden></div>
      ${gwKeys.items.length ? `<div class="table-wrap"><table class="tbl">
        <thead><tr><th>项目 / 名称</th><th>密钥</th><th class="num">限流(/分)</th><th class="num">总调用</th><th class="num">成功</th><th class="num">失败</th><th>最近使用</th><th>状态</th><th></th></tr></thead>
        <tbody>${gwKeys.items.map((k) => `<tr>
          <td><b>${esc(k.name)}</b></td>
          <td><code>${esc(k.keyPreview)}</code></td>
          <td class="num">${k.rpmLimit || '不限'}</td>
          <td class="num">${k.totalCalls}</td>
          <td class="num num-ok">${k.okCalls}</td>
          <td class="num ${k.failedCalls ? 'num-bad' : ''}">${k.failedCalls}</td>
          <td class="muted">${k.lastUsedAt ? esc(formatTime(k.lastUsedAt)) : '—'}</td>
          <td>${k.enabled ? '<span class="pill ok">启用</span>' : '<span class="pill">停用</span>'}</td>
          <td><div class="toolbar" style="flex-wrap:nowrap">
            <button class="btn sm" type="button" data-gw-edit="${k.id}">编辑</button>
            <button class="btn sm" type="button" data-gw-toggle="${k.id}" data-v="${k.enabled ? 0 : 1}">${k.enabled ? '停用' : '启用'}</button>
            <button class="btn sm danger" type="button" data-gw-del="${k.id}">删除</button>
          </div></td>
        </tr>`).join('')}</tbody>
      </table></div>` : '<div class="muted" style="padding:8px 0">还没有创建项目密钥，点击右上角「创建新密钥」为各调用方分配独立密钥与限流。</div>'}
      ${(gwKeys.envConfigured || s.gateway?.hasKey) ? `<div class="toolbar" style="margin-top:12px">
        ${gwKeys.envConfigured ? '<span class="pill">已兼容环境变量 GATEWAY_API_KEYS</span>' : ''}
        ${s.gateway?.hasKey ? `<span class="pill">旧版主密钥：${esc(s.gateway.apiKey)}</span><button class="btn sm danger" type="button" id="gwClear">清空旧版主密钥</button>` : ''}
      </div>` : ''}
    </div>
    <form class="panel" id="fLogs"><h3>日志保留与定期清理 <small class="muted">每天自动清理超过保留天数的上游调用记录（attempts）与网关日志（gateway_logs）</small></h3>
      <div class="form-grid">
        <label class="field"><span>保留天数（0 表示不自动清理）</span><input class="input" name="logRetentionDays" type="number" min="0" max="3650" value="${s.logRetentionDays ?? 90}"></label>
      </div>
      <div class="toolbar" style="margin-top:10px">
        <button class="btn primary">保存保留天数</button>
        <button class="btn" type="button" id="logsCleanNow">立即清理过期日志</button>
      </div>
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
  $('#gwCopyBase').onclick = () => copyText(`${location.origin}/v1`);
  $('#gwAddKey').onclick = () => gatewayKeyForm(null, (created) => {
    settings().then(() => {
      const box = $('#gwNewKeyBox');
      if (!box) return;
      box.hidden = false;
      box.innerHTML = `<div class="key-once">
        <div><b>新密钥「${esc(created.name)}」已创建</b><span class="muted">请立即复制保存，刷新或离开页面后将无法再次查看完整密钥。</span></div>
        <div class="toolbar"><code>${esc(created.apiKey)}</code><button class="btn sm primary" type="button" id="gwCopyCreated">复制密钥</button></div>
      </div>`;
      $('#gwCopyCreated').onclick = () => copyText(created.apiKey);
    });
  });
  $('#pGateway').onclick = async (e) => {
    const t = e.target.closest('button[data-gw-edit],button[data-gw-toggle],button[data-gw-del]');
    if (!t) return;
    try {
      if (t.dataset.gwEdit) {
        const k = gwKeys.items.find((item) => item.id === Number(t.dataset.gwEdit));
        gatewayKeyForm(k, () => settings());
      } else if (t.dataset.gwToggle) {
        await api(`/api/admin/gateway-keys/${t.dataset.gwToggle}`, { method: 'PATCH', body: { enabled: t.dataset.v === '1' } });
        settings();
      } else if (t.dataset.gwDel) {
        if (!(await confirmDialog({ title: '删除这个网关密钥？', message: '使用该密钥的调用方将立即失去访问权限。', ok: '删除', danger: true }))) return;
        await api(`/api/admin/gateway-keys/${t.dataset.gwDel}`, { method: 'DELETE' });
        toast('已删除', 'ok');
        settings();
      }
    } catch (err) {
      toastError(err);
    }
  };
  $('#gwClear')?.addEventListener('click', async () => {
    await save({ gateway: { clearKey: true } });
    settings();
  });
  $('#fLogs').onsubmit = (e) => {
    e.preventDefault();
    save({ logRetentionDays: Number(fd('#fLogs').logRetentionDays) });
  };
  $('#logsCleanNow').onclick = async () => {
    const days = Number(fd('#fLogs').logRetentionDays);
    if (!Number.isInteger(days) || days < 1) return toast('请先填写 1–3650 的保留天数', 'err');
    if (!(await confirmDialog({ title: `立即清理 ${days} 天前的调用日志？`, message: '将永久删除超过该天数的 attempts 与 gateway_logs 记录。', ok: '立即清理', danger: true }))) return;
    try {
      const r = await api('/api/admin/logs/cleanup', { method: 'POST', body: { days } });
      toast(`清理完成：上游调用 ${r.deletedAttempts} 条，网关日志 ${r.deletedGatewayLogs} 条`, 'ok');
    } catch (err) {
      toastError(err);
    }
  };
  $('#fSafety').onsubmit = (e) => { e.preventDefault(); save(fd('#fSafety')); };
  $('#fNotice').onsubmit = (e) => { e.preventDefault(); save(fd('#fNotice')); };
}

function gatewayKeyForm(k, onDone) {
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal">
    <h3>${k ? '编辑网关密钥' : '创建网关密钥'}</h3>
    <label class="field"><span>名称 / 项目（≤40 字）</span><input class="input" name="name" value="${esc(k?.name || '')}" placeholder="如：article 流水线" required maxlength="40"></label>
    <label class="field"><span>每分钟限流（次/分钟，0 表示不限）</span><input class="input" name="rpmLimit" type="number" min="0" max="6000" value="${k?.rpmLimit ?? 0}"></label>
    <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" value="yes">${k ? '保存' : '创建'}</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'yes') return;
    e.preventDefault();
    const f = new FormData(form);
    const body = { name: f.get('name'), rpmLimit: Number(f.get('rpmLimit') || 0) };
    try {
      const res = k
        ? await api(`/api/admin/gateway-keys/${k.id}`, { method: 'PATCH', body })
        : await api('/api/admin/gateway-keys', { method: 'POST', body });
      d.close();
      toast(k ? '已保存' : '已创建密钥', 'ok');
      onDone?.(res);
    } catch (err) {
      toastError(err);
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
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
