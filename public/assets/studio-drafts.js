// 游客草稿只存在当前标签页。旧版 xy-draft 无法确认归属，不自动导入任何账号。
const GUEST_KEY = 'xy-draft:guest';
const userKey = (id) => `xy-draft:user:${id}`;
const DEFAULT_RATIO = '3:4';

function parseDraft(raw) {
  if (!raw) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('草稿格式不正确');
  return value;
}

export function draftValues(draft, me) {
  const hasStyle = (id) => me.styles.some((style) => style.id === id);
  const ratio = me.ratios.includes(draft.ratio) ? draft.ratio : DEFAULT_RATIO;
  const preferred = hasStyle(draft.styleId) ? draft.styleId : 'none';
  const count = Number.isInteger(draft.count) && draft.count > 0 ? draft.count : 1;
  return {
    prompt: typeof draft.prompt === 'string' ? draft.prompt : '',
    styleId: hasStyle(preferred) ? preferred : me.styles[0]?.id ?? null,
    ratio: me.ratios.includes(ratio) ? ratio : me.ratios[0],
    count: Math.min(count, me.limits.maxBatch),
    noText: draft.noText === true
  };
}

export function saveDraft(me, values, storage) {
  const next = JSON.stringify(draftValues(values, me));
  if (me.user) storage.localStorage.setItem(userKey(me.user.id), next);
  else storage.sessionStorage.setItem(GUEST_KEY, next);
}

export async function loadDraft(me, storage, confirmImport) {
  const guest = storage.sessionStorage.getItem(GUEST_KEY);
  if (!me.user) return draftValues(parseDraft(guest), me);
  const saved = draftValues(parseDraft(storage.localStorage.getItem(userKey(me.user.id))), me);
  if (!guest) return saved;
  const incoming = draftValues(parseDraft(guest), me);
  const importGuest = !saved.prompt || (incoming.prompt && await confirmImport());
  if (importGuest) saveDraft(me, incoming, storage);
  storage.sessionStorage.removeItem(GUEST_KEY);
  return importGuest ? incoming : saved;
}
