import { randomBytes } from 'node:crypto';
import { badGateway, badRequest, unavailable } from '../shared/errors.js';

const SYSTEM = `你是 AI 绘画提示词专家。把用户的一句话想法扩写成一段适合 GPT Image 这类生图模型的中文提示词。
要求：
- 写清主体、动作与表情、场景与环境、构图与镜头、光线、色彩、材质质感、氛围，按画面从主到次组织成通顺的一段话。
- 用户明确提出的要求一个都不能丢，也不能改；引号里要出现在画面上的文字原样保留并注明位置。
- 不要编造真实人物、品牌和 logo，用户没要求的文字不要往画面里加。
- 如果给了风格，只让描述和风格协调，不要重复写风格名。
- 只输出提示词本身，不要标题、解释、引号或列表，120–260 字。`;

/** 提示词 AI 优化：调后台配置的 OpenAI 兼容 /chat/completions */
export function createEnhancer({ settings, wallet, fetchImpl = fetch }) {
  return {
    available: () => {
      const c = settings.get('chat');
      return Boolean(c.baseUrl && c.apiKey && c.model);
    },
    async enhance(user, { prompt, styleName }) {
      const text = String(prompt ?? '').trim();
      if (!text) throw badRequest('先写一句你想要的画面');
      if (text.length > 1000) throw badRequest('要优化的提示词最多 1000 字');
      const chat = settings.get('chat');
      if (!chat.baseUrl || !chat.apiKey || !chat.model) throw unavailable('提示词优化还没开通', 'NO_CHAT');
      const cost = settings.get('pricing').enhance;
      const idemKey = `enh:${randomBytes(9).toString('base64url')}`;
      let balance = await wallet.consume(user, cost, idemKey, '提示词优化');
      try {
        const res = await fetchImpl(`${chat.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chat.apiKey}`, 'User-Agent': 'Mozilla/5.0 haowu-image' },
          body: JSON.stringify({
            model: chat.model,
            temperature: 0.8,
            messages: [
              { role: 'system', content: SYSTEM },
              { role: 'user', content: styleName ? `风格：${styleName}\n想法：${text}` : `想法：${text}` }
            ]
          }),
          signal: AbortSignal.timeout(60_000)
        });
        const data = await res.json().catch(() => null);
        const out = data?.choices?.[0]?.message?.content?.trim().replace(/^["“「]|["”」]$/g, '');
        if (!res.ok || !out) throw new Error(data?.error?.message || `HTTP ${res.status}`);
        return { prompt: out.slice(0, 2000), balance, cost };
      } catch (err) {
        if (cost > 0) balance = await wallet.refund(user, idemKey).catch(() => balance);
        throw badGateway(`优化失败，稍后再试（${String(err.message).slice(0, 80)}）`, 'ENHANCE_FAILED');
      }
    },
    /** 后台「测试」按钮 */
    async test() {
      const chat = settings.get('chat');
      if (!chat.baseUrl || !chat.apiKey || !chat.model) return { ok: false, error: '没填完整' };
      const t = Date.now();
      try {
        const res = await fetchImpl(`${chat.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chat.apiKey}`, 'User-Agent': 'Mozilla/5.0 haowu-image' },
          body: JSON.stringify({ model: chat.model, messages: [{ role: 'user', content: '回复“好”' }] }),
          signal: AbortSignal.timeout(30_000)
        });
        const data = await res.json().catch(() => null);
        const reply = data?.choices?.[0]?.message?.content;
        return reply ? { ok: true, ms: Date.now() - t, reply: reply.slice(0, 50) } : { ok: false, error: data?.error?.message || `HTTP ${res.status}` };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
  };
}
