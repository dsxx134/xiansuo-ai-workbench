// 移动端与桌面端通用图片保存工具：
// - 手机端支持 Web Share Level 2 时优先唤起原生系统分享面板（iPhone 可直接「存储图像 / 存储 N 张图像」进相册）；
// - 微信内置浏览器拦截编程下载时显式提示走全屏大图长按保存；
// - 桌面端与其余浏览器退回 Blob Object URL 下载（多图间隔触发并延时释放 URL，避免 Safari 漏下）。
import type { ImageRef } from './workbench-engine';

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export function parseImageDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(dataUrl.trim());
  if (!m) return null;
  const mime = (m[1] || 'image/png').trim().toLowerCase();
  const isBase64 = Boolean(m[2]);
  const payload = m[3] ?? '';
  try {
    if (isBase64) {
      const bin = atob(payload.replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return { mime, bytes };
    }
    const decoded = decodeURIComponent(payload);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i) & 0xff;
    return { mime, bytes };
  } catch {
    return null;
  }
}

export function safeImageFileName(
  name: string,
  mime: string,
  opts?: { index?: number | undefined; prefix?: string | undefined },
): string {
  const ext = MIME_EXT[mime.toLowerCase()] ?? 'png';
  const rawName = (name || '').trim().replace(/[\\/:*?"<>|\r\n]+/g, '_');
  const cleanPrefix = (opts?.prefix || '')
    .trim()
    .replace(/[\\/:*?"<>|\r\n\s]+/g, '_')
    .slice(0, 24);
  const idxTag = opts?.index !== undefined ? String(opts.index + 1).padStart(2, '0') : '';

  let stem = rawName.replace(/\.(png|jpe?g|webp|gif)$/i, '').slice(0, 40);
  if (!stem || /^image$/i.test(stem) || /^blob$/i.test(stem)) {
    stem = cleanPrefix || '配图';
  }
  const fullStem = idxTag && !stem.startsWith(idxTag) ? `${stem}_${idxTag}` : stem;
  return `${fullStem}.${ext}`;
}

export function imageRefToFile(
  img: Pick<ImageRef, 'name' | 'dataUrl'>,
  opts?: { index?: number | undefined; prefix?: string | undefined },
): File | null {
  const parsed = parseImageDataUrl(img.dataUrl);
  if (!parsed) return null;
  const filename = safeImageFileName(img.name, parsed.mime, opts);
  const copy = new Uint8Array(parsed.bytes.byteLength);
  copy.set(parsed.bytes);
  const blob = new Blob([copy.buffer], { type: parsed.mime });
  if (typeof File === 'function') {
    return new File([blob], filename, { type: parsed.mime });
  }
  return Object.assign(blob, { name: filename }) as unknown as File;
}

export function isWeChatBrowser(ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean {
  return /MicroMessenger/i.test(ua);
}

export function isMobileTouchBrowser(ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean {
  if (/iPhone|iPad|iPod|Android|Mobile|HarmonyOS|MicroMessenger/i.test(ua)) return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(pointer: coarse)').matches;
    } catch {
      return false;
    }
  }
  return false;
}

export type ImageSaveOutcome = 'shared' | 'downloaded' | 'cancelled' | 'wechat_longpress' | 'failed';

export interface ImageSaveResult {
  outcome: ImageSaveOutcome;
  count: number;
}

function triggerBlobDownload(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

export async function saveImagesToDevice(
  images: readonly Pick<ImageRef, 'name' | 'dataUrl'>[],
  opts?: { title?: string | undefined; preferShare?: boolean | undefined },
): Promise<ImageSaveResult> {
  if (!images.length || typeof document === 'undefined') {
    return { outcome: 'failed', count: 0 };
  }
  const files = images
    .map((img, i) =>
      imageRefToFile(img, {
        ...(images.length > 1 ? { index: i } : {}),
        ...(opts?.title ? { prefix: opts.title } : {}),
      }),
    )
    .filter((f): f is File => f !== null);

  if (!files.length) return { outcome: 'failed', count: 0 };

  const preferShare = opts?.preferShare !== false;
  if (
    preferShare &&
    isMobileTouchBrowser() &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  ) {
    try {
      if (navigator.canShare({ files })) {
        await navigator.share({
          files,
          ...(opts?.title ? { title: opts.title.slice(0, 60) } : {}),
        });
        return { outcome: 'shared', count: files.length };
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { outcome: 'cancelled', count: 0 };
      }
      // 分享面板不被当前环境允许时，优雅退回下载或大图长按
    }
  }

  if (isWeChatBrowser()) {
    return { outcome: 'wechat_longpress', count: files.length };
  }

  try {
    for (let i = 0; i < files.length; i += 1) {
      triggerBlobDownload(files[i]!);
      if (i < files.length - 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 180));
      }
    }
    return { outcome: 'downloaded', count: files.length };
  } catch {
    return { outcome: 'failed', count: 0 };
  }
}
