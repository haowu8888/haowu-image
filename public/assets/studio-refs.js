import { $, api, esc, icons, login, toast, toastError } from './ui.js';

const MAX_REFS = 4;
const MAX_BYTES = 12 * 1024 * 1024;

export class ReferenceImages {
  items = [];

  constructor(me, onChange) {
    this.me = me;
    this.onChange = onChange;
    this.bind();
  }

  get busy() { return this.items.some((r) => r.loading); }
  get ids() { return this.items.map((r) => r.id); }

  restore(ids) {
    this.items = ids.map((id) => ({ id, thumb: `/upload/${id}`, loading: false }));
    this.render();
  }

  bind() {
    $('#refs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-unref]');
      if (!b) return;
      this.items.splice(Number(b.dataset.unref), 1);
      this.render();
    });
    $('#file').onchange = (e) => {
      this.uploadFiles([...e.target.files]);
      e.target.value = '';
    };
    // 在面板里粘贴图片 = 加参考图
    $('.composer').addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      e.preventDefault();
      if (!this.me.user) return login(this.me);
      this.uploadFiles(files);
    });
  }

  render() {
    $('#refs').classList.toggle('vacant', this.items.length === 0);
    $('#refs').innerHTML = this.items.map((r, i) => `
      <div class="ref ${r.loading ? 'loading' : ''}">${r.thumb ? `<img src="${esc(r.thumb)}" alt="参考图 ${i + 1}">` : ''}
        ${r.loading ? '' : `<button class="x" data-unref="${i}" type="button" aria-label="移除参考图">${icons.x}</button>`}</div>`).join('')
      + (this.items.length < MAX_REFS ? `<button class="ref-add" id="refAdd" type="button" aria-label="添加参考图">${icons.plus}<span>上传、拖入或粘贴图片</span></button>` : '');
    const add = $('#refAdd');
    if (add) {
      add.onclick = () => (this.me.user ? $('#file').click() : login(this.me));
      add.ondragover = (e) => { e.preventDefault(); add.classList.add('drag'); };
      add.ondragleave = () => add.classList.remove('drag');
      add.ondrop = (e) => {
        e.preventDefault();
        add.classList.remove('drag');
        this.uploadFiles([...e.dataTransfer.files]);
      };
    }
    $('#modeHint').textContent = this.items.length ? '参考图改图' : '文字生图';
    this.onChange();
  }

  async uploadFiles(files) {
    if (!this.me.user) return login(this.me);
    const room = MAX_REFS - this.items.length;
    if (files.length > room) toast(`参考图最多 ${MAX_REFS} 张，多的没加`, 'err');
    for (const file of files.slice(0, room)) {
      if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
        toast(`${file.name} 不是 PNG/JPG/WebP`, 'err');
        continue;
      }
      if (file.size > MAX_BYTES) {
        toast(`${file.name} 超过 12MB`, 'err');
        continue;
      }
      const slot = { loading: true, thumb: URL.createObjectURL(file) };
      const localUrl = slot.thumb;
      this.items.push(slot);
      this.render();
      try {
        const up = await api('/api/uploads', { method: 'POST', raw: file, headers: { 'Content-Type': file.type } });
        Object.assign(slot, { id: up.id, thumb: up.thumb, loading: false });
      } catch (err) {
        this.items = this.items.filter((item) => item !== slot);
        toastError(err);
      } finally {
        URL.revokeObjectURL(localUrl);
      }
      this.render();
    }
  }

  async useAsRef(generationId) {
    if (this.items.length >= MAX_REFS) return toast(`参考图最多 ${MAX_REFS} 张`, 'err');
    const slot = { loading: true, thumb: `/img/${generationId}/t` };
    this.items.push(slot);
    this.render();
    try {
      const up = await api(`/api/uploads/from/${generationId}`, { method: 'POST' });
      Object.assign(slot, { id: up.id, thumb: up.thumb, loading: false });
      toast('已加为参考图，写下要怎么改', 'ok');
      $('#prompt').focus();
    } catch (err) {
      this.items = this.items.filter((item) => item !== slot);
      toastError(err);
    }
    this.render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}
