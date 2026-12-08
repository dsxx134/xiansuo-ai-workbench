import { supabase } from '@/integrations/supabase/client';
import { CLIENT_AUTH_MODE } from './hosting';
import { PREVIEW_SESSION_HEADER, notifyAuthError, readPreviewSessionToken } from './preview-session';

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === '已打断本次回复');
}

// 调用需要登录的流式接口，返回最终结果；过程中的状态和已生成文字通过回调给出；支持 signal 打断。
export async function aiStream(path: string, body: unknown, on: { status?: (message: string) => void; delta?: (text: string) => void; signal?: AbortSignal } = {}): Promise<unknown> {
  // 云端带登录令牌；自己的服务器靠同站 Cookie（预览 iframe 拦截 Cookie 时退回短期签名通行证）；本机靠本机回环。
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (CLIENT_AUTH_MODE === 'cloud') {
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    if (!token) throw new Error('请重新登录');
    headers['Authorization'] = `Bearer ${token}`;
  } else if (CLIENT_AUTH_MODE === 'wechat') {
    const previewToken = readPreviewSessionToken();
    if (previewToken) headers[PREVIEW_SESSION_HEADER] = previewToken;
  }
  const response = await fetch(path, { method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify(body), ...(on.signal ? { signal: on.signal } : {}) });
  if (!response.ok) {
    const r: unknown = await response.json().catch(() => null);
    const msg = r && typeof r === 'object' && 'error' in r && typeof r.error === 'string' ? r.error : 'AI 这次没有完成';
    if (response.status === 401) notifyAuthError('登录状态已失效，请重新登录后继续');
    throw new Error(msg);
  }
  if (!response.body) throw new Error('没有收到生成内容');
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  let buffer = ''; let result: unknown; let finished = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      const kind = frame.split('\n').find((x) => x.startsWith('event: '))?.slice(7);
      const raw = frame.split('\n').find((x) => x.startsWith('data: '))?.slice(6);
      if (!raw) continue;
      const data = JSON.parse(raw) as { message?: string; text?: string };
      if (kind === 'status' && data.message) on.status?.(data.message);
      if (kind === 'delta' && typeof data.text === 'string') on.delta?.(data.text);
      if (kind === 'error') throw new Error(data.message ?? 'AI 这次没有完成');
      if (kind === 'done') { result = data; finished = true; }
    }
  }
  if (!finished) throw new Error('连接中断了。请稍后刷新查看结果，不要立刻重复提交。');
  return result;
}
