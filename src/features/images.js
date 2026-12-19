import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { badRequest } from '../shared/errors.js';

const FORMATS = { png: 'png', jpeg: 'jpg', webp: 'webp' };
const MAX_UPLOAD_SIDE = 2048;
// 生成结果最大 4096x4096；上传图解码前先挡掉超大像素，防解压炸弹
const LIMIT_PIXELS = 50_000_000;

/**
 * 图片文件：生成结果存原图 + 预览图（p，长边 1280）+ 缩略图（t，宽 480），都按 ID 前两位分目录。
 * 列表和广场只加载缩略图，详情看预览图，下载给原图。
 */
export function createImages({ imageDir, uploadDir }) {
  const dirOf = (base, id) => join(base, id.slice(0, 2));

  async function variants(buffer, dir, id) {
    const img = sharp(buffer, { limitInputPixels: LIMIT_PIXELS });
    await img.clone().resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true }).webp({ quality: 84 }).toFile(join(dir, `${id}.p.webp`));
    await img.clone().resize({ width: 480, withoutEnlargement: true }).webp({ quality: 78 }).toFile(join(dir, `${id}.t.webp`));
  }

  return {
    /** 校验上游返回的图片字节是否有效，并返回尺寸与格式 */
    async verifyGenerated(buffer, { minSide = 32, expectPortrait = false } = {}) {
      let meta;
      try {
        meta = await sharp(buffer, { limitInputPixels: LIMIT_PIXELS }).metadata();
      } catch {
        throw new Error(`接口返回的不是图片（${buffer.subarray(0, 60).toString('utf8').replace(/\s+/g, ' ')}）`);
      }
      if (!meta.width || !meta.height || !meta.format) throw new Error('接口返回的图片信息不完整');
      if (minSide > 0 && Math.min(meta.width, meta.height) < minSide) {
        throw new Error(`图片分辨率过低（${meta.width}×${meta.height}，要求短边 ≥${minSide}）`);
      }
      if (expectPortrait && meta.width > meta.height * 1.05) {
        throw new Error(`返回了横图（${meta.width}×${meta.height}），要求竖图`);
      }
      return meta;
    },
    /** 为后台「测试生图」生成轻量的内存预览 data URI（不落盘） */
    async makeTestPreview(buffer) {
      const thumb = await sharp(buffer, { limitInputPixels: LIMIT_PIXELS })
        .resize({ width: 420, height: 420, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
      return `data:image/webp;base64,${thumb.toString('base64')}`;
    },
    /** 将参考图转正方向、压到长边 ≤ 2048 并统一转成 PNG Buffer */
    async normalizeRef(buffer) {
      try {
        return await sharp(buffer, { limitInputPixels: LIMIT_PIXELS }).rotate()
          .resize({ width: MAX_UPLOAD_SIDE, height: MAX_UPLOAD_SIDE, fit: 'inside', withoutEnlargement: true })
          .png().toBuffer({ resolveWithObject: true });
      } catch {
        throw badRequest('不是能识别的图片（支持 PNG、JPG、WebP）', 'BAD_IMAGE');
      }
    },
    /** 存接口返回的图，返回宽高、格式和字节数 */
    async saveGenerated(id, buffer) {
      const meta = await this.verifyGenerated(buffer, { minSide: 1 });
      const ext = FORMATS[meta.format];
      const dir = dirOf(imageDir, id);
      mkdirSync(dir, { recursive: true });
      if (ext) writeFileSync(join(dir, `${id}.${ext}`), buffer);
      else await sharp(buffer).png().toFile(join(dir, `${id}.png`));
      await variants(buffer, dir, id);
      return { width: meta.width, height: meta.height, ext: ext || 'png', bytes: buffer.length };
    },
    generatedPath(id, variant, ext) {
      const dir = dirOf(imageDir, id);
      return variant === 'o' ? join(dir, `${id}.${ext}`) : join(dir, `${id}.${variant}.webp`);
    },
    removeGenerated(id) {
      const dir = dirOf(imageDir, id);
      for (const name of [`${id}.png`, `${id}.jpg`, `${id}.webp`, `${id}.p.webp`, `${id}.t.webp`]) rmSync(join(dir, name), { force: true });
    },

    /** 参考图：转正方向、长边压到 2048、统一存 PNG（各家 /images/edits 都收 PNG） */
    async saveUpload(id, buffer) {
      const out = await this.normalizeRef(buffer);
      const dir = dirOf(uploadDir, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${id}.png`), out.data);
      await sharp(out.data).resize({ width: 320, height: 320, fit: 'inside' }).webp({ quality: 75 }).toFile(join(dir, `${id}.t.webp`));
      return { width: out.info.width, height: out.info.height, bytes: out.data.length };
    },
    uploadPath(id, variant = 'o') {
      return join(dirOf(uploadDir, id), variant === 't' ? `${id}.t.webp` : `${id}.png`);
    },
    removeUpload(id) {
      rmSync(this.uploadPath(id), { force: true });
      rmSync(this.uploadPath(id, 't'), { force: true });
    }
  };
}
