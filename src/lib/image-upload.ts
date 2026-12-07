import { toast } from 'sonner';
import type { ImageRef } from './workbench-engine';

const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_RAW_BYTES = 8 * 1024 * 1024;
const MAX_DATA_URL = 380_000;
const MAX_DIM = 1280;

export const isImageFile = (file: File) => ALLOWED.has(file.type) || /\.(png|jpe?g|webp|gif)$/i.test(file.name);

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

// 浏览器端把图片压到合适大小，保证既能看清文字截图又不撑爆任务数据。
export async function readImageAttachment(file: File): Promise<ImageRef | null> {
  if (!isImageFile(file)) {
    toast.error('目前支持 PNG、JPG、WebP、GIF 图片，或 .txt .md .csv .json .html 文字文件');
    return null;
  }
  if (file.size > MAX_RAW_BYTES) {
    toast.error('这张图片超过 8MB，请先裁剪或压缩后再上传');
    return null;
  }
  const name = (file.name || '粘贴的图片.png').slice(0, 160);
  try {
    const rawUrl = await readAsDataUrl(file);
    if (rawUrl.length <= MAX_DATA_URL && /^data:image\/(png|jpeg|webp|gif);base64,/.test(rawUrl)) {
      return { name, dataUrl: rawUrl };
    }
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法解析这张图片'));
      el.src = rawUrl;
    });
    const scale = Math.min(1, MAX_DIM / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((img.width || 1) * scale));
    canvas.height = Math.max(1, Math.round((img.height || 1) * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) { toast.error('这张图片太大，当前浏览器无法压缩'); return null; }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [0.82, 0.65, 0.48]) {
      const out = canvas.toDataURL('image/jpeg', q);
      if (out.length <= MAX_DATA_URL) return { name, dataUrl: out };
    }
    toast.error('这张图片内容太复杂，压缩后仍偏大，请裁剪后再试');
    return null;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : '读取图片失败');
    return null;
  }
}
