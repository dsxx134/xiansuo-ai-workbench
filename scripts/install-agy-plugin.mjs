// 跨平台安装 / 卸载 Antigravity 原生「线索 AI 工作台」插件（支持 macOS / Linux / Windows）。
// 用法：
//   node scripts/install-agy-plugin.mjs [--cleanup-legacy]
//   node scripts/install-agy-plugin.mjs --cleanup-legacy --mcp-url https://your-host/mcp
//   node scripts/install-agy-plugin.mjs --dir <目标插件目录> [--mcp-url <url> --mcp-config <path>]
//   node scripts/install-agy-plugin.mjs --uninstall
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'plugins', 'xiansuo-workbench');
const defaultTarget = join(homedir(), '.gemini', 'config', 'plugins', 'xiansuo-workbench');
const defaultMcpConfig = join(homedir(), '.gemini', 'config', 'mcp_config.json');
const legacyRuleFile = join(homedir(), '.gemini', 'config', 'rules', 'xiansuo-workbench-first.md');

const args = process.argv.slice(2);
function flagValue(name) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
}

const uninstall = args.includes('--uninstall');
const cleanupLegacy = args.includes('--cleanup-legacy');
const eagerDelta = args.includes('--eager');
const customDir = flagValue('--dir');
const mcpUrl = flagValue('--mcp-url').trim();
const mcpName = flagValue('--mcp-name').trim() || 'xiansuo-ai';
const customMcpConfig = flagValue('--mcp-config');
const targetDir = customDir ? resolve(customDir) : defaultTarget;
const mcpConfigPath = customMcpConfig ? resolve(customMcpConfig) : defaultMcpConfig;

if (uninstall) {
  await rm(targetDir, { recursive: true, force: true });
  console.log(`已卸载 Antigravity 插件：${targetDir}`);
  process.exit(0);
}

if (!existsSync(join(srcDir, 'plugin.json'))) {
  console.error(`找不到插件源码目录：${srcDir}`);
  process.exit(1);
}

await mkdir(dirname(targetDir), { recursive: true });
await rm(targetDir, { recursive: true, force: true });
await cp(srcDir, targetDir, { recursive: true });

if (cleanupLegacy && existsSync(legacyRuleFile)) {
  await rm(legacyRuleFile, { force: true });
  console.log(`已清理旧的零散规则文件（已收编进插件）：${legacyRuleFile}`);
}

if (mcpUrl) {
  if (!/^https?:\/\//i.test(mcpUrl)) {
    console.error(`无效的 --mcp-url（需以 http:// 或 https:// 开头）：${mcpUrl}`);
    process.exit(1);
  }
  await mkdir(dirname(mcpConfigPath), { recursive: true });
  let cfg = {};
  if (existsSync(mcpConfigPath)) {
    try {
      const parsed = JSON.parse(await readFile(mcpConfigPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed;
    } catch {
      cfg = {};
    }
  }
  const servers =
    cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers)
      ? { ...cfg.mcpServers }
      : {};
  const proxyScript = join(targetDir, 'scripts', 'xiansuo-mcp-proxy.mjs');
  servers[mcpName] = {
    command: 'node',
    args: [proxyScript, mcpUrl],
    ...(eagerDelta ? { tools: { sync_workbench_delta: { eager: true } } } : {}),
  };
  const nextCfg = { ...cfg, mcpServers: servers };
  const tmpPath = `${mcpConfigPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(nextCfg, null, 2)}\n`, 'utf8');
  await rename(tmpPath, mcpConfigPath);
  console.log(`已配置自动 OAuth 跳转 MCP 代理（${mcpName} -> ${mcpUrl}）：${mcpConfigPath}`);
}

console.log(`已安装 Antigravity 插件到：${targetDir}`);
console.log('包含能力：rules/AGENTS.md + skills/xiansuo-workbench-commander + hooks.json + scripts/xiansuo-mcp-proxy.mjs');
if (!mcpUrl) {
  console.log('提示：如需为云端工作台启用「未授权自动弹浏览器 OAuth 登录 + 60 天自动续期」，可加参数：--mcp-url https://你的工作台域名/mcp');
}
