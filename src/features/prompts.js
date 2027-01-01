// 提示词拼装。质量串、安全串、不要文字串都来自图文文章流水线（article/gen/article.py）实测过的版本。

export const MAX_PROMPT_LENGTH = 4000;

export const QUALITY = 'Eye-catching editorial magazine-cover quality: a bold visual metaphor, vivid saturated colors with a strong '
  + 'complementary accent, dramatic cinematic lighting (rim light, volumetric beams, glow), dynamic camera angle, '
  + 'rich textures and fine detail, strong sense of depth. Not flat, not plain, not minimal.';

// 实测中转模型不加时会自己塞无关的模特、出擦边图、画真人写实脸
export const SAFE = 'Any people or characters are fictional adults (never real public figures), fully and modestly dressed, no cleavage, '
  + 'no bare skin beyond face and hands, wholesome and non-suggestive poses: attractive through face, style and expression only.';

export const NO_TEXT = 'Fill the entire frame edge to edge with the scene (no borders, letterboxing or blurred bands). '
  + 'Absolutely no text, letters, numbers, captions, logos, watermarks or UI elements anywhere in the image.';

// article 的 ai 卡护栏：整段文字直出成图文配图
const INFOGRAPHIC = '把上面这段内容做成一张图文配图，排版清晰、层次分明，文字照原文，数字一个都不能改。'
  + '只有内容本身需要时才画人物，不要加和内容无关的模特；文中点名的真实人物不要出现脸，用剪影或背影。';

/** 第一次启动写进 styles 表的默认风格，之后在后台改 */
export const DEFAULT_STYLES = [
  { id: 'none', name: '不加风格', description: '只用你写的提示词', prompt: '' },
  { id: 'magazine', name: '杂志封面', description: '鲜艳、强光影、有视觉冲击', prompt: QUALITY },
  { id: 'photo', name: '写实摄影', description: '像相机拍的照片', prompt: 'Photorealistic photograph shot on a full-frame camera with a 50mm lens, natural light, shallow depth of field, true-to-life colors and skin textures, fine detail, no illustration look.' },
  { id: 'cinematic', name: '电影剧照', description: '宽银幕构图、电影调色', prompt: 'Cinematic film still, widescreen anamorphic composition, moody teal-and-orange color grading, volumetric light, subtle film grain, dramatic atmosphere, shot like a big-budget movie.' },
  { id: 'anime', name: '日系动画', description: '赛璐璐上色、背景细腻', prompt: 'Modern Japanese anime illustration, clean confident line art, cel shading, vibrant colors, expressive characters, richly painted detailed background like a theatrical anime film.' },
  { id: '3d', name: '3D 卡通', description: '圆润可爱的三维渲染', prompt: '3D cartoon render, soft rounded shapes, subsurface scattering, soft studio lighting with gentle rim light, charming characters, high-end animated feature film quality.' },
  { id: 'ink', name: '国风水墨', description: '宣纸、留白、写意笔触', prompt: 'Traditional Chinese ink wash painting (shuimo), expressive calligraphic brush strokes, rice paper texture, generous negative space, subtle mineral blue-green and vermilion accents, poetic mood.' },
  { id: 'watercolor', name: '水彩手绘', description: '通透、柔和的纸上水彩', prompt: 'Hand-painted watercolor illustration on textured cold-press paper, transparent layered washes, soft bleeding edges, light pencil underdrawing visible, airy and luminous.' },
  { id: 'cyberpunk', name: '赛博霓虹', description: '雨夜、霓虹、未来都市', prompt: 'Cyberpunk night scene, rain-soaked reflective streets, neon signs in magenta and cyan, holographic haze, dense futuristic city, high contrast cinematic lighting.' },
  { id: 'flat', name: '扁平插画', description: '几何色块、干净的矢量感', prompt: 'Modern flat vector illustration, bold geometric shapes, limited harmonious color palette, clean balanced composition, subtle grain texture, editorial illustration style.' },
  { id: 'poster', name: '海报设计', description: '能直接用的平面海报', prompt: 'Professional graphic design poster, strong focal point, deliberate typography hierarchy, clean grid layout, striking color contrast, print-ready finish. Render any requested text exactly as written.' },
  { id: 'infographic', name: '图文配图', description: '把一段文字做成带字的配图', prompt: INFOGRAPHIC }
];

/** 最终发给生图接口的提示词：用户原话 + 风格 + 安全串 + （可选）不要文字 */
export function buildPrompt({ prompt, style, safety, noText }) {
  return [prompt.trim(), style?.prompt, safety, noText ? NO_TEXT : ''].filter(Boolean).join('\n\n');
}
