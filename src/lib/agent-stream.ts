// AG-UI 对齐的智能体对话画布纯模型（Agentic Chat Stream / Chat Canvas）：
// - 将底层 BridgeJob.agentTrace 与手动对话消息（workbench_chat_messages）收敛为单一连续回合时间线（Single Timeline）；
// - 每个 Agent 回合天然拆分为「默认折叠的思考与工具链（Chain of Thought + Collapsible Tool Calls）」+「清晰正文回复」；
// - 协议字段对齐 AG-UI（STATE_SNAPSHOT / TURN_UPDATE / RUN_FINISHED），未来可无缝插拔 google-antigravity Python SDK 或任意外部引擎。
import type { BridgeAgentTraceItem, BridgeJob } from './device-bridge';

export type AgUiEventType = 'STATE_SNAPSHOT' | 'TURN_UPDATE' | 'RUN_FINISHED' | 'PING';

export interface AgUiSseEvent {
  type: AgUiEventType;
  taskId: string;
  at: string;
  jobs: BridgeJob[];
}

export interface CanvasThoughtStep {
  seq: number;
  kind: 'thinking' | 'tool' | 'error' | 'status';
  label: string;
  detail: string;
  at: string;
}

export interface CanvasAgentTurn {
  type: 'agent_turn';
  id: string;
  jobId: string;
  turnIndex: number;
  kind: BridgeJob['kind'];
  stepId: string;
  stepLabel: string;
  conversationId: string;
  deviceName: string;
  model: string;
  status: BridgeJob['status'];
  createdAt: string;
  /** 活跃态 1 行焦点标题（优先 update_focus，其次最近工具/状态，绝不铺满英文思考） */
  focusLine: string;
  /** 默认折叠的思考链与工具调用明细 */
  thoughtSteps: CanvasThoughtStep[];
  toolCount: number;
  errorCount: number;
  durationSec?: number | undefined;
  /** 展示给机主的清晰正文回复（Markdown） */
  replyText: string;
  replyAt: string;
  errorText: string;
  sourceMessageId?: string | undefined;
}

export interface CanvasUserMessage {
  type: 'user_message';
  id: string;
  text: string;
  createdAt: string;
  source: 'chat' | 'steering';
  stepLabel?: string | undefined;
}

export interface CanvasChatReply {
  type: 'chat_reply';
  id: string;
  text: string;
  createdAt: string;
  sourceMessageId: string;
}

export type CanvasEntry = CanvasAgentTurn | CanvasUserMessage | CanvasChatReply;

export interface ChatHistoryItem {
  id: string;
  role: 'me' | 'ai';
  text: string;
  created_at: string;
}

export function stepLabelForBridgeJob(job: Pick<BridgeJob, 'kind' | 'stepTitle'>): string {
  if (job.kind === 'task_understand') return '对齐理解';
  if (job.kind === 'task_revise') return job.stepTitle || '单卡改写';
  if (job.kind === 'chat_turn') return '任务对话';
  return job.stepTitle || '步骤执行';
}

function parseTs(iso?: string): number {
  if (!iso) return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

function durationBetween(startIso?: string, endIso?: string): number | undefined {
  const s = parseTs(startIso);
  const e = parseTs(endIso);
  if (!s || !e || e < s) return undefined;
  return Math.max(1, Math.round((e - s) / 1000));
}

function deriveFocusLine(
  job: BridgeJob,
  steps: readonly CanvasThoughtStep[],
  replyText: string,
  isLastTurn: boolean,
): string {
  // 1. 优先取最近一条显式 focus / status（如 update_focus）
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i]!;
    if (s.kind === 'status' && s.detail.trim()) return s.detail.trim();
  }
  // 2. 其次取最近一条工具调用的中文标题
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i]!;
    if (s.kind === 'tool' && s.label.trim()) return `${s.label.trim()}…`;
  }
  // 3. 退回 job.progress（去掉冗长的“已在 Antigravity App 拉起...”前缀）
  if (isLastTurn && job.progress.trim()) return job.progress.trim();
  if (replyText) return '已整理阶段结论';
  if (job.status === 'queued') return job.queueReason || '排队等待桌面 Agent 接单…';
  return `正在处理「${stepLabelForBridgeJob(job)}」…`;
}

function isAutomatedSidecarPrompt(text: string): boolean {
  const s = text.trim();
  return (
    /^你正在(?:通过官方\s*Sidecar\s*接管|执行线索\s*AI\s*工作台派发的)/.test(s) ||
    /【(?:对齐理解规范|步骤执行规范|完整上下文文件)】/.test(s)
  );
}

function pickLongestReply(candidates: readonly (string | null | undefined)[]): string {
  let best = '';
  for (const raw of candidates) {
    const trimmed = (raw ?? '').trim();
    if (trimmed.length > best.length) best = trimmed;
  }
  return best;
}

/**
 * 将单个 BridgeJob 的扁平 agentTrace 按机主插话（kind === 'user'）切分为符合 Antigravity 习惯的连续回合：
 * - 回合 0：AI 开始思考/调工具 → 阶段或最终正文回复
 * - 用户插话：右对齐用户气泡
 * - 回合 1：AI 接着思考/调工具 → 更新回复
 */
export function splitBridgeJobIntoCanvasEntries(job: BridgeJob): CanvasEntry[] {
  const stepLabel = stepLabelForBridgeJob(job);
  const trace = job.agentTrace ?? [];
  const validConv =
    job.conversationId && job.conversationId !== job.taskId && job.conversationId !== job.id
      ? job.conversationId.trim()
      : '';

  if (!trace.length) {
    const fallbackReply =
      job.status === 'done'
        ? pickLongestReply([job.replyPayload?.reply, job.resultSummary])
        : pickLongestReply([job.replyPayload?.reply]);
    const fallbackSteps: CanvasThoughtStep[] = job.logs.map((line, i) => ({
      seq: i + 1,
      kind: 'status',
      label: '执行日志',
      detail: line,
      at: job.startedAt || job.createdAt,
    }));
    const dur = durationBetween(job.startedAt || job.createdAt, job.finishedAt);
    return [
      {
        type: 'agent_turn',
        id: `turn:${job.id}:0`,
        jobId: job.id,
        turnIndex: 0,
        kind: job.kind,
        stepId: job.stepId,
        stepLabel,
        conversationId: validConv,
        deviceName: job.deviceName,
        model: job.model,
        status: job.status,
        createdAt: job.startedAt || job.createdAt,
        focusLine: deriveFocusLine(job, fallbackSteps, fallbackReply, true),
        thoughtSteps: fallbackSteps,
        toolCount: 0,
        errorCount: job.status === 'failed' ? 1 : 0,
        ...(dur !== undefined ? { durationSec: dur } : {}),
        replyText: fallbackReply,
        replyAt: job.finishedAt || job.startedAt || job.createdAt,
        errorText: job.status === 'failed' ? job.error : '',
      },
    ];
  }

  // 按 user 边界分段
  interface RawSegment {
    userItem?: BridgeAgentTraceItem | undefined;
    items: BridgeAgentTraceItem[];
  }
  const segments: RawSegment[] = [];
  let current: RawSegment = { items: [] };

  for (const item of trace) {
    if (item.kind === 'user') {
      if (current.items.length > 0 || current.userItem) {
        segments.push(current);
      }
      // 过滤历史已回填的纯系统续跑大 Prompt，避免伪装成蓝色用户气泡
      current = isAutomatedSidecarPrompt(item.text) ? { items: [] } : { userItem: item, items: [] };
    } else {
      current.items.push(item);
    }
  }
  if (current.items.length > 0 || current.userItem) {
    segments.push(current);
  }

  const out: CanvasEntry[] = [];
  segments.forEach((seg, idx) => {
    const isLast = idx === segments.length - 1;
    if (seg.userItem) {
      out.push({
        type: 'user_message',
        id: `steer:${job.id}:${seg.userItem.seq}`,
        text: seg.userItem.text,
        createdAt: seg.userItem.at || job.startedAt || job.createdAt,
        source: 'steering',
        stepLabel,
      });
    }

    const thoughtSteps: CanvasThoughtStep[] = [];
    const replyParts: string[] = [];
    let replyAt = '';
    let toolCount = 0;
    let errorCount = 0;

    for (const it of seg.items) {
      if (it.kind === 'reply') {
        if (it.text.trim()) {
          replyParts.push(it.text.trim());
          replyAt = it.at || replyAt;
        }
        continue;
      }
      if (it.kind === 'tool') toolCount += 1;
      if (it.kind === 'error') errorCount += 1;
      thoughtSteps.push({
        seq: it.seq,
        kind: it.kind === 'thinking' || it.kind === 'tool' || it.kind === 'error' ? it.kind : 'status',
        label: it.title || (it.kind === 'thinking' ? '思考过程' : it.kind === 'error' ? '执行遇到阻塞' : '处理进度'),
        detail: it.text,
        at: it.at,
      });
    }

    const rawReply = replyParts.join('\n\n').trim();
    const replyText =
      isLast && job.status === 'done'
        ? pickLongestReply([rawReply, job.replyPayload?.reply, job.resultSummary])
        : rawReply;

    if (
      !thoughtSteps.length &&
      !replyText &&
      !(isLast && (job.status === 'running' || job.status === 'queued' || job.status === 'failed'))
    ) {
      return;
    }

    const firstAt = seg.items[0]?.at || seg.userItem?.at || job.startedAt || job.createdAt;
    const lastAt = seg.items[seg.items.length - 1]?.at || job.finishedAt || firstAt;
    const turnStatus: BridgeJob['status'] = isLast ? job.status : 'done';
    const dur = durationBetween(firstAt, isLast && job.finishedAt ? job.finishedAt : lastAt);

    out.push({
      type: 'agent_turn',
      id: `turn:${job.id}:${idx}`,
      jobId: job.id,
      turnIndex: idx,
      kind: job.kind,
      stepId: job.stepId,
      stepLabel,
      conversationId: validConv,
      deviceName: job.deviceName,
      model: job.model,
      status: turnStatus,
      createdAt: firstAt,
      focusLine: deriveFocusLine(job, thoughtSteps, replyText, isLast),
      thoughtSteps,
      toolCount,
      errorCount,
      ...(dur !== undefined ? { durationSec: dur } : {}),
      replyText,
      replyAt: replyAt || lastAt,
      errorText: isLast && job.status === 'failed' ? job.error : '',
    });
  });

  return out;
}

function normText(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function stripTrailingEllipsis(s: string): string {
  return s.replace(/\s+/g, ' ').trim().replace(/…+$/, '').trim();
}

function isSameReplyPrefix(a: string, b: string): boolean {
  const na = stripTrailingEllipsis(a);
  const nb = stripTrailingEllipsis(b);
  if (!na || !nb) return false;
  if (na.slice(0, 120) === nb.slice(0, 120)) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 24 && (na.startsWith(nb) || nb.startsWith(na));
}

/**
 * 合并「选中的步骤 Agent 回合」与「任务对话消息」，生成单一连续时间轴（自动去重同一条用户纠偏/回复）。
 */
export function buildUnifiedChatCanvas(
  jobs: readonly BridgeJob[],
  chatMessages: readonly ChatHistoryItem[],
  opts: { filterJobId?: string | null | undefined } = {},
): CanvasEntry[] {
  const selectedJobs = opts.filterJobId
    ? jobs.filter((j) => j.id === opts.filterJobId)
    : jobs;

  // 按时间正序展开 Agent 回合（旧步骤在上、当前步骤在下，完全符合聊天画布阅读顺序）
  const orderedJobs = [...selectedJobs].sort(
    (a, b) => parseTs(a.startedAt || a.createdAt) - parseTs(b.startedAt || b.createdAt),
  );

  const agentEntries: CanvasEntry[] = [];
  for (const job of orderedJobs) {
    agentEntries.push(...splitBridgeJobIntoCanvasEntries(job));
  }

  // 当仅查看某个具体历史步骤（过滤单步）时，只显示该步骤画布；看「全部对话流」时融合聊天记录并去重
  if (opts.filterJobId && jobs.length > 1) {
    return agentEntries;
  }

  const merged: CanvasEntry[] = [...agentEntries];
  for (const m of chatMessages) {
    const key = normText(m.text);
    const mTs = parseTs(m.created_at);
    if (m.role === 'me') {
      // 如果 agentTrace 里已经记录了同一条机主纠偏，不重复显示两条气泡
      const dup = merged.some(
        (e) =>
          e.type === 'user_message' &&
          normText(e.text) === key &&
          (!mTs || !parseTs(e.createdAt) || Math.abs(parseTs(e.createdAt) - mTs) <= 120_000),
      );
      if (dup) continue;
      merged.push({
        type: 'user_message',
        id: m.id,
        text: m.text,
        createdAt: m.created_at,
        source: 'chat',
      });
    } else {
      // 如果 agent_turn 已经展示了同一段回复前缀，优先用更长的完整正文升级该回合，避免 400 字摘要盖住完整表格
      const matchIdx = merged.findIndex(
        (e) =>
          e.type === 'agent_turn' &&
          Boolean(e.replyText) &&
          isSameReplyPrefix(e.replyText, m.text) &&
          (!mTs || !parseTs(e.replyAt) || Math.abs(parseTs(e.replyAt) - mTs) <= 120_000),
      );
      if (matchIdx >= 0) {
        const existing = merged[matchIdx];
        if (existing && existing.type === 'agent_turn') {
          const fullText = m.text.trim();
          const shouldUpgrade = fullText.length > existing.replyText.trim().length;
          if (shouldUpgrade || !existing.sourceMessageId) {
            merged[matchIdx] = {
              ...existing,
              ...(shouldUpgrade ? { replyText: fullText } : {}),
              ...(existing.sourceMessageId ? {} : { sourceMessageId: m.id }),
            };
          }
        }
        continue;
      }
      merged.push({
        type: 'chat_reply',
        id: m.id,
        text: m.text,
        createdAt: m.created_at,
        sourceMessageId: m.id,
      });
    }
  }

  return merged.sort((a, b) => {
    const ta = parseTs(a.createdAt);
    const tb = parseTs(b.createdAt);
    if (ta !== tb) return ta - tb;
    return 0;
  });
}

/** 生成 1 行符合 Antigravity 习惯的思考链折叠摘要 */
export function summarizeTurnAccordion(turn: Pick<CanvasAgentTurn, 'status' | 'focusLine' | 'toolCount' | 'errorCount' | 'thoughtSteps' | 'durationSec'>): string {
  const parts: string[] = [];
  if (turn.status === 'running' || turn.status === 'queued') {
    const base = turn.focusLine || '正在思考与处理…';
    if (turn.toolCount > 0) parts.push(`已调用 ${turn.toolCount} 次工具`);
    if (turn.errorCount > 0) parts.push(`${turn.errorCount} 处阻塞`);
    return parts.length ? `${base} · ${parts.join(' · ')}` : base;
  }
  if (turn.status === 'failed') {
    const steps = turn.thoughtSteps.length;
    return steps > 0 ? `执行遇到阻塞（共 ${steps} 条过程记录）` : '执行遇到阻塞';
  }
  if (turn.toolCount > 0) parts.push(`调用 ${turn.toolCount} 次工具`);
  else if (turn.thoughtSteps.length > 0) parts.push(`思考 ${turn.thoughtSteps.length} 步`);
  if (turn.durationSec) parts.push(`用时 ${turn.durationSec}s`);
  return parts.length ? `已思考并${parts.join(' · ')}` : '已处理本轮任务';
}

function compactChipLabel(raw: string, maxLen = 12): string {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

/**
 * 基于当前回合状态、最近焦点、工具调用与步骤上下文动态生成 2–3 条中文插话/纠偏建议。
 */
export function buildDynamicSteerChips(
  turn: CanvasAgentTurn,
  ctx?: { stepTitle?: string | undefined; hasQuestions?: boolean | undefined },
): string[] {
  const rawStep = (ctx?.stepTitle || turn.stepLabel || '').trim();
  const shortStep = compactChipLabel(rawStep, 12);
  const stepTag = shortStep ? `「${shortStep}」` : '这一步';

  const latestErrorStep = [...turn.thoughtSteps].reverse().find((s) => s.kind === 'error');
  const latestToolStep = [...turn.thoughtSteps].reverse().find((s) => s.kind === 'tool');
  const focus = (turn.focusLine || '').trim();
  const errBlob = `${turn.errorText || ''} ${latestErrorStep?.detail || ''} ${latestErrorStep?.label || ''}`.toLowerCase();
  const activityBlob = `${focus} ${latestToolStep?.label || ''} ${latestToolStep?.detail || ''} ${rawStep}`.toLowerCase();

  let chips: string[];

  if (turn.status === 'failed' || turn.errorCount > 0) {
    if (/(没找到这件事|mcp|econnrefused|permission|auth|timeout|超时|未登录|连接|鉴权)/.test(errBlob)) {
      chips = [
        `切回本机口径重试${stepTag}`,
        `用 3 点说清卡点原因和缺的前置条件`,
        `先按现有资料出可用结论，卡点单独标出`,
      ];
    } else if (latestToolStep?.label) {
      const toolTag = compactChipLabel(latestToolStep.label, 10);
      chips = [
        `跳过「${toolTag}」，直接按已有上下文给结论`,
        `说清${stepTag}卡在哪里，给我 2 个绕过方案`,
        `先输出已确定的部分，缺口标【待补充】`,
      ];
    } else {
      chips = [
        `换个更直接的思路重跑${stepTag}`,
        `用 3 句话说明卡点，并告诉我需要补什么`,
        `先按现有资料出初稿，未确认项标【待确认】`,
      ];
    }
  } else if (turn.status === 'queued') {
    if (/(离线|并发|排队|串行锁|负载|内存)/.test(focus)) {
      chips = [
        `接单后直奔${stepTag}核心，先给 3 条结论`,
        `接单后只查最关键资料，不要全库泛扫`,
        `接单后按精简大白话输出，少写铺垫`,
      ];
    } else {
      chips = [
        `接单后优先完成${stepTag}的可执行清单`,
        `接单后先按现有资料出初稿，缺口标【待补充】`,
        `接单后把输出压成一页精简大白话版`,
      ];
    }
  } else if (/(读取本地文件|read_file|本地文件|\.(?:ts|tsx|js|mjs|md|json|py)\b|翻文件|目录)/.test(activityBlob)) {
    const fileHint = latestToolStep?.detail && latestToolStep.detail.length <= 22 ? latestToolStep.detail : '';
    chips = [
      fileHint ? `跳过细翻 ${fileHint}，直接给结论清单` : '跳过翻旧文件，直接给结论清单',
      `聚焦${stepTag}，只列最关键的 3 个改动点`,
      `先按现有发现出初稿，缺的标【待补充】`,
    ];
  } else if (/(运行本地命令|run_command|联网搜索|search_web|命令|测试|构建|vitest|tsc|排查)/.test(activityBlob)) {
    chips = [
      `不用跑全量检查了，先回报目前发现的核心问题`,
      `把${stepTag}的排查结果收成 3 条可执行建议`,
      `若卡在环境或命令报错，先停下告诉我怎么处理`,
    ];
  } else if (/(检索知识库|浏览知识库|阅读知识库|search_knowledge|list_knowledge|read_knowledge|知识库|sop|skill|偏好|资料)/.test(activityBlob)) {
    chips = [
      `先按已查到的资料出初稿，缺的标【待补充】`,
      `只留与${stepTag}直接相关的口径，别铺太开`,
      `资料若有冲突，直接并列列出让我拍板`,
    ];
  } else if (/(修改本地文件|写入本地文件|edit_file|write_file|提交步骤成果|更新草稿|起草|撰写|草稿|成稿|输出)/.test(activityBlob)) {
    chips = [
      `把${stepTag}改成精简大白话版，结论放第一行`,
      `多用表格和对比清单，删掉大段铺垫`,
      `拿不准的地方标【待确认】，别替我假设`,
    ];
  } else if (ctx?.hasQuestions || turn.kind === 'task_understand' || rawStep.includes('对齐理解')) {
    chips = [
      `有拿不准的地方直接出选择题让我拍板`,
      `把${stepTag}拆成 3–5 个最省事的步骤`,
      `按我常用口径先出草案，不用反复确认细节`,
    ];
  } else {
    chips = [
      `聚焦${stepTag}，先给 3 条核心结论`,
      `把这一步改成精简大白话版，直接给清单`,
      `先按现有资料出初稿，缺的标【待补充】`,
    ];
  }

  return [...new Set(chips.map((c) => c.trim()).filter(Boolean))].slice(0, 3);
}
