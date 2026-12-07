import { createStart, createCsrfMiddleware, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher";
import { CLIENT_AUTH_MODE } from "./lib/hosting";
import { PREVIEW_SESSION_HEADER, isAuthError, notifyAuthError, readPreviewSessionToken } from "./lib/preview-session";

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// 每个请求记一行：编号、路径、状态、耗时。静态文件和成功的页面不记，避免刷屏；接口、服务端函数和所有失败都记。
const requestLog = createMiddleware().server(async ({ next, request }) => {
  const started = Date.now();
  const url = new URL(request.url);
  const { log, newId, errorInfo } = await import("./lib/log.server");
  const id = newId();
  const api = url.pathname.startsWith("/api/") || url.pathname.startsWith("/_serverFn");
  try {
    const result = await next();
    const status = result.response.status;
    if (api || status >= 400) log(status >= 500 ? "error" : "info", "request", { id, method: request.method, path: url.pathname.slice(0, 120), status, ms: Date.now() - started });
    return result;
  } catch (error) {
    log("error", "request.threw", { id, method: request.method, path: url.pathname.slice(0, 120), ms: Date.now() - started, ...errorInfo(error) });
    throw error;
  }
});

// Start installs this automatically when src/start.ts is absent; defining the
// file opts out, so re-add it explicitly to keep server functions protected
// from cross-site requests.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

// 公众号登录模式下：内嵌预览环境 Cookie 被浏览器拦截时自动附带短期签名通行证；服务端返回 Unauthorized 时通知全局做一次登录态核验。
const attachPreviewSession = createMiddleware({ type: "function" }).client(async ({ next }) => {
  const token = readPreviewSessionToken();
  try {
    return await next({ headers: token ? { [PREVIEW_SESSION_HEADER]: token } : {} });
  } catch (err) {
    if (isAuthError(err)) notifyAuthError();
    throw err;
  }
});

// requestMiddleware runs on every request; functionMiddleware only on server functions, where
// client sendContext is unvalidated input. Append to these arrays, never replace them.
// Enabling Lovable Cloud adds functionMiddleware: [attachSupabaseAuth], the bearer token that
// requireSupabaseAuth server functions need. Add it by hand only if Lovable Cloud or a
// user-managed Supabase project is connected, no middleware here sets Authorization, and the
// project did not intentionally replace it.
export const startInstance = createStart(() => ({
  // 云端登录带登录令牌；公众号模式在预览 Cookie 被拦截时自动附带短期通行证并监听失效；本机模式不附加。
  functionMiddleware: CLIENT_AUTH_MODE === "cloud" && Boolean(import.meta.env["VITE_SUPABASE_URL"] && import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"])
    ? [attachSupabaseAuth]
    : CLIENT_AUTH_MODE === "wechat"
      ? [attachPreviewSession]
      : [],
  requestMiddleware: [errorMiddleware, csrfMiddleware, requestLog],
}));
