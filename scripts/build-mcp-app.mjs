// 将 plugins/xiansuo-workbench/app-src/main.ts 打包为单文件零外链 MCP App HTML（assets/workbench-app.html）。
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'plugins', 'xiansuo-workbench', 'app-src', 'main.ts');
const outHtml = join(root, 'plugins', 'xiansuo-workbench', 'assets', 'workbench-app.html');

const built = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  write: false,
});

const js = built.outputFiles[0]?.text ?? '';
if (!js) throw new Error('打包 MCP App 脚本失败：输出为空');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>线索 AI 轻看板</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif); background: var(--color-background-primary, #ffffff); color: var(--color-text-primary, #0f172a); font-size: 13px; }
  #app { display: flex; flex-direction: column; height: 100%; }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--color-border-primary, #e2e8f0); background: var(--color-background-secondary, #f8fafc); }
  .brand { display: flex; align-items: center; gap: 7px; font-weight: 600; font-size: 13px; }
  .logo { width: 20px; height: 20px; border-radius: 6px; background: #2563eb; color: #fff; font-size: 11px; display: inline-flex; align-items: center; justify-content: center; }
  .top-actions { display: flex; gap: 5px; }
  .tabs { display: flex; gap: 4px; padding: 6px 10px; border-bottom: 1px solid var(--color-border-primary, #e2e8f0); overflow-x: auto; flex-shrink: 0; }
  .tab { border: 0; background: transparent; color: var(--color-text-secondary, #64748b); font-size: 12px; padding: 5px 9px; border-radius: 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
  .tab:hover { background: var(--color-background-secondary, #f1f5f9); color: var(--color-text-primary, #0f172a); }
  .tab.active { background: var(--color-background-secondary, #e2e8f0); color: var(--color-text-primary, #0f172a); font-weight: 600; }
  .cnt { font-size: 11px; opacity: 0.75; }
  .list { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
  .card { border: 1px solid var(--color-border-primary, #e2e8f0); background: var(--color-background-secondary, #ffffff); border-radius: 10px; padding: 10px 11px; display: flex; flex-direction: column; gap: 6px; }
  .card.warn { border-color: var(--color-border-warning, #f59e0b); }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .card-title { font-weight: 600; line-height: 1.4; word-break: break-word; }
  .pills { display: flex; flex-wrap: wrap; gap: 4px; flex-shrink: 0; }
  .pill { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--color-background-tertiary, #f1f5f9); color: var(--color-text-secondary, #475569); }
  .pill.danger { background: var(--color-background-danger, #fee2e2); color: var(--color-text-danger, #b91c1c); }
  .pill.ok { background: var(--color-background-success, #dcfce7); color: var(--color-text-success, #15803d); }
  .meta { font-size: 12px; color: var(--color-text-secondary, #64748b); line-height: 1.45; word-break: break-word; }
  .muted { opacity: 0.75; }
  .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .mini { border: 1px solid var(--color-border-primary, #cbd5e1); background: var(--color-background-primary, #ffffff); color: var(--color-text-primary, #0f172a); font-size: 11px; padding: 4px 8px; border-radius: 6px; cursor: pointer; }
  .mini:hover { background: var(--color-background-tertiary, #f1f5f9); }
  .mini.primary { border-color: transparent; background: #2563eb; color: #ffffff; }
  .mini.primary:hover { opacity: 0.92; }
  .mini:disabled { opacity: 0.5; cursor: default; }
  .empty { text-align: center; padding: 28px 14px; color: var(--color-text-secondary, #64748b); font-size: 12px; }
  .toast { padding: 6px 12px; font-size: 12px; background: var(--color-background-info, #eff6ff); color: var(--color-text-info, #1d4ed8); border-bottom: 1px solid var(--color-border-primary, #dbeafe); }
  .capture { padding: 10px 12px; border-bottom: 1px solid var(--color-border-primary, #e2e8f0); background: var(--color-background-secondary, #f8fafc); display: flex; flex-direction: column; gap: 6px; }
  .capture input, .capture textarea, .search-row input { width: 100%; border: 1px solid var(--color-border-primary, #cbd5e1); background: var(--color-background-primary, #ffffff); color: var(--color-text-primary, #0f172a); border-radius: 7px; padding: 6px 8px; font-size: 12px; font-family: inherit; }
  .seg { display: inline-flex; gap: 4px; }
  .seg-btn { border: 1px solid var(--color-border-primary, #cbd5e1); background: transparent; color: var(--color-text-secondary, #64748b); font-size: 11px; padding: 3px 8px; border-radius: 6px; cursor: pointer; }
  .seg-btn.active { background: #2563eb; border-color: #2563eb; color: #fff; }
  .search-row { display: flex; gap: 6px; margin-bottom: 4px; }
  .section-label { font-size: 11px; font-weight: 600; color: var(--color-text-secondary, #64748b); padding: 4px 2px 0; }
</style>
</head>
<body>
<div id="app"></div>
<script>${js.replace(/<\/script>/gi, '<\\/script>')}</script>
</body>
</html>
`;

await mkdir(dirname(outHtml), { recursive: true });
await writeFile(outHtml, html, 'utf8');
console.log(`已构建 MCP App 单文件：${outHtml}（${(Buffer.byteLength(html) / 1024).toFixed(1)} KB）`);
