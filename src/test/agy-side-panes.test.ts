import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  handleProxyJsonRpcWithMcpApp,
  OPEN_PANEL_TOOL_NAME,
  WORKBENCH_APP_MIME,
  WORKBENCH_APP_URI,
} from '../../plugins/xiansuo-workbench/scripts/mcp-app-bridge.mjs';

const BRIDGE_SCRIPT = resolve(process.cwd(), 'scripts/xiansuo-bridge.mjs');
const APP_HTML = resolve(process.cwd(), 'plugins/xiansuo-workbench/assets/workbench-app.html');
const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function pickFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

describe('Antigravity 右侧双面板（A: MCP App 轻看板 + B: Sidecar 完整工作台）', () => {
  it('方案 A：代理层注入 open_workbench_panel（aux_pane + global）与 ui:// 单文件资源并聚合工作台数据', async () => {
    expect(existsSync(APP_HTML)).toBe(true);
    const html = readFileSync(APP_HTML, 'utf8');
    expect(html).toContain('线索 AI 轻看板');
    expect(html.length).toBeGreaterThan(3000);

    const mockUpstream = async (msg: { id?: unknown; method?: string; params?: { name?: string } }) => {
      if (msg.method === 'initialize') {
        return [{ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }];
      }
      if (msg.method === 'tools/list') {
        return [{ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_tasks', inputSchema: { type: 'object' } }] } }];
      }
      if (msg.method === 'resources/list') {
        return [{ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }];
      }
      if (msg.method === 'tools/call') {
        const map: Record<string, unknown> = {
          list_tasks: [{ id: 't1', title: '今日朋友圈', status: 'confirming', priority: 'high' }],
          list_sops: [{ id: 's1', title: '不销而销朋友圈日更', status: 'trial', version: 5 }],
          list_knowledge: [{ id: 'k1', title: '产品口径', folder: '我的业务', chars: 520 }],
          list_tuning_notes: [{ id: 'n1', rule: '只列核心观点', status: 'pending', target: 'preference' }],
          list_knowledge_conflicts: [],
        };
        const payload = map[msg.params?.name ?? ''] ?? [];
        return [{ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }];
      }
      return [];
    };

    const init = await handleProxyJsonRpcWithMcpApp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, mockUpstream);
    expect(init[0]?.result?.capabilities?.resources).toBeTruthy();

    const listTools = await handleProxyJsonRpcWithMcpApp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, mockUpstream);
    const panelTool = listTools[0]?.result?.tools?.find((t: { name: string }) => t.name === OPEN_PANEL_TOOL_NAME);
    expect(panelTool?._meta?.ui?.resourceUri).toBe(WORKBENCH_APP_URI);
    expect(panelTool?._meta?.['com.google.antigravity/ui']?.entrypoints).toEqual([
      { type: 'aux_pane', title: '线索 AI 轻看板' },
      { type: 'global', title: '线索 AI 轻看板' },
    ]);

    const listRes = await handleProxyJsonRpcWithMcpApp({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }, mockUpstream);
    expect(listRes[0]?.result?.resources?.[0]?.uri).toBe(WORKBENCH_APP_URI);
    expect(listRes[0]?.result?.resources?.[0]?.mimeType).toBe(WORKBENCH_APP_MIME);

    const readRes = await handleProxyJsonRpcWithMcpApp(
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: WORKBENCH_APP_URI } },
      mockUpstream,
    );
    expect(readRes[0]?.result?.contents?.[0]?.mimeType).toBe(WORKBENCH_APP_MIME);
    expect(readRes[0]?.result?.contents?.[0]?.text).toContain('线索 AI 轻看板');

    const callRes = await handleProxyJsonRpcWithMcpApp(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: OPEN_PANEL_TOOL_NAME, arguments: {} } },
      mockUpstream,
      { mcpUrl: 'https://work.xiansuoai.com/mcp' },
    );
    const sc = callRes[0]?.result?.structuredContent;
    expect(sc?.webUrl).toBe('https://work.xiansuoai.com');
    expect(sc?.tasks).toHaveLength(1);
    expect(sc?.sops).toHaveLength(1);
    expect(sc?.knowledge).toHaveLength(1);
    expect(sc?.tuning).toHaveLength(1);
  });

  it('方案 B：Sidecar 注入 ANTIGRAVITY_SIDECAR_WEB_PORT 后在回环端口提供完整工作台直嵌壳与目标探测', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'xiansuo-sidecar-ui-'));
    tempDirs.push(homeDir);
    const webPort = await pickFreePort();

    const mockApi = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.startsWith('/api/bridge/poll')) {
        res.end(JSON.stringify({ job: null }));
        return;
      }
      res.end(JSON.stringify({ ok: true, cancelJobIds: [] }));
    });
    await new Promise<void>((r) => mockApi.listen(0, '127.0.0.1', r));
    servers.push(mockApi);
    const apiPort = (mockApi.address() as { port: number }).port;

    writeFileSync(
      join(homeDir, 'credentials.json'),
      JSON.stringify({ baseUrl: `http://127.0.0.1:${apiPort}`, token: 'tok-ui-test' }),
    );

    const child = spawn(process.execPath, [BRIDGE_SCRIPT, 'start', '--home', homeDir], {
      stdio: 'ignore',
      env: { ...process.env, PATH: '', HOME: homeDir, ANTIGRAVITY_SIDECAR_WEB_PORT: String(webPort) },
    });

    try {
      let ok = false;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${webPort}/`);
          if (r.ok) {
            const html = await r.text();
            expect(html).toContain('/preload.js');
            expect(html).toContain('线索 AI 工作台');
            const tRes = await fetch(`http://127.0.0.1:${webPort}/__sidecar_api/targets`);
            expect(tRes.ok).toBe(true);
            const tData = (await tRes.json()) as { targets: { id: string; url: string }[] };
            expect(tData.targets.some((x) => x.id === 'local')).toBe(true);
            expect(tData.targets.some((x) => x.id === 'cloud')).toBe(true);
            ok = true;
            break;
          }
        } catch {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      expect(ok).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  }, 15_000);
});
