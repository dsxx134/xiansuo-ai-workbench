import { createStart, createCsrfMiddleware, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher";
import { clientCapabilities } from "./lib/edition";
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

// /mcp 路由文件由 @lovable.dev/mcp-js 自动生成不可手改，统一在全局请求中间件层做限流与包体上限拦截。
const mcpGuard = createMiddleware().server(async ({ next, request }) => {
  const { guardMcpRequest } = await import("./lib/rate-limit.server");
  const blocked = guardMcpRequest(request);
  if (blocked) return blocked;
  return next();
});

// 每个请求记一行：编号、路径、状态、耗时。静态文件和成功的页面不记，避免刷屏；接口、服务端函数和所有失败都记。
const requestLog = createMiddleware().server(async ({ next, request }) => {
  const started = Date.now();
  const url = new URL(request.url);
  const [{ log, newId, errorInfo, runWithLogContext }, { recordMetricEvent }] = await Promise.all([
    import("./lib/log.server"),
    import("./lib/observability.server"),
  ]);
  const id = newId();
  const api = url.pathname.startsWith("/api/") || url.pathname.startsWith("/_serverFn");
  return runWithLogContext({ reqId: id }, async () => {
    try {
      const result = await next();
      const status = result.response.status;
      const ms = Date.now() - started;
      if (api || status >= 400) {
        recordMetricEvent("http", { status, ms, route: url.pathname.slice(0, 120) });
        log(status >= 500 ? "error" : "info", "request", { id, method: request.method, path: url.pathname.slice(0, 120), status, ms });
      }
      return result;
    } catch (error) {
      const ms = Date.now() - started;
      recordMetricEvent("http", { status: 500, ms, route: url.pathname.slice(0, 120) });
      log("error", "request.threw", { id, method: request.method, path: url.pathname.slice(0, 120), ms, ...errorInfo(error) });
      throw error;
    }
  });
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
const caps = clientCapabilities();
export const startInstance = createStart(() => ({
  // 云端登录带登录令牌；公众号模式在预览 Cookie 被拦截时自动附带短期通行证并监听失效；本机模式不附加。
  functionMiddleware: caps.isCloud && Boolean(import.meta.env["VITE_SUPABASE_URL"] && import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"])
    ? [attachSupabaseAuth]
    : caps.isWechat
      ? [attachPreviewSession]
      : [],
  requestMiddleware: [errorMiddleware, csrfMiddleware, mcpGuard, requestLog],
}));
