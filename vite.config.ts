// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// Never set ssr.external or resolve.external: the Worker has no runtime module resolution, so
// the build fails. Never add compression (compressPublicAssets, vite-plugin-compression):
// hosting already compresses at the edge.
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mcpPlugin } from "@lovable.dev/mcp-js/stacks/tanstack/vite";

// 浏览器端的运行方式默认跟服务端 AUTH_MODE 走，免得两处设得不一致（或只设了一处）时登录页退回账号密码。
// 显式设了 VITE_* 的（正式机构建、本机版打包）不受影响。
const env = process.env;
if (env["AUTH_MODE"]) env["VITE_AUTH_MODE"] ??= env["AUTH_MODE"];
if (env["PUBLIC_URL"]) env["VITE_PUBLIC_URL"] ??= env["PUBLIC_URL"];
if (env["VITE_AUTH_MODE"] === "wechat" && existsSync("public/wechat-qrcode.jpg")) env["VITE_WECHAT_QR"] ??= "/wechat-qrcode.jpg";
// 预览库通道：设了 PREVIEW_DB_TUNNEL 才启动，脚本自己保证只跑一份（见 scripts/preview-db-tunnel.sh）。
if (env["PREVIEW_DB_TUNNEL"] && process.platform !== "win32" && existsSync("scripts/preview-db-tunnel.sh")) {
  spawn("sh", ["scripts/preview-db-tunnel.sh"], { detached: true, stdio: "ignore" }).unref();
}

// 预览里的飞书命令行工具：设了 FEISHU_CLI_HOME 才启用。工具和它的登录信息都放在那个目录（项目外），缺了就自动装（见 scripts/preview-feishu-cli.sh）；
// 服务端自己按 FEISHU_CLI_HOME 去那个目录找工具（见 src/lib/connectors/connector.ts 的 home）。
if (env["FEISHU_CLI_HOME"] && process.platform !== "win32" && existsSync("scripts/preview-feishu-cli.sh")) {
  spawn("sh", ["scripts/preview-feishu-cli.sh"], { detached: true, stdio: "ignore" }).unref();
}

export default defineConfig({
  // 对外 Agent 接入：读 src/lib/mcp/index.ts，自动生成 /mcp 和它的说明路由（不要手写那两个路由文件）。
  // 生成物已经提交在仓库里；这个插件在 Windows 上会因路径分隔符报错，所以在 Windows 上构建时跳过它。
  vite: { plugins: process.platform === "win32" ? [] : [mcpPlugin()] },
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
});
