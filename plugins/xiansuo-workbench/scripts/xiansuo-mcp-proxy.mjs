// 线索 AI 工作台零依赖 Stdio <-> Streamable HTTP + OAuth 自动跳转登录代理入口。
// 用法：
//   node xiansuo-mcp-proxy.mjs <mcp-url>          # 作为 MCP stdio 服务运行（401 自动弹浏览器授权）
//   node xiansuo-mcp-proxy.mjs --login <mcp-url>  # 立刻触发 OAuth 登录授权检查并退出
//   node xiansuo-mcp-proxy.mjs --logout <mcp-url> # 清除本机缓存的 OAuth 凭证
import { createInterface } from 'node:readline';
import { handleProxyJsonRpcWithMcpApp } from './mcp-app-bridge.mjs';
import { clearLoginPromptState, clearStoredToken, McpOAuthProxyClient } from './oauth-proxy-lib.mjs';

const args = process.argv.slice(2);
const loginOnly = args.includes('--login');
const logoutOnly = args.includes('--logout');
const urlArg = args.find((a) => /^https?:\/\//i.test(a)) || process.env['XIANSUO_MCP_URL']?.trim() || '';

if (!urlArg) {
  process.stderr.write('[xiansuo-mcp] 用法: node xiansuo-mcp-proxy.mjs [--login|--logout] <https://your-host/mcp>\n');
  process.exit(1);
}

if (logoutOnly) {
  clearStoredToken(urlArg);
  clearLoginPromptState(urlArg);
  process.stderr.write(`[xiansuo-mcp] 已清除本机 OAuth 缓存凭证与弹窗冷却状态：${urlArg}\n`);
  process.exit(0);
}

const client = new McpOAuthProxyClient(urlArg);

if (loginOnly) {
  try {
    const res = await client.sendJsonRpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      },
      { forceLogin: true },
    );
    const tools = res?.[0]?.result?.tools;
    const count = Array.isArray(tools) ? tools.length : 0;
    process.stdout.write(`OK tools=${count}\n`);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`[xiansuo-mcp] 授权失败：${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let writeQueue = Promise.resolve();

function writeOut(obj) {
  writeQueue = writeQueue.then(() => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  });
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  void (async () => {
    try {
      const responses = await handleProxyJsonRpcWithMcpApp(
        msg,
        (upstreamMsg) => client.sendJsonRpc(upstreamMsg),
        { mcpUrl: urlArg },
      );
      for (const r of responses) {
        writeOut(r);
      }
    } catch (e) {
      if (msg && typeof msg === 'object' && msg.id !== undefined) {
        writeOut({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32000,
            message: e instanceof Error ? e.message : String(e),
          },
        });
      } else {
        process.stderr.write(`[xiansuo-mcp] 请求异常：${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
  })();
});
