// Antigravity 原生 MCP App（ui://xiansuo/workbench-panel.html）代理增强层：
// 在 xiansuo-mcp-proxy 中透明挂载「线索 AI 轻看板」工具与 UI 资源（支持右侧 aux_pane 与左侧 global 入口），
// 兼容云端与本机工作台，无需改写后端鉴权或额外端口。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKBENCH_APP_URI = 'ui://xiansuo/workbench-panel.html';
export const WORKBENCH_APP_MIME = 'text/html;profile=mcp-app';
export const OPEN_PANEL_TOOL_NAME = 'open_workbench_panel';

const DEFAULT_HTML_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'workbench-app.html');

export function workbenchAppToolDefinition() {
  return {
    name: OPEN_PANEL_TOOL_NAME,
    title: '线索 AI 轻看板',
    description:
      '打开线索 AI 工作台互动轻看板（支持 Antigravity 右侧辅助栏与左侧全屏入口）：实时查看待办任务、业务 SOP、知识库、偏好与冲突，一键带进当前对话或随手写入工作台。',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['tasks', 'sops', 'knowledge', 'tuning'],
          description: '可选：默认展开的标签页（tasks | sops | knowledge | tuning）',
        },
        query: {
          type: 'string',
          description: '可选：打开知识库标签页时按关键词检索',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: WORKBENCH_APP_URI },
      'ui/resourceUri': WORKBENCH_APP_URI,
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '线索 AI 轻看板' },
          { type: 'global', title: '线索 AI 轻看板' },
        ],
      },
    },
  };
}

export function workbenchAppResourceDescriptor() {
  return {
    uri: WORKBENCH_APP_URI,
    name: '线索 AI 轻看板',
    description: '线索 AI 工作台互动轻看板（支持任务、SOP、知识库、偏好与双向对话联动）',
    mimeType: WORKBENCH_APP_MIME,
    _meta: { ui: { prefersBorder: false } },
  };
}

export function loadWorkbenchAppHtml(overridePath) {
  const target = (overridePath || process.env['XIANSUO_APP_HTML'] || DEFAULT_HTML_PATH).trim();
  if (!existsSync(target)) {
    return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body><p style="padding:16px;font-family:sans-serif">线索 AI 轻看板资源未构建，请运行 node scripts/build-mcp-app.mjs。</p></body></html>';
  }
  return readFileSync(target, 'utf8');
}

function deriveWebUrl(mcpUrl) {
  try {
    const u = new URL(mcpUrl);
    return u.origin;
  } catch {
    return '';
  }
}

function parseUpstreamToolPayload(responses) {
  const first = Array.isArray(responses) ? responses.find((r) => r && typeof r === 'object' && 'result' in r) : null;
  const content = first?.result?.content;
  if (!Array.isArray(content)) return null;
  const txt = content.find((b) => b && b.type === 'text' && typeof b.text === 'string')?.text;
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

async function callUpstreamToolSafe(sendUpstream, idSeed, name, args) {
  try {
    const res = await sendUpstream({
      jsonrpc: '2.0',
      id: idSeed,
      method: 'tools/call',
      params: { name, arguments: args ?? {} },
    });
    return parseUpstreamToolPayload(res);
  } catch {
    return null;
  }
}

export async function handleProxyJsonRpcWithMcpApp(msg, sendUpstream, opts = {}) {
  const method = msg && typeof msg === 'object' ? msg.method : '';
  const id = msg && typeof msg === 'object' ? msg.id : undefined;

  // 1. resources/read -> 直接返回轻看板单文件 HTML（每次打开实时读取）
  if (method === 'resources/read' && msg?.params?.uri === WORKBENCH_APP_URI) {
    return [
      {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: WORKBENCH_APP_URI,
              mimeType: WORKBENCH_APP_MIME,
              text: loadWorkbenchAppHtml(opts.htmlPath),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      },
    ];
  }

  // 1b. resources/list -> 优先合并上游资源，若上游不支持 resources/list 则直接返回轻看板资源
  if (method === 'resources/list') {
    let upstreamList = [];
    try {
      const up = await sendUpstream(msg);
      const first = Array.isArray(up) ? up.find((r) => r && typeof r === 'object' && Array.isArray(r?.result?.resources)) : null;
      if (first) upstreamList = first.result.resources;
    } catch {
      upstreamList = [];
    }
    const hasRes = upstreamList.some((r) => r?.uri === WORKBENCH_APP_URI);
    return [
      {
        jsonrpc: '2.0',
        id,
        result: {
          resources: hasRes ? upstreamList : [...upstreamList, workbenchAppResourceDescriptor()],
        },
      },
    ];
  }

  // 2. tools/call -> open_workbench_panel 聚合拉取工作台实时数据
  if (method === 'tools/call' && msg?.params?.name === OPEN_PANEL_TOOL_NAME) {
    const args = msg.params.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const defaultTab = ['tasks', 'sops', 'knowledge', 'tuning'].includes(args.tab)
      ? args.tab
      : query
        ? 'knowledge'
        : 'tasks';

    const [tasksRaw, sopsRaw, kbRaw, tuningRaw, conflictsRaw] = await Promise.all([
      callUpstreamToolSafe(sendUpstream, `panel-tasks-${Date.now()}`, 'list_tasks', { limit: 30 }),
      callUpstreamToolSafe(sendUpstream, `panel-sops-${Date.now()}`, 'list_sops', {}),
      query
        ? callUpstreamToolSafe(sendUpstream, `panel-kb-${Date.now()}`, 'search_knowledge', { query, limit: 25 })
        : callUpstreamToolSafe(sendUpstream, `panel-kb-${Date.now()}`, 'list_knowledge', { limit: 30 }),
      callUpstreamToolSafe(sendUpstream, `panel-tune-${Date.now()}`, 'list_tuning_notes', {}),
      callUpstreamToolSafe(sendUpstream, `panel-conf-${Date.now()}`, 'list_knowledge_conflicts', {}),
    ]);

    const tasks = Array.isArray(tasksRaw) ? tasksRaw.slice(0, 30) : [];
    const sops = Array.isArray(sopsRaw) ? sopsRaw.slice(0, 30) : [];
    const knowledge = Array.isArray(kbRaw) ? kbRaw.slice(0, 30) : [];
    const tuning = Array.isArray(tuningRaw) ? tuningRaw.slice(0, 30) : [];
    const conflicts = Array.isArray(conflictsRaw) ? conflictsRaw.slice(0, 20) : [];

    const activeTasks = tasks.filter((t) => !t?.sample && t?.status !== 'done' && t?.status !== 'canceled');
    const pendingTuning = tuning.filter((t) => t?.status === 'pending' || !t?.status);
    const openConflicts = conflicts.filter((c) => c?.status !== 'resolved' && c?.status !== 'ignored');

    const summary = `线索 AI 轻看板已刷新：活跃任务 ${activeTasks.length} 件、业务 SOP ${sops.length} 套、知识库 ${knowledge.length} 份、待审偏好 ${pendingTuning.length} 条、待对齐冲突 ${openConflicts.length} 处。`;
    return [
      {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            webUrl: deriveWebUrl(opts.mcpUrl || ''),
            fetchedAt: new Date().toISOString(),
            defaultTab,
            query,
            tasks,
            sops,
            knowledge,
            tuning,
            conflicts,
          },
        },
      },
    ];
  }

  // 3. 转发上游并按需增强 initialize / tools/list / resources/list
  const responses = await sendUpstream(msg);
  if (!Array.isArray(responses)) return responses;

  return responses.map((resp) => {
    if (method === 'resources/list') {
      const list = Array.isArray(resp?.result?.resources) ? resp.result.resources : [];
      const hasRes = list.some((r) => r?.uri === WORKBENCH_APP_URI);
      return {
        jsonrpc: '2.0',
        id: resp?.id ?? id,
        result: {
          resources: hasRes ? list : [...list, workbenchAppResourceDescriptor()],
        },
      };
    }

    if (!resp || typeof resp !== 'object' || !resp.result || typeof resp.result !== 'object') return resp;

    if (method === 'initialize') {
      const caps = resp.result.capabilities && typeof resp.result.capabilities === 'object' ? resp.result.capabilities : {};
      return {
        ...resp,
        result: {
          ...resp.result,
          capabilities: {
            ...caps,
            resources: caps.resources && typeof caps.resources === 'object' ? caps.resources : { listChanged: false },
          },
        },
      };
    }

    if (method === 'tools/list' && Array.isArray(resp.result.tools)) {
      const hasPanel = resp.result.tools.some((t) => t?.name === OPEN_PANEL_TOOL_NAME);
      if (hasPanel) return resp;
      return {
        ...resp,
        result: {
          ...resp.result,
          tools: [...resp.result.tools, workbenchAppToolDefinition()],
        },
      };
    }

    return resp;
  });
}
