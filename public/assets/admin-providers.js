import { $, api, confirmDialog, esc, toast, toastError } from './ui.js';

const view = $('#view');
const PROTOCOL_LABEL = {
  auto: '自动适配',
  images: '标准 /images',
  chat: 'Chat / CLIProxyAPI'
};
const TEST_SIZES = ['1024x1024', '1536x2048', '2048x1536', '1152x2048', '2048x1152', '2048x2048'];
const DEFAULT_TEST_PROMPT = '一只坐在阳光窗台上的橘猫，温暖简约插画风格';

const formatBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export async function providers() {
  const { items } = await api('/api/admin/providers');
  view.innerHTML = `
    <h2>生图接口 <small>文生图和改图分别按列表逐张轮换。支持标准 OpenAI /images 与 CLIProxyAPI /chat/completions。</small></h2>
    <div class="toolbar"><button class="btn primary" id="addProv">添加接口</button></div>
    <div class="prov">${items.map((p, i) => `
      <div class="prov-row" data-id="${p.id}">
        <div class="order"><button data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="上移">▲</button><button data-down="${i}" ${i === items.length - 1 ? 'disabled' : ''} aria-label="下移">▼</button></div>
        <div>
          <div class="nm">${esc(p.name)} ${p.enabled ? '<span class="pill ok">启用</span>' : '<span class="pill">停用</span>'}
            <span class="pill">${esc(PROTOCOL_LABEL[p.protocol] || p.protocol)}</span>
            ${p.supportsEdit ? '<span class="pill">可改图</span>' : ''}
            ${p.cooling.length ? `<span class="pill warn">冷却中：${esc(p.cooling.join(', '))}</span>` : ''}</div>
          <div class="sub">${esc(p.baseUrl)} · 密钥 ${esc(p.apiKey)}</div>
          <div class="sub">模型：${esc(p.models.split(',').join('、'))}</div>
          <div class="test-out" id="test-${p.id}"></div>
        </div>
        <div class="toolbar">
          <button class="btn sm" data-test="${p.id}">测试连接</button>
          <button class="btn sm" data-test-gen="${p.id}">测试生图</button>
          <button class="btn sm" data-edit="${p.id}">编辑</button>
          <button class="btn sm" data-toggle="${p.id}">${p.enabled ? '停用' : '启用'}</button>
          <button class="btn sm danger" data-del="${p.id}">删除</button>
        </div>
      </div>`).join('') || '<div class="empty"><b>还没有接口</b>添加一个 OpenAI 兼容或 CLIProxyAPI 生图接口，或用 scripts/import-env.js 从 article 配置导入。</div>'}
    </div>`;
  $('#addProv').onclick = () => providerForm();
  view.onclick = (event) => handleProviderAction(event, items).catch(toastError);
}

async function handleProviderAction(event, items) {
  const button = event.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if (d.test) return testProvider(d.test);
  if (d.testGen) return testGenerateDialog(items.find((p) => p.id === Number(d.testGen)));
  if (d.edit) return providerForm(items.find((p) => p.id === Number(d.edit)));
  if (d.toggle) {
    const p = items.find((item) => item.id === Number(d.toggle));
    await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body: { enabled: !p.enabled } });
  } else if (d.del) {
    if (!(await confirmDialog({ title: '删除这个接口？', ok: '删除', danger: true }))) return;
    await api(`/api/admin/providers/${d.del}`, { method: 'DELETE' });
  } else if (d.up !== undefined || d.down !== undefined) {
    const ids = items.map((p) => p.id);
    const i = Number(d.up ?? d.down);
    const j = d.up !== undefined ? i - 1 : i + 1;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await api('/api/admin/providers/order', { method: 'PUT', body: { ids } });
  } else return;
  await providers();
}

async function testProvider(id) {
  const out = $(`#test-${id}`);
  out.innerHTML = '<span class="muted">测试连接中…</span>';
  const r = await api(`/api/admin/providers/${id}/test`, { method: 'POST' });
  const cpaHint = r.detected
    ? `<span class="pill warn">检测到 ${esc(r.detected)}${r.protocol === 'images' ? '（建议改协议为 Chat / 自动适配）' : ''}</span> `
    : '';
  out.innerHTML = r.ok
    ? `<span class="pill ok">连通 ${r.ms}ms</span> ${cpaHint}${r.missing.length ? `<span class="pill bad">接口里没有：${esc(r.missing.join(', '))}</span> ` : ''}<span class="muted">可用生图模型：${esc(r.models.join(', ') || '（列表里没有）')}</span>`
    : `<span class="pill bad">失败</span> <span class="muted">${esc(r.error)}</span>`;
}

function testGenerateDialog(p) {
  if (!p) return;
  const models = p.models.split(',').map((s) => s.trim()).filter(Boolean);
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(560px,94vw)">
    <h3>测试生图 · ${esc(p.name)}</h3>
    <div class="form-grid">
      <label class="field"><span>模型</span><select class="input" name="model">${models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}</select></label>
      <label class="field"><span>尺寸（size）</span><select class="input" name="size">${TEST_SIZES.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label>
    </div>
    <label class="field"><span>测试提示词</span><textarea class="textarea" name="prompt" rows="3" maxlength="1000">${esc(DEFAULT_TEST_PROMPT)}</textarea></label>
    <div class="hint">会真实调用一次接口出图（不会写入作品库，结果会记入「调用记录」）。当前协议：<b>${esc(PROTOCOL_LABEL[p.protocol] || p.protocol)}</b></div>
    <div id="tgOut"></div>
    <div class="acts"><button class="btn ghost" value="close" formnovalidate>关闭</button><button class="btn primary" id="tgRun" value="run">开始生图</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  const out = $('#tgOut', d);
  const runBtn = $('#tgRun', d);
  let timer = null;

  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'run') return;
    e.preventDefault();
    const f = new FormData(form);
    const started = Date.now();
    runBtn.disabled = true;
    const tick = () => {
      runBtn.textContent = `生图中 ${((Date.now() - started) / 1000).toFixed(1)}s…`;
    };
    tick();
    timer = setInterval(tick, 200);
    out.innerHTML = '<div class="test-gen-result"><span class="muted">正在请求上游接口出图，请稍候…</span></div>';
    try {
      const r = await api(`/api/admin/providers/${p.id}/test-generate`, {
        method: 'POST',
        body: { model: f.get('model'), size: f.get('size'), prompt: f.get('prompt') }
      });
      const rowOut = $(`#test-${p.id}`);
      if (r.ok) {
        const protoText = PROTOCOL_LABEL[r.protocol] || r.protocol;
        out.innerHTML = `<div class="test-gen-result">
          <div><span class="pill ok">生图成功 ${(r.ms / 1000).toFixed(1)}s</span> <span class="pill">${esc(protoText)}</span> <span class="muted">${esc(r.model)} · ${r.width}×${r.height} ${esc(r.format)} · ${formatBytes(r.bytes)}</span></div>
          <img class="test-gen-preview" src="${esc(r.preview)}" alt="测试生图结果">
        </div>`;
        if (rowOut) rowOut.innerHTML = `<span class="pill ok">生图成功 ${(r.ms / 1000).toFixed(1)}s</span> <span class="pill">${esc(protoText)}</span> <span class="muted">${esc(r.model)} · ${r.width}×${r.height}</span>`;
      } else {
        out.innerHTML = `<div class="test-gen-result">
          <div><span class="pill bad">生图失败 ${(r.ms / 1000).toFixed(1)}s</span> <span class="muted">${esc(r.model)}</span></div>
          <pre class="err-pre">${esc(r.error)}</pre>
        </div>`;
        if (rowOut) rowOut.innerHTML = `<span class="pill bad">生图失败 ${(r.ms / 1000).toFixed(1)}s</span> <span class="muted">${esc(r.error)}</span>`;
      }
    } catch (err) {
      out.innerHTML = `<div class="test-gen-result"><span class="pill bad">请求异常</span><pre class="err-pre">${esc(err.message)}</pre></div>`;
    } finally {
      clearInterval(timer);
      runBtn.disabled = false;
      runBtn.textContent = '开始生图';
    }
  });
  d.addEventListener('close', () => {
    clearInterval(timer);
    d.remove();
  });
  d.showModal();
}

function providerForm(p) {
  const proto = p?.protocol || 'auto';
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(520px,94vw)">
    <h3>${p ? '编辑接口' : '添加接口'}</h3>
    <label class="field"><span>名称</span><input class="input" name="name" value="${esc(p?.name || '')}" required maxlength="40"></label>
    <label class="field"><span>接口地址（一般以 /v1 结尾）</span><input class="input" name="baseUrl" value="${esc(p?.baseUrl || '')}" placeholder="https://example.com/v1" required></label>
    <label class="field"><span>密钥${p ? `（当前 ${esc(p.apiKey)}，留空不改）` : ''}</span><input class="input" name="apiKey" type="password" autocomplete="off" ${p ? '' : 'required'}></label>
    <label class="field"><span>模型（多个用逗号分隔，轮流作为首选）</span><input class="input" name="models" value="${esc(p?.models || '')}" placeholder="gemini-3-pro-image-preview,gpt-image-1" required></label>
    <label class="field"><span>接口协议</span>
      <select class="input" name="protocol">
        <option value="auto" ${proto === 'auto' ? 'selected' : ''}>自动适配（优先 /images，不支持自动切 /chat/completions）</option>
        <option value="chat" ${proto === 'chat' ? 'selected' : ''}>Chat 生图（CLIProxyAPI / Gemini，直接走 /chat/completions）</option>
        <option value="images" ${proto === 'images' ? 'selected' : ''}>标准 OpenAI（仅 /images/generations 与 /images/edits）</option>
      </select>
    </label>
    <label class="switch"><span>支持改图（带参考图生图）</span><input type="checkbox" name="supportsEdit" ${p?.supportsEdit !== false ? 'checked' : ''}></label>
    <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" value="yes">保存</button></div>
  </form>`;
  document.body.append(d);
  const form = $('form', d);
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'yes') return;
    e.preventDefault();
    const f = new FormData(form);
    const body = {
      name: f.get('name'), baseUrl: f.get('baseUrl'), models: f.get('models'),
      protocol: f.get('protocol'), supportsEdit: f.get('supportsEdit') === 'on'
    };
    if (f.get('apiKey')) body.apiKey = f.get('apiKey');
    try {
      if (p) await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body });
      else await api('/api/admin/providers', { method: 'POST', body });
      d.close();
      toast('已保存', 'ok');
      await providers();
    } catch (err) {
      toastError(err);
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
}
