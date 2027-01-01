import { badRequest, notFound } from '../shared/errors.js';
import { now, shortId } from '../shared/util.js';
import { MAX_PROMPT_LENGTH } from './prompts.js';

const MAX_PRESET_NAME_LENGTH = 60;

function view(row) {
  return { id: row.id, name: row.name, prompt: row.prompt, styleId: row.style_id, ratio: row.ratio, noText: Boolean(row.no_text) };
}

export function createStudioPresets({ db, settings, styles }) {
  const get = (userId, id) => db.prepare('SELECT * FROM studio_presets WHERE user_id = ? AND id = ?').get(userId, id);
  return {
    list(userId) {
      return db.prepare('SELECT * FROM studio_presets WHERE user_id = ? ORDER BY created_at DESC, id').all(userId).map(view);
    },
    save(userId, input) {
      const name = typeof input?.name === 'string' ? input.name.trim() : '';
      const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
      if (!name || name.length > MAX_PRESET_NAME_LENGTH) throw badRequest(`预设名称需要 1–${MAX_PRESET_NAME_LENGTH} 个字符`);
      if (!prompt || prompt.length > MAX_PROMPT_LENGTH) throw badRequest(`画面描述需要 1–${MAX_PROMPT_LENGTH} 个字符`);
      const styleId = input.styleId ?? null;
      if (styleId !== null && (typeof styleId !== 'string' || !styles.get(styleId)?.enabled)) throw badRequest('请选择可用的风格');
      if (!settings.get('ratios').some((ratio) => ratio.id === input.ratio)) throw badRequest('请选择可用的画幅');
      const id = shortId();
      db.prepare(`INSERT INTO studio_presets (id, user_id, name, prompt, style_id, ratio, no_text, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, userId, name, prompt, styleId, input.ratio, Number(input.noText === true), now());
      return view(get(userId, id));
    },
    remove(userId, id) {
      const { changes } = db.prepare('DELETE FROM studio_presets WHERE user_id = ? AND id = ?').run(userId, id);
      if (!changes) throw notFound('预设不存在');
    }
  };
}
