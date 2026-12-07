// 仅用于 Lovable 预览（内嵌 iframe 拦截第三方 Cookie 时的备用通行证）及客户端登录失效去重通知。
// 正式域名服务端不会签发也不会识别这个请求头。
export const PREVIEW_SESSION_HEADER = 'x-xiansuo-session';
const STORAGE_KEY = 'xiansuo-preview-session';
const AUTH_EVENT = 'xiansuo:auth-expired';

let memoryToken: string | null = null;

export function readPreviewSessionToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.sessionStorage.getItem(STORAGE_KEY);
    if (stored) { memoryToken = stored; return stored; }
  } catch { /* 严格沙盒下退回内存 */ }
  return memoryToken;
}

export function writePreviewSessionToken(token: string | null): void {
  memoryToken = token;
  if (typeof window === 'undefined') return;
  try {
    if (token) window.sessionStorage.setItem(STORAGE_KEY, token);
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch { /* 严格沙盒下仅保留内存 */ }
}

export function isAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.trim();
  return msg === 'Unauthorized' || msg.startsWith('Unauthorized:') || msg === '请先登录' || msg === '请重新登录';
}

export function notifyAuthError(reason?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTH_EVENT, { detail: { reason } }));
}

export function onAuthError(handler: (reason?: string) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const fn = (e: Event) => {
    const detail = (e as CustomEvent<{ reason?: string }>).detail;
    handler(detail?.reason);
  };
  window.addEventListener(AUTH_EVENT, fn);
  return () => window.removeEventListener(AUTH_EVENT, fn);
}