// 浏览器端请求 /api/media-preview 解析 CDN 视频直链（统一带登录鉴权头，支持一键续签）。
import { supabase } from "@/integrations/supabase/client";
import { CLIENT_AUTH_MODE } from "./hosting";
import { PREVIEW_SESSION_HEADER, notifyAuthError, readPreviewSessionToken } from "./preview-session";

export interface ResolvedMediaPreview {
  ok: boolean;
  kind: "video" | "iframe";
  url: string;
  coverUrl?: string;
  sourceUrl: string;
  expiresAt?: number | null;
  cached?: boolean;
  fallbackEmbedUrl?: string;
  error?: string;
}

export async function resolveMediaPreview(
  sourceUrl: string,
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<ResolvedMediaPreview> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (CLIENT_AUTH_MODE === "cloud") {
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    if (!token) {
      return { ok: false, kind: "video", url: "", sourceUrl, error: "请先登录后再预览视频" };
    }
    headers["Authorization"] = `Bearer ${token}`;
  } else if (CLIENT_AUTH_MODE === "wechat") {
    const previewToken = readPreviewSessionToken();
    if (previewToken) headers[PREVIEW_SESSION_HEADER] = previewToken;
  }

  const res = await fetch("/api/media-preview", {
    method: "POST",
    headers,
    credentials: "same-origin",
    body: JSON.stringify({ sourceUrl, forceRefresh: Boolean(options.forceRefresh) }),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (res.status === 401) {
    notifyAuthError("登录状态已失效，请重新登录后继续");
  }

  const data = (await res.json().catch(() => null)) as ResolvedMediaPreview | null;
  if (!data) {
    return { ok: false, kind: "video", url: "", sourceUrl, error: "没有取到视频播放地址，请稍后重试" };
  }
  return data;
}
