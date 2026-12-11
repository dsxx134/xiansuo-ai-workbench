// 线索 AI 工作台 · Antigravity 会话轨迹解析、敏感信息脱敏、MCP 指向检测与僵死收敛检测（零第三方依赖）
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TRACE_LIMIT = 30;
export const DEFAULT_IDLE_GRACE_MS = 15_000;

const TOOL_LABELS = {
  get_task: '读取当前任务',
  list_tasks: '查看任务列表',
  get_task_chat: '读取任务对话',
  submit_task_understanding: '提交对齐理解',
  submit_step_output: '提交步骤成果',
  update_draft_item: '更新草稿卡片',
  fail_task_work: '上报执行阻塞',
  post_workbench_reply: '回传对话回复',
  sync_workbench_delta: '同步工作台增量',
  search_knowledge: '检索知识库',
  list_knowledge: '浏览知识库目录',
  read_knowledge_file: '阅读知识库文档',
  list_sops: '查看业务 SOP',
  get_sop: '读取 SOP 详情',
  list_skills: '查看 Skill 库',
  read_skill: '读取 Skill 规范',
  list_tuning_notes: '查看偏好与调优',
  propose_tuning_note: '提交待确认调优',
  list_knowledge_conflicts: '检查口径冲突',
  read_file: '读取本地文件',
  run_command: '运行本地命令',
  edit_file: '修改本地文件',
  write_file: '写入本地文件',
  search_web: '联网搜索资料',
};

export function redactSensitiveText(input) {
  let text = String(input ?? '');
  if (!text) return '';
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [已脱敏]');
  text = text.replace(/\b(?:xbi|xb)_[A-Za-z0-9._-]{6,}\b/g, '[已脱敏]');
  text = text.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '[已脱敏]');
  text = text.replace(/\b(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})\b/g, '[已脱敏]');
  text = text.replace(/((?:api[_-]?key|secret|token|password|cookie)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[已脱敏]');
  return text;
}

function cleanSnippet(raw, maxLen = 360) {
  const safe = redactSensitiveText(raw)
    .replace(/\r\n/g, '\n')
    .replace(/<\/?(?:USER_REQUEST|SYSTEM_MESSAGE)>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (safe.length <= maxLen) return safe;
  const budget = Math.max(0, maxLen - 1);
  const cut = safe.slice(0, budget);
  const nextChar = safe[budget] ?? '';
  if (cut.includes('\n') && nextChar && nextChar !== '\n') {
    const lastNl = cut.lastIndexOf('\n');
    const tailLine = cut.slice(lastNl + 1).trim();
    if (tailLine.startsWith('|') && lastNl > Math.floor(budget * 0.35)) {
      let trimmed = cut.slice(0, lastNl).trimEnd();
      const lines = trimmed.split('\n');
      if (lines.length >= 2 && /^\|?[\s:-]+\|/.test(lines[lines.length - 1].trim())) {
        lines.pop();
        if (lines.length > 0 && lines[lines.length - 1].trim().startsWith('|')) {
          lines.pop();
        }
        trimmed = lines.join('\n').trimEnd();
      }
      if (trimmed) {
        return trimmed.length + 2 <= maxLen
          ? `${trimmed}\n…`
          : `${trimmed.slice(0, Math.max(0, maxLen - 2))}\n…`;
      }
    }
  }
  return `${cut}…`;
}

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function summarizeToolCall(tc) {
  const rawName = String(tc?.name || '').trim();
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  let toolName = rawName;
  if (rawName === 'call_mcp_tool') {
    const tn = unquoteArg(args.ToolName);
    if (tn) toolName = tn;
  }

  // Antigravity 内部状态工具（update_focus / update_steps）转成干净的一行进展标题，绝不作为工具噪音展示
  if (toolName === 'update_focus') {
    const focus = cleanSnippet(unquoteArg(args.focus), 140);
    return { isFocus: true, title: '当前进展', text: focus };
  }
  if (toolName === 'update_steps') {
    let activeTitle = '';
    try {
      const rawSteps = typeof args.steps === 'string' ? JSON.parse(args.steps) : args.steps;
      if (Array.isArray(rawSteps)) {
        const cur = rawSteps.find((s) => s?.status === 'in_progress');
        if (cur?.title) activeTitle = cleanSnippet(String(cur.title), 120);
      }
    } catch {
      // ignore
    }
    return { isFocus: true, title: '当前步骤', text: activeTitle };
  }

  const zh = TOOL_LABELS[toolName];
  const title = zh || (toolName ? `调用 ${toolName}` : '调用工具');
  let detail = '';
  const summary = unquoteArg(args.toolSummary);
  const query = unquoteArg(args.query);
  const filePath = unquoteArg(args.Path);
  if (summary) {
    detail = cleanSnippet(summary, 140);
  } else if (query) {
    detail = cleanSnippet(query, 120);
  } else if (filePath) {
    detail = path.basename(filePath);
  } else if (rawName === 'call_mcp_tool') {
    detail = toolName;
  }
  return { isFocus: false, title: title.slice(0, 100), text: detail.slice(0, 220) };
}

function safeJsonLines(rawText) {
  const out = [];
  const lines = String(rawText || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // 忽略正在写入半截的尾行
    }
  }
  return out;
}

export function resolveTranscriptPath(conversationId, brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain')) {
  const cid = String(conversationId || '').trim();
  if (!cid || /[\\/\0]/.test(cid) || cid.includes('..')) return '';
  return path.join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
}

export function parseTranscriptLines(rawText, { maxItems = DEFAULT_TRACE_LIMIT } = {}) {
  const entries = safeJsonLines(rawText);
  const items = [];
  let seq = 0;
  const push = (kind, title, text, at, maxLen = 380) => {
    const cleanText = cleanSnippet(text, maxLen);
    const cleanTitle = cleanSnippet(title, 100);
    if (!cleanText && !cleanTitle) return;
    const prev = items[items.length - 1];
    if (prev && prev.kind === kind && prev.title === cleanTitle && prev.text === cleanText) return;
    seq += 1;
    items.push({
      seq,
      kind,
      title: cleanTitle,
      text: cleanText,
      at: String(at || '').slice(0, 40),
    });
  };

  for (const obj of entries) {
    const stepIndex = Number(obj.step_index ?? -1);
    const type = String(obj.type || '');
    const at = String(obj.created_at || '');

    if (type === 'SYSTEM_MESSAGE') continue;

    if (type === 'USER_INPUT') {
      // 跳过第 0 条系统派发大 Prompt，仅映射机主后续纠偏与补充对话
      if (stepIndex <= 0) continue;
      const body = String(obj.content || '').trim();
      if (!body) continue;
      const isSystemDispatch =
        /^你正在(?:通过官方\s*Sidecar\s*接管|执行线索\s*AI\s*工作台派发的)/.test(body) ||
        /【(?:对齐理解规范|步骤执行规范|完整上下文文件)】/.test(body);
      const matchUser =
        /【机主本次(?:发言|补充指令|修改要求与引用资料)】\s*\n?([\s\S]{1,360}?)(?:\n\n【|$)/.exec(body) ||
        /【机主实时纠偏】\s*\n?([\s\S]{1,360}?)(?:\n\n【|$)/.exec(body);
      if (isSystemDispatch) {
        const extracted = matchUser?.[1]?.trim() || '';
        // 纯系统续跑派发且无机主手动输入时，不伪装成机主气泡
        if (!extracted) continue;
        push('user', '机主纠偏 / 补充', extracted, at);
        continue;
      }
      push('user', '机主纠偏 / 补充', matchUser?.[1]?.trim() || body, at);
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const thinking = String(obj.thinking || '').trim();
      if (thinking) {
        push('thinking', '思考过程', thinking, at, 360);
      }
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      if (calls.length > 0) {
        const summarized = calls.map(summarizeToolCall);
        const focusItems = summarized.filter((s) => s.isFocus && s.text);
        for (const f of focusItems) {
          push('status', f.title, f.text, at, 160);
        }
        const realTools = summarized.filter((s) => !s.isFocus);
        for (const t of realTools.slice(0, 4)) {
          push('tool', t.title, t.text, at, 220);
        }
      }
      const content = String(obj.content || '').trim();
      if (content) {
        push('reply', calls.length ? '阶段说明' : 'Agent 回复', content, at, 4000);
      }
      continue;
    }

    if (type === 'GENERIC') {
      const content = String(obj.content || '').trim();
      if (!content) continue;
      const isErr =
        /Encountered error|Command exited with code [1-9]|没找到这件事|Input validation error|Permission denied|ECONNREFUSED/i.test(
          content,
        );
      if (isErr) {
        const errLine =
          content
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) =>
              /Encountered error|没找到这件事|Input validation error|error:|Command exited with code [1-9]|ECONNREFUSED/i.test(
                l,
              ),
            ) || content;
        push('error', '执行遇到阻塞', errLine, at);
      }
    }
  }

  return items.slice(-Math.max(1, maxItems));
}

export function latestTraceProgressText(trace) {
  if (!Array.isArray(trace) || !trace.length) return '';
  for (let i = trace.length - 1; i >= 0; i -= 1) {
    const it = trace[i];
    if (it?.kind === 'status' && it.text) return it.text.slice(0, 120);
    if (it?.kind === 'error' && it.text) return `遇到阻塞：${it.text.slice(0, 100)}`;
    if (it?.kind === 'tool' && it.title) {
      return it.text ? `${it.title} · ${it.text.slice(0, 80)}` : `${it.title}…`;
    }
    if (it?.kind === 'reply' && it.text) return `已输出阶段说明`;
  }
  return '正在思考与处理…';
}

/**
 * 判断 Antigravity 对话是否已经自然结束本轮发言（但未调用 MCP/CLI 交回结果）：
 * - 末条记录为 PLANNER_RESPONSE 且 status === 'DONE'，没有待执行 tool_calls，且有正文输出；
 * - 文件静默时间超过 idleGraceMs，避免工具刚结束毫秒级误判。
 */
export function detectConversationIdleState(
  rawText,
  { nowMs = Date.now(), fileMtimeMs = 0, idleGraceMs = DEFAULT_IDLE_GRACE_MS } = {},
) {
  const entries = safeJsonLines(rawText);
  if (!entries.length) return { finished: false, lastReply: '', lastStepIndex: -1 };
  const last = entries[entries.length - 1];
  const lastStepIndex = Number(last.step_index ?? entries.length - 1);
  if (last.type !== 'PLANNER_RESPONSE') {
    return { finished: false, lastReply: '', lastStepIndex };
  }
  const status = String(last.status || '').toUpperCase();
  const hasToolCalls = Array.isArray(last.tool_calls) && last.tool_calls.length > 0;
  const replyText = cleanSnippet(last.content || '', 600);
  if (status !== 'DONE' || hasToolCalls || !replyText) {
    return { finished: false, lastReply: replyText, lastStepIndex };
  }
  const lastTs = Math.max(fileMtimeMs || 0, Date.parse(String(last.created_at || '')) || 0);
  const quietMs = lastTs > 0 ? nowMs - lastTs : 0;
  return {
    finished: quietMs >= idleGraceMs,
    quietMs,
    lastReply: replyText,
    lastStepIndex,
  };
}

/**
 * 读取本机 Antigravity 的 xiansuo-ai MCP 配置，解析其实际指向的工作台地址（如 https://work.xiansuoai.com/mcp）。
 * 仅提取 URL，绝不返回任何鉴权头或密钥。
 */
export async function detectConfiguredMcpBaseUrl(userHome = os.homedir()) {
  const candidates = [
    path.join(userHome, '.gemini', 'config', 'mcp_config.json'),
    path.join(userHome, '.gemini', 'antigravity', 'mcp_config.json'),
  ];
  for (const cfgPath of candidates) {
    try {
      const raw = await readFile(cfgPath, 'utf8');
      const parsed = JSON.parse(raw);
      const server = parsed?.mcpServers?.['xiansuo-ai'];
      if (!server || typeof server !== 'object') continue;
      if (typeof server.serverUrl === 'string' && /^https?:\/\//i.test(server.serverUrl.trim())) {
        return server.serverUrl.trim();
      }
      if (typeof server.url === 'string' && /^https?:\/\//i.test(server.url.trim())) {
        return server.url.trim();
      }
      if (Array.isArray(server.args)) {
        const hit = server.args.find((a) => typeof a === 'string' && /^https?:\/\//i.test(a.trim()));
        if (hit) return String(hit).trim();
      }
    } catch {
      // 忽略缺失或解析失败的配置文件
    }
  }
  return '';
}
