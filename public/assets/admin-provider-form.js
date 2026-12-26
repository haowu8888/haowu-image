import { $, api, esc, toast, toastError } from './ui.js';
import { createModelPicker } from './admin-provider-models.js';

const DEFAULT_WEIGHT = 1;

function createDialog(p) {
  const proto = p?.protocol || 'auto';
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog" class="modal" style="width:min(620px,95vw)">
    <h3>${p ? '编辑接口' : '添加接口'}</h3>
    <label class="field"><span>名称</span><input class="input" name="name" value="${esc(p?.name || '')}" required maxlength="40"></label>
    <label class="field"><span>接口地址（一般以 /v1 结尾）</span><input class="input" name="baseUrl" value="${esc(p?.baseUrl || '')}" placeholder="https://example.com/v1" required></label>
    <label class="field"><span>密钥${p ? `（当前 ${esc(p.apiKey)}，留空不改）` : ''}</span><input class="input" name="apiKey" type="password" autocomplete="off" ${p ? '' : 'required'}></label>
    <div class="field">
      <span class="field-row">
        <span>模型（多个用逗号分隔，轮流作为首选）</span>
        <button type="button" class="btn sm" id="fetchModelsBtn">查找上游模型</button>
      </span>
      <input class="input" name="models" value="${esc(p?.models || '')}" placeholder="gemini-3-pro-image-preview,gpt-image-1" required>
      <div id="formModelPicker" hidden></div>
    </div>
    <label class="field"><span>接口协议</span>
      <select class="input" name="protocol">
        <option value="auto" ${proto === 'auto' ? 'selected' : ''}>自动适配（推荐：按模型自动选 /images 或 /chat/completions）</option>
        <option value="chat" ${proto === 'chat' ? 'selected' : ''}>Chat 生图（仅 /chat/completions，适合 Gemini 类生图模型）</option>
        <option value="images" ${proto === 'images' ? 'selected' : ''}>标准 OpenAI（仅 /images/generations 与 /images/edits）</option>
      </select>
    </label>
    <label class="field">
      <span>轮询权重</span>
      <input class="input" name="weight" type="number" min="1" step="1" max="${Number.MAX_SAFE_INTEGER}" value="${p?.weight ?? DEFAULT_WEIGHT}" required>
      <span class="hint">填写正整数。两个接口权重为 3 和 1 时，约 75% 的图片会先用前者，25% 先用后者。</span>
    </label>
    <label class="switch"><span>支持改图（带参考图生图）</span><input type="checkbox" name="supportsEdit" ${p?.supportsEdit !== false ? 'checked' : ''}></label>
    <div class="acts"><button class="btn ghost" value="no" formnovalidate>取消</button><button class="btn primary" id="provSave" value="yes">保存</button></div>
  </form>`;
  document.body.append(d);
  return d;
}

function readProvider(form) {
  const f = new FormData(form);
  const body = {
    name: f.get('name'), baseUrl: f.get('baseUrl'), models: f.get('models'),
    weight: Number(f.get('weight')),
    protocol: f.get('protocol'), supportsEdit: f.get('supportsEdit') === 'on'
  };
  if (f.get('apiKey')) body.apiKey = f.get('apiKey');
  return body;
}

export function providerForm(refresh, p) {
  const d = createDialog(p);
  const form = $('form', d);
  const saveBtn = $('#provSave', d);
  const modelsInput = $('input[name="models"]', d);
  const picker = createModelPicker({
    container: $('#formModelPicker', d),
    modelsInput,
    getLookupPayload: () => ({
      id: p?.id,
      baseUrl: $('input[name="baseUrl"]', d).value.trim(),
      apiKey: $('input[name="apiKey"]', d).value.trim()
    })
  });
  $('#fetchModelsBtn', d).onclick = () => picker.fetchModels();

  let saving = false;
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'yes') return;
    e.preventDefault();
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    try {
      const body = readProvider(form);
      if (p) await api(`/api/admin/providers/${p.id}`, { method: 'PUT', body });
      else await api('/api/admin/providers', { method: 'POST', body });
      d.close();
      toast('已保存', 'ok');
      await refresh();
    } catch (err) {
      toastError(err);
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    }
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
}
