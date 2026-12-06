import { createStart, createCsrfMiddleware, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher";
import { CLIENT_AUTH_MODE } from "./lib/hosting";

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

// requestMiddleware runs on every request; functionMiddleware only on server functions, where
// client sendContext is unvalidated input. Append to these arrays, never replace them.
// Enabling Lovable Cloud adds functionMiddleware: [attachSupabaseAuth], the bearer token that
// requireSupabaseAuth server functions need. Add it by hand only if Lovable Cloud or a
// user-managed Supabase project is connected, no middleware here sets Authorization, and the
// project did not intentionally replace it.
export const startInstance = createStart(() => ({
  // 云端登录才需要带登录令牌；自己的服务器 / 本机模式靠 Cookie。
  functionMiddleware: CLIENT_AUTH_MODE === "cloud" ? [attachSupabaseAuth] : [],
  requestMiddleware: [errorMiddleware, csrfMiddleware, requestLog],
}));
