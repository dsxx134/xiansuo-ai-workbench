// 本地版 <-> 云端同步 OAuth 回调地址校验、回跳参数解析与 state 核验纯规则（零 I/O）。

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ParsedOAuthCallback {
  code: string;
  state: string;
  iss?: string;
}

export function isSyncRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname) && u.pathname === '/api/sync/oauth-callback';
  } catch {
    return false;
  }
}

export function extractOAuthTokensFromUrl(raw: string): ParsedOAuthCallback {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('请先粘贴云端授权页复制的授权链接');
  let params: URLSearchParams;
  if (/^https?:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      throw new Error('授权链接格式不正确，请完整复制后再粘贴');
    }
    params = u.searchParams;
  } else {
    params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
  }
  const err = params.get('error');
  if (err) throw new Error('你已取消本次授权，如需连接请重新点击授权。');
  const code = (params.get('code') ?? '').trim();
  const state = (params.get('state') ?? '').trim();
  if (!code || !state) {
    throw new Error('未在粘贴内容中找到完整的授权链接参数（缺少 code 或 state）');
  }
  const iss = (params.get('iss') ?? '').trim();
  return iss ? { code, state, iss } : { code, state };
}

// 兼容内置浏览器拦截回跳 localhost 时的兜底：从完整回跳链接或查询串提取 code 与 state（仍走完整 PKCE + state 核验）。
export function parseManualCloudSyncCallback(raw: string): { code: string; state: string } {
  const { code, state } = extractOAuthTokensFromUrl(raw);
  return { code, state };
}

export function verifyOAuthCallbackState(
  expectedState: string,
  receivedState: string,
  opts?: { createdAtMs?: number; maxAgeMs?: number; nowMs?: number },
): boolean {
  if (!expectedState || !receivedState || expectedState !== receivedState) return false;
  if (opts?.createdAtMs !== undefined) {
    const maxAge = opts.maxAgeMs ?? 15 * 60 * 1000;
    const now = opts.nowMs ?? Date.now();
    if (now - opts.createdAtMs > maxAge) return false;
  }
  return true;
}
