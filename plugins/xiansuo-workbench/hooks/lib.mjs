import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const WORKBENCH_WRITE_TOOLS = new Set([
  'sync_workbench_delta',
  'create_knowledge_file',
  'update_knowledge_file',
  'propose_tuning_note',
  'create_task',
  'attach_task_context',
  'submit_step_output',
  'submit_task_understanding',
  'update_draft_item',
  'draft_sop',
  'save_skill',
  'post_workbench_reply',
  'propose_knowledge_category',
  'restore_knowledge_file',
]);

const HARD_SYNC_INTENT_RE =
  /(同步(?:进|到)?工作台|写(?:进|入)(?:工作台|知识库)|记(?:进|入|到)(?:工作台|知识库)|留作样张|建个任务|加个任务|客户画像|成交话术|话术|朋友圈|逐字稿|沙龙|定价|报价|客单价|卖点|以后(?:都|统一|全部|默认|按|改|别|不要)|记住.{0,12}(?:规则|风格|写法|口径|偏好)|别再(?:写|用|加)|改成.{0,12}(?:风格|语气|口径))/i;

const SOFT_WORKBENCH_RE = /(工作台|知识库|任务清单|业务\s*SOP|调优|排期|xiansuo-ai|sync_workbench_delta|propose_tuning_note)/i;

const CODING_HINT_RE =
  /\.(?:tsx?|jsx?|mjs|cjs|py|ps1|sh|sql|css|jsonc?)\b|vitest|playwright|\btsc\b|eslint|prettier|git\s+(?:status|diff|commit|push|pull|checkout)|PR\s*#|npm\s+run|\bbun\s+|node_modules|localhost:\d+|stack\s*trace|deploy-run|hooks\.json|plugin\.json|TypeError|SyntaxError|ReferenceError|EPERM|EINVAL/;

export function classifyPromptForWorkbench(rawPrompt) {
  const text = String(rawPrompt ?? '').trim().slice(0, 4000);
  if (!text) return { shouldTrack: false, signals: [], reason: 'empty' };

  const hardHit = HARD_SYNC_INTENT_RE.exec(text);
  const codingHit = CODING_HINT_RE.test(text);
  if (codingHit && !hardHit) {
    return { shouldTrack: false, signals: [], reason: 'coding_context' };
  }

  const softHit = SOFT_WORKBENCH_RE.exec(text);
  if (hardHit || softHit) {
    const signals = [hardHit?.[0], softHit?.[0]].filter(Boolean);
    return { shouldTrack: true, signals, reason: 'business_or_workbench_increment' };
  }
  return { shouldTrack: false, signals: [], reason: 'no_increment_signal' };
}

export function extractWriteToolFromCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name ?? '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  if (rawName === 'call_mcp_tool' || rawName === 'mcp_tool') {
    const server = String(args.ServerName ?? args.serverName ?? args.server_name ?? '').trim();
    const tool = String(args.ToolName ?? args.toolName ?? args.tool_name ?? '').trim();
    if (/xiansuo/i.test(server) && WORKBENCH_WRITE_TOOLS.has(tool)) {
      return tool;
    }
    return null;
  }

  const normalized = rawName.includes('__') ? rawName.split('__').pop() ?? rawName : rawName;
  if (WORKBENCH_WRITE_TOOLS.has(normalized)) return normalized;
  if (/^mcp_.*xiansuo/i.test(rawName)) {
    for (const tool of WORKBENCH_WRITE_TOOLS) {
      if (rawName.endsWith(`_${tool}`)) return tool;
    }
  }
  return null;
}

export function hasSyncReceipt(text) {
  const s = String(text ?? '');
  return /已同步工作台|已记入工作台|未改动工作台|无需写入工作台|工作台同步回执|本轮无新增业务增量|无增量业务内容/.test(s);
}

export function defaultSnapshotPath() {
  const dataRoot =
    process.env['XIANSHUO_DATA_DIR']?.trim()
    || join(process.env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config'), 'xiansuo-workbench');
  return join(dataRoot, 'agent-snapshot.json');
}

export function loadSnapshotSummary(snapshotPath = defaultSnapshotPath(), nowMs = Date.now()) {
  try {
    if (!existsSync(snapshotPath)) return '';
    const st = statSync(snapshotPath);
    if (st.size > 64_000) return '';
    const parsed = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return '';
    const updatedMs = Date.parse(String(parsed.updatedAt ?? ''));
    if (Number.isFinite(updatedMs) && nowMs - updatedMs > 7 * 24 * 60 * 60 * 1000) return '';

    const lines = [];
    const activeCount = Number(parsed.activeTasksCount ?? 0);
    const pendingTuning = Number(parsed.pendingTuningCount ?? 0);
    lines.push(`本机工作台快照：未完成任务 ${activeCount} 件，待确认调优 ${pendingTuning} 条`);
    if (Array.isArray(parsed.activeTasks) && parsed.activeTasks.length) {
      const titles = parsed.activeTasks.slice(0, 3).map((t) => `「${String(t.title ?? '').slice(0, 24)}」`).join('、');
      lines.push(`当前活跃任务：${titles}`);
    }
    if (Array.isArray(parsed.sops) && parsed.sops.length) {
      const names = parsed.sops.slice(0, 5).map((s) => `《${String(s.title ?? '').slice(0, 20)}》`).join('、');
      lines.push(`常用业务 SOP：${names}`);
    }
    if (Array.isArray(parsed.folders) && parsed.folders.length) {
      lines.push(`知识库目录：${parsed.folders.slice(0, 8).join(' / ')}`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

export function stateFilePath(artifactDirectoryPath) {
  const base = typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim()
    ? artifactDirectoryPath.trim()
    : tmpdir();
  return join(base, 'scratch', '.xiansuo_turn_state.json');
}

export function readTurnState(filePath, conversationId) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (conversationId && raw.conversationId && raw.conversationId !== conversationId) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeTurnState(filePath, state) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(state), 'utf8');
  } catch {
    // 钩子状态文件写入失败按 fail-open 处理
  }
}

function extractTextFromTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string') {
    return entry.content;
  }
  if (typeof entry.text === 'string' && (entry.role === 'assistant' || entry.role === 'model')) {
    return entry.text;
  }
  if (entry.plannerResponse && typeof entry.plannerResponse.response === 'string') {
    return entry.plannerResponse.response;
  }
  if ((entry.role === 'assistant' || entry.role === 'model') && typeof entry.content === 'string') {
    return entry.content;
  }
  if ((entry.role === 'assistant' || entry.role === 'model') && Array.isArray(entry.content)) {
    return entry.content
      .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (entry.message && typeof entry.message === 'object') {
    return extractTextFromTranscriptEntry(entry.message);
  }
  return '';
}

export function readLastAssistantTextFromTranscript(transcriptPath) {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return '';
    const st = statSync(transcriptPath);
    if (!st.size) return '';
    const maxBytes = 128 * 1024;
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry?.type === 'USER_INPUT' || entry?.role === 'user') break;
        const text = extractTextFromTranscriptEntry(entry);
        if (text.trim()) return text;
      } catch {
        // 跳过不完整首行或非 JSON 行
      }
    }
    return '';
  } catch {
    return '';
  }
}

export function handleSessionStart(_payload, opts = {}) {
  const summary = opts.snapshotSummary !== undefined
    ? opts.snapshotSummary
    : loadSnapshotSummary(opts.snapshotPath);
  const lines = [
    '[线索 AI 工作台插件已启用]',
    '规则摘要：涉及业务运营、写文案、排期建任务、改稿偏好或新增业务口径时，先查工作台真源，再优先通过 xiansuo-ai MCP 工具 sync_workbench_delta（或 post_workbench_reply 的 deltas）单次显式回写；写完用一行极简提示交代即可（如「✅ 已同步工作台：…」），不写冗长内部腔。纯底层代码修改不打扰。',
  ];
  if (summary) lines.push(summary);
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: lines.join('\n'),
        },
      },
    ],
  };
}

export function handlePreInvocation(payload, _opts = {}) {
  const inv = Number(payload?.invocationNum ?? 0);
  if (inv !== 0) return {};

  const cls = classifyPromptForWorkbench(payload?.lastUserInput ?? '');
  const statePath = stateFilePath(payload?.artifactDirectoryPath);
  writeTurnState(statePath, {
    conversationId: String(payload?.conversationId ?? ''),
    shouldTrack: cls.shouldTrack,
    signals: cls.signals,
    writeToolsCalled: [],
    updatedAt: new Date().toISOString(),
  });

  if (!cls.shouldTrack) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: [
            `[工作台增量提醒 | 命中：${cls.signals.join('、')}]`,
            '1. 禁止只在聊天里口头答应而不写入工作台。',
            '2. 凡本轮包含新业务事实、客户口径、改稿偏好、夸奖样张或排期任务，回复前先调用 sync_workbench_delta（或对应工作台写入 MCP）同步，且不代人确认/固化/删库。',
            '3. 同步完成后在回复里用一行极简提示带过即可（如「✅ 已同步工作台：…」；若纯讨论确无增量，顺手带一句「无需写入工作台」），不要堆内部汇报腔。',
          ].join('\n'),
        },
      },
    ],
  };
}

export function handlePostToolUse(payload) {
  if (payload?.error) return {};
  const toolName = extractWriteToolFromCall(payload?.toolCall);
  if (!toolName) return {};

  const statePath = stateFilePath(payload?.artifactDirectoryPath);
  const convId = String(payload?.conversationId ?? '');
  const prev = readTurnState(statePath, convId) ?? {
    conversationId: convId,
    shouldTrack: false,
    signals: [],
    writeToolsCalled: [],
  };
  const nextTools = Array.isArray(prev.writeToolsCalled) ? [...prev.writeToolsCalled] : [];
  if (!nextTools.includes(toolName)) nextTools.push(toolName);
  writeTurnState(statePath, {
    ...prev,
    conversationId: convId,
    writeToolsCalled: nextTools,
    updatedAt: new Date().toISOString(),
  });
  return {};
}

export function handleStop(payload) {
  const reason = String(payload?.terminationReason ?? 'NO_TOOL_CALL');
  if (reason && reason !== 'NO_TOOL_CALL') return { decision: '' };
  if (payload?.continuationActive) return { decision: '' };

  const statePath = stateFilePath(payload?.artifactDirectoryPath);
  const convId = String(payload?.conversationId ?? '');
  const state = readTurnState(statePath, convId);
  if (!state?.shouldTrack) return { decision: '' };

  if (Array.isArray(state.writeToolsCalled) && state.writeToolsCalled.length > 0) {
    return { decision: '' };
  }

  const lastReply = readLastAssistantTextFromTranscript(payload?.transcriptPath);
  if (hasSyncReceipt(lastReply)) return { decision: '' };

  return {
    decision: 'continue',
    reason:
      '本轮识别到业务/工作台增量信号，但尚未调用任何 xiansuo-ai 写入工具，回复中也未交代是否已同步工作台。若存在新增业务口径、偏好或排期，请立即调用 sync_workbench_delta 写回并在回复里用一行极简提示说明（如「✅ 已同步工作台：…」）；如确属纯讨论无需落库，补一句「无需写入工作台」即可。',
  };
}
