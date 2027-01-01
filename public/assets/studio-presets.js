import { $, api, confirmDialog, esc, promptDialog, toast, toastError } from './ui.js';

export async function bindStudioPresets({ readComposer, applyPreset }) {
  const section = $('#studioPresets');
  const select = $('#presetSelect');
  const save = $('#presetSave');
  const apply = $('#presetApply');
  const remove = $('#presetRemove');
  let busy = false;
  let items = (await api('/api/studio/presets')).items;

  function syncButtons() {
    save.disabled = busy;
    select.disabled = busy;
    apply.disabled = busy || !select.value;
    remove.disabled = apply.disabled;
  }

  function render(id = '') {
    select.innerHTML = '<option value="">选择个人预设</option>' + items.map((item) =>
      `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('');
    select.value = id;
    syncButtons();
  }

  function bind(button, action) {
    button.onclick = async () => {
      busy = true;
      syncButtons();
      try {
        await action();
      } catch (error) {
        toastError(error);
      } finally {
        busy = false;
        syncButtons();
      }
    };
  }

  bind(save, async () => {
    const current = readComposer();
    if (!current.prompt.trim()) return toast('先写一句画面描述', 'err');
    const name = await promptDialog({ title: '保存个人预设', label: '预设名称', ok: '保存' });
    if (name === null) return;
    const item = await api('/api/studio/presets', { method: 'POST', body: { ...current, name } });
    items = [item, ...items];
    render(item.id);
    toast('个人预设已保存', 'ok');
  });
  bind(apply, () => applyPreset(items.find((item) => item.id === select.value)));
  bind(remove, async () => {
    const item = items.find((entry) => entry.id === select.value);
    if (!(await confirmDialog({ title: `删除「${item.name}」？`, ok: '删除预设', danger: true }))) return;
    await api(`/api/studio/presets/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    items = items.filter((entry) => entry.id !== item.id);
    render();
  });
  select.onchange = syncButtons;
  render();
  section.hidden = false;
}
