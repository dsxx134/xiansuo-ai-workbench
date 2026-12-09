// 跨平台安装 / 卸载 Antigravity 原生「线索 AI 工作台」插件（支持 macOS / Linux / Windows）。
// 用法：
//   node scripts/install-agy-plugin.mjs [--cleanup-legacy]
//   node scripts/install-agy-plugin.mjs --dir <目标插件目录>
//   node scripts/install-agy-plugin.mjs --uninstall
import { cp, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'plugins', 'xiansuo-workbench');
const defaultTarget = join(homedir(), '.gemini', 'config', 'plugins', 'xiansuo-workbench');
const legacyRuleFile = join(homedir(), '.gemini', 'config', 'rules', 'xiansuo-workbench-first.md');

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');
const cleanupLegacy = args.includes('--cleanup-legacy');
const dirIdx = args.indexOf('--dir');
const customDir = dirIdx >= 0 ? args[dirIdx + 1] : '';
const targetDir = customDir ? resolve(customDir) : defaultTarget;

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

console.log(`已安装 Antigravity 插件到：${targetDir}`);
console.log('包含能力：rules/AGENTS.md + skills/xiansuo-workbench-commander + hooks.json (SessionStart/PreInvocation/PostToolUse/Stop)');
console.log('提示：你的 xiansuo-ai MCP 连接配置仍保留在 ~/.gemini/config/mcp_config.json，互不耦合。');
