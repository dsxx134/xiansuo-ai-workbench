// Antigravity 原生风格智能体对话画布（Chat Canvas · Chain of Thought + Collapsible Tool Calls）：
// - 无盒中盒、无嵌套滚动条：所有 Agent 回合与机主气泡在同一条连续对话流里顺滑向下展开；
// - 每轮 AI 执行默认收成 1 行平静焦点胶囊（思考链与工具调用默认折叠，点开呈细纵轴手风琴），正文按清晰 Markdown 渲染；
// - 顶部仅在多步骤存在时展示极简 1 行步骤切换条与会话徽章。
import { useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Brain,
  Check,
  ChevronRight,
  Clock3,
  Loader2,
  RotateCcw,
  Sparkles,
  Square,
  Terminal,
} from 'lucide-react';
import {
  buildDynamicSteerChips,
  stepLabelForBridgeJob,
  summarizeTurnAccordion,
  type CanvasAgentTurn,
  type CanvasEntry,
  type CanvasThoughtStep,
} from '@/lib/agent-stream';
import { formatEngineModelLabel, type BridgeJob } from '@/lib/device-bridge';
import { formatJobSessionBadge } from '@/lib/session-cascade';

function formatLocalTime(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(11, 19);
  return new Date(ts).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  // 依次匹配链接 [label](url)、粗体 **x**、行内代码 `x`
  const re = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      tokens.push(text.slice(last, match.index));
    }
    if (match[1] !== undefined && match[2] !== undefined) {
      const label = match[1];
      const href = match[2].trim();
      if (/^https?:\/\//i.test(href)) {
        tokens.push(
          <a
            key={k++}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {label}
          </a>,
        );
      } else {
        tokens.push(
          <span key={k++} className="font-medium text-foreground underline decoration-border underline-offset-2">
            {label}
          </span>,
        );
      }
    } else if (match[3] !== undefined) {
      tokens.push(
        <strong key={k++} className="font-semibold text-foreground">
          {match[3]}
        </strong>,
      );
    } else if (match[4] !== undefined) {
      tokens.push(
        <code key={k++} className="rounded bg-muted px-1 py-0.5 font-mono text-[12px] text-foreground">
          {match[4]}
        </code>,
      );
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) tokens.push(text.slice(last));
  return tokens;
}

/** 轻量安全 Markdown 正文渲染（标题 / 列表 / 表格 / 粗体 / 行内代码 / 链接），彻底告别原始符号糊脸 */
export function CanvasMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Markdown 表格块
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|?[\s:-]+\|/.test((lines[i + 1] ?? '').trim())) {
      const parseCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseCells(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) {
        rows.push(parseCells(lines[i]!));
        i += 1;
      }
      blocks.push(
        <div key={key++} className="my-2 overflow-x-auto rounded-lg border border-border/70">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="bg-muted/60 text-muted-foreground">
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi} className="border-b border-border/70 px-2.5 py-1.5 font-medium">
                    {renderInlineMarkdown(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2.5 py-1.5 align-top text-foreground/90">
                      {renderInlineMarkdown(r[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 标题行
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      blocks.push(
        <p key={key++} className="mt-2.5 text-[13px] font-semibold text-foreground first:mt-0">
          {renderInlineMarkdown(hMatch[2]!)}
        </p>,
      );
      i += 1;
      continue;
    }

    // 无序列表
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={key++} className="my-1.5 space-y-1 pl-4 text-[13px] leading-relaxed text-foreground/90 list-disc">
          {items.map((it, idx) => (
            <li key={idx}>{renderInlineMarkdown(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // 有序列表
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={key++} className="my-1.5 space-y-1 pl-4 text-[13px] leading-relaxed text-foreground/90 list-decimal">
          {items.map((it, idx) => (
            <li key={idx}>{renderInlineMarkdown(it)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // 普通段落
    const para: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !/^(#{1,4}\s+|[-*•]\s+|\d+[.)]\s+|\|)/.test((lines[i] ?? '').trim())
    ) {
      para.push((lines[i] ?? '').trim());
      i += 1;
    }
    blocks.push(
      <p key={key++} className="text-[13px] leading-relaxed text-foreground/90">
        {renderInlineMarkdown(para.join('\n'))}
      </p>,
    );
  }

  return <div className="space-y-1.5 break-words">{blocks}</div>;
}

function ThoughtStepRow({ step, mask }: { step: CanvasThoughtStep; mask: (s: string) => string }) {
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const timeStr = formatLocalTime(step.at);

  if (step.kind === 'error') {
    return (
      <li className="flex items-start gap-1.5 rounded-md bg-destructive/8 px-2 py-1 text-[11px] text-destructive">
        <AlertCircle className="mt-0.5 size-3 shrink-0" />
        <span className="min-w-0 flex-1 break-words">{mask(step.detail || step.label)}</span>
        {timeStr && <span className="shrink-0 tabular-nums opacity-70">{timeStr}</span>}
      </li>
    );
  }

  if (step.kind === 'tool') {
    return (
      <li className="flex items-start gap-1.5 py-0.5 text-[11px] text-muted-foreground">
        <Terminal className="mt-0.5 size-3 shrink-0 text-muted-foreground/75" />
        <span className="min-w-0 flex-1 break-words">
          <span className="font-medium text-foreground/80">{step.label}</span>
          {step.detail && step.detail !== step.label && (
            <span className="ml-1.5 text-muted-foreground">{mask(step.detail)}</span>
          )}
        </span>
        {timeStr && <span className="shrink-0 tabular-nums opacity-60">{timeStr}</span>}
      </li>
    );
  }

  if (step.kind === 'thinking') {
    const clean = mask(step.detail);
    const short = clean.length > 96 && !thoughtOpen;
    return (
      <li className="py-0.5 text-[11px] text-muted-foreground">
        <button
          type="button"
          onClick={() => setThoughtOpen((v) => !v)}
          className="flex w-full items-start gap-1.5 text-left hover:text-foreground"
        >
          <Brain className="mt-0.5 size-3 shrink-0 text-primary/70" />
          <span className={`min-w-0 flex-1 break-words leading-relaxed ${short ? 'line-clamp-2' : 'whitespace-pre-wrap'}`}>
            {clean}
          </span>
          {timeStr && <span className="shrink-0 tabular-nums opacity-60">{timeStr}</span>}
        </button>
      </li>
    );
  }

  return (
    <li className="flex items-start gap-1.5 py-0.5 text-[11px] text-muted-foreground">
      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary/60" />
      <span className="min-w-0 flex-1 break-words text-foreground/85">{mask(step.detail || step.label)}</span>
      {timeStr && <span className="shrink-0 tabular-nums opacity-60">{timeStr}</span>}
    </li>
  );
}

/** Antigravity 风格单回合渲染：1 行默认折叠的思考链手风琴 + 干净 Markdown 正文 */
function AgentTurnItem({
  turn,
  showStepTag,
  mask,
  canSteer,
  hasQuestions,
  onSteerChip,
  renderChatReplyExtra,
}: {
  turn: CanvasAgentTurn;
  showStepTag: boolean;
  mask: (s: string) => string;
  canSteer: boolean;
  hasQuestions?: boolean | undefined;
  onSteerChip?: ((text: string) => void) | undefined;
  renderChatReplyExtra?: ((messageId: string) => ReactNode) | undefined;
}) {
  // 严格遵循 Antigravity 交互：思考与工具链默认折叠，只露 1 行清晰焦点/摘要；点击随时展开细纵轴
  const [open, setOpen] = useState(false);
  const isLive = turn.status === 'running' || turn.status === 'queued';
  const summaryLine = summarizeTurnAccordion(turn);
  const hasSteps = turn.thoughtSteps.length > 0;
  const steerChips =
    canSteer && onSteerChip && (isLive || turn.status === 'failed')
      ? buildDynamicSteerChips(turn, { stepTitle: turn.stepLabel, hasQuestions })
      : [];

  return (
    <article className="space-y-2 py-0.5" data-testid="agent-canvas-turn" data-turn-status={turn.status}>
      {/* 极简步骤锚点（仅在全部流里跨多步骤时轻度标识） */}
      {showStepTag && (
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground/75">{turn.stepLabel}</span>
          {turn.conversationId && (
            <code className="rounded bg-muted/70 px-1 py-0.2 text-[10px]">{turn.conversationId.slice(0, 8)}</code>
          )}
          {turn.model && <span className="opacity-75">· {formatEngineModelLabel(turn.model)}</span>}
        </div>
      )}

      {/* Chain of Thought + Collapsible Tool Calls（1 行胶囊，默认收起） */}
      {(hasSteps || isLive || turn.status === 'failed') && (
        <div className="space-y-1.5">
          <button
            type="button"
            aria-expanded={open}
            disabled={!hasSteps}
            onClick={() => hasSteps && setOpen((v) => !v)}
            data-testid="agent-cot-toggle"
            className={`group flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs transition-colors ${
              hasSteps ? 'hover:bg-muted/60 cursor-pointer' : 'cursor-default'
            } ${
              turn.status === 'failed'
                ? 'text-destructive'
                : isLive
                  ? 'text-primary'
                  : 'text-muted-foreground'
            }`}
          >
            {turn.status === 'running' ? (
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
            ) : turn.status === 'queued' ? (
              <Clock3 className="size-3.5 shrink-0" />
            ) : turn.status === 'failed' ? (
              <AlertCircle className="size-3.5 shrink-0" />
            ) : (
              <Check className="size-3.5 shrink-0 text-emerald-600" />
            )}
            <span className="min-w-0 flex-1 truncate font-medium">{mask(summaryLine)}</span>
            {hasSteps && (
              <ChevronRight
                className={`size-3.5 shrink-0 opacity-70 transition-transform ${open ? 'rotate-90' : ''}`}
              />
            )}
          </button>

          {open && hasSteps && (
            <ol
              data-testid="agent-cot-steps"
              className="ml-2.5 space-y-1 border-l border-border/80 pl-3"
            >
              {turn.thoughtSteps.map((st) => (
                <ThoughtStepRow key={`${st.seq}-${st.kind}`} step={st} mask={mask} />
              ))}
            </ol>
          )}
        </div>
      )}

      {/* 正文回复区（与 Antigravity Chat Canvas 一致，平铺清爽无套壳） */}
      {turn.replyText && (
        <div className="pl-1" data-testid="agent-canvas-reply">
          <CanvasMarkdown text={mask(turn.replyText)} />
          {turn.sourceMessageId && renderChatReplyExtra?.(turn.sourceMessageId)}
        </div>
      )}

      {/* 失败但无正文回复时的清晰原因说明 */}
      {turn.status === 'failed' && !turn.replyText && turn.errorText && (
        <p className="rounded-lg border border-destructive/25 bg-destructive/5 px-2.5 py-2 text-xs leading-relaxed text-destructive">
          {mask(turn.errorText)}
        </p>
      )}

      {/* 运行中或遇到阻塞时的动态上下文快捷纠偏胶囊 */}
      {steerChips.length > 0 && onSteerChip && (
        <div className="flex flex-wrap gap-1.5 pl-1 pt-0.5" data-testid="agent-steer-chips">
          {steerChips.map((chip) => (
            <button
              key={chip}
              type="button"
              data-testid="agent-steer-chip"
              onClick={() => onSteerChip(chip)}
              className="rounded-full border border-border bg-background px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary hover:text-primary"
            >
              {chip}
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

function shortSessionModeLabel(job: Pick<BridgeJob, 'sessionMode' | 'sessionReason'>): string {
  switch (job.sessionMode) {
    case 'reuse_active_job':
    case 'reuse_anchor':
      return '续用';
    case 'fork_runtime':
    case 'fork_side_chat':
      return '子会话';
    case 'rotate_broken':
    case 'rotate_explicit':
      return '已换新';
    case 'new_task_session':
    case 'new_board_session':
      return '新会话';
    default:
      return job.sessionReason?.trim() ? '会话' : '';
  }
}

/** 顶部极简步骤切换条 + 右侧专属 Session 运行态控制栏（计时 / 中止 / 显式单次切内置模型 / 失败重试） */
export function AgentCanvasTopBar({
  jobs,
  primaryJob,
  filterJobId,
  onSelectFilter,
  elapsedSec,
  cancelling = false,
  retrying = false,
  strictLock = false,
  onCancelActive,
  onFallbackBuiltin,
  onRetryActive,
}: {
  jobs: readonly BridgeJob[];
  primaryJob: BridgeJob;
  filterJobId: string | null;
  onSelectFilter: (jobId: string | null) => void;
  elapsedSec?: number | undefined;
  cancelling?: boolean | undefined;
  retrying?: boolean | undefined;
  strictLock?: boolean | undefined;
  onCancelActive?: (() => void) | undefined;
  onFallbackBuiltin?: (() => void) | undefined;
  onRetryActive?: ((opts?: { forceFreshSession?: boolean }) => void) | undefined;
}) {
  const active = (filterJobId ? jobs.find((j) => j.id === filterJobId) : null) ?? primaryJob;
  const isLive = active.status === 'running' || active.status === 'queued';
  const isQueued = active.status === 'queued';
  const isFailedOrCancelled = active.status === 'failed' || active.status === 'cancelled';
  const stepLabel = stepLabelForBridgeJob(active);
  const shortConv =
    active.conversationId && active.conversationId !== active.taskId && active.conversationId !== active.id
      ? active.conversationId.slice(0, 8)
      : '';
  const runtimeLabel =
    active.agentId === 'agy-app' || active.agentId === 'agy'
      ? 'Antigravity'
      : active.agentLabel || active.agentId || 'Antigravity';
  const modelLabel = formatEngineModelLabel(active.model);
  const engineBadgeText = `${runtimeLabel} · ${modelLabel}`;
  const deviceModelShort = active.deviceName ? `${active.deviceName} · ${modelLabel}` : engineBadgeText;
  const sessionModePill =
    active.sessionReason || active.sessionMode
      ? shortSessionModeLabel(active)
      : shortConv
        ? '主会话'
        : '';
  const sessionBadgeFull = sessionModePill ? formatJobSessionBadge(active) : '';
  const showExecBar = isLive && Boolean(onCancelActive || onFallbackBuiltin);
  const showErrorBar = isFailedOrCancelled && Boolean(onRetryActive || onFallbackBuiltin);
  const errorReason = active.error?.trim() || '本次执行已中止';
  const fallbackTitle = strictLock
    ? '当前已锁定主引擎，点击仅本次放行内置 DeepSeek（不会修改主引擎配置）'
    : '仅本次步骤改用内置 DeepSeek 执行';

  return (
    <div className="border-b border-border/70 bg-muted/25 text-[11px]" data-testid="agent-canvas-bar">
      {showExecBar && (
        <div
          className="space-y-1.5 border-b border-primary/15 bg-primary-soft/35 px-3 py-2"
          data-testid="right-session-exec-bar"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                aria-hidden
                className={`size-2 shrink-0 animate-pulse rounded-full ${
                  isQueued ? 'bg-amber-500' : 'bg-emerald-500'
                }`}
              />
              <span className="min-w-0 truncate font-medium text-foreground">
                {isQueued ? `排队中 · ${stepLabel}` : `正在执行 · ${stepLabel}`}
              </span>
            </div>
            {elapsedSec !== undefined && elapsedSec > 0 && (
              <span
                data-testid="right-session-elapsed"
                className="inline-flex shrink-0 items-center rounded-full border border-primary/20 bg-background/90 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-primary"
              >
                已运行 {elapsedSec}s
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[10px] text-muted-foreground">
              <span className="min-w-0 truncate" title={deviceModelShort}>
                {deviceModelShort}
              </span>
              {shortConv && (
                <code className="shrink-0 rounded bg-background/90 px-1 py-0.5 font-mono text-[10px] text-foreground/80">
                  会话 {shortConv}
                </code>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onFallbackBuiltin && (
                <button
                  type="button"
                  data-testid="right-session-fallback-btn"
                  title={fallbackTitle}
                  disabled={cancelling || retrying}
                  onClick={onFallbackBuiltin}
                  className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50"
                >
                  <Sparkles className="size-2.5 shrink-0" />
                  仅这次改用内置 DeepSeek
                </button>
              )}
              {onCancelActive && (
                <button
                  type="button"
                  data-testid="right-session-cancel-btn"
                  disabled={cancelling}
                  onClick={onCancelActive}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:border-destructive/50 hover:text-destructive disabled:opacity-50"
                >
                  <Square className="size-2.5 shrink-0" />
                  {cancelling ? '中止中…' : '中止'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showErrorBar && (
        <div
          className="space-y-1.5 border-b border-destructive/20 bg-destructive/5 px-3 py-2"
          data-testid="right-session-error-bar"
        >
          <div className="flex items-center gap-1.5 text-destructive">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-medium" title={errorReason}>
              {errorReason}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {onRetryActive && (
              <button
                type="button"
                data-testid="right-session-retry-btn"
                disabled={retrying || cancelling}
                onClick={() => onRetryActive({ forceFreshSession: false })}
                className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-0.5 text-[10px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <RotateCcw className="size-2.5 shrink-0" />
                {retrying ? '派发中…' : '重试本步'}
              </button>
            )}
            {onRetryActive && (
              <button
                type="button"
                data-testid="right-session-fresh-retry-btn"
                disabled={retrying || cancelling}
                onClick={() => onRetryActive({ forceFreshSession: true })}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary disabled:opacity-50"
              >
                新开会话重跑
              </button>
            )}
            {onFallbackBuiltin && (
              <button
                type="button"
                data-testid="right-session-fallback-btn"
                title={fallbackTitle}
                disabled={retrying || cancelling}
                onClick={onFallbackBuiltin}
                className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50"
              >
                <Sparkles className="size-2.5 shrink-0" />
                仅这次改用内置 DeepSeek
              </button>
            )}
          </div>
        </div>
      )}

      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <span
          className={`size-1.5 shrink-0 rounded-full ${
            isLive
              ? isQueued
                ? 'animate-pulse bg-amber-500'
                : 'animate-pulse bg-emerald-500'
              : active.status === 'failed'
                ? 'bg-destructive'
                : 'bg-emerald-600'
          }`}
        />
        {jobs.length > 1 ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto" role="tablist" aria-label="按步骤筛选对话流">
            <button
              type="button"
              role="tab"
              aria-selected={filterJobId === null}
              onClick={() => onSelectFilter(null)}
              className={`shrink-0 rounded-md px-1.5 py-0.5 transition-colors ${
                filterJobId === null ? 'bg-background font-medium text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              全部
            </button>
            {jobs.slice(0, 4).map((j) => {
              const picked = filterJobId === j.id;
              return (
                <button
                  key={j.id}
                  type="button"
                  role="tab"
                  aria-selected={picked}
                  onClick={() => onSelectFilter(picked ? null : j.id)}
                  className={`max-w-[116px] shrink-0 truncate rounded-md px-1.5 py-0.5 transition-colors ${
                    picked ? 'bg-background font-medium text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {stepLabelForBridgeJob(j)}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {stepLabel}
          </span>
        )}
        <span
          data-testid="agent-canvas-engine-badge"
          title={active.deviceName ? `${engineBadgeText} · ${active.deviceName}` : engineBadgeText}
          className="max-w-[152px] shrink-0 truncate rounded bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-foreground/85 ring-1 ring-border/60"
        >
          {engineBadgeText}
        </span>
        {shortConv && (
          <code className="shrink-0 rounded bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {shortConv}
          </code>
        )}
        {sessionModePill && (
          <span
            data-testid="agent-canvas-session-mode"
            title={sessionBadgeFull || active.sessionReason || sessionModePill}
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              active.sessionMode === 'rotate_broken' || active.sessionMode === 'rotate_explicit'
                ? 'bg-attention-soft text-attention-foreground'
                : active.sessionMode === 'fork_runtime' || active.sessionMode === 'fork_side_chat'
                  ? 'bg-primary-soft text-primary'
                  : 'bg-background text-muted-foreground ring-1 ring-border/50'
            }`}
          >
            {sessionModePill}
          </span>
        )}
      </div>
    </div>
  );
}

/** 统一单流渲染器：把 Agent 回合、机主纠偏气泡、工作台提案回复渲染在同一条滚轴里 */
export function AgentChatCanvasList({
  entries,
  multiStep,
  mask,
  canSteer,
  hasQuestions,
  onSteerChip,
  renderChatReplyExtra,
}: {
  entries: readonly CanvasEntry[];
  multiStep: boolean;
  mask: (s: string) => string;
  canSteer: boolean;
  hasQuestions?: boolean | undefined;
  onSteerChip?: ((text: string) => void) | undefined;
  renderChatReplyExtra?: ((messageId: string) => ReactNode) | undefined;
}) {
  return (
    <div className="space-y-3" data-testid="agent-chat-canvas">
      {entries.map((entry) => {
        if (entry.type === 'user_message') {
          return (
            <div key={entry.id} className="ml-6 flex justify-end">
              <div className="inline-block max-w-full rounded-2xl rounded-br-md bg-primary px-3 py-2 text-[13px] leading-relaxed text-primary-foreground">
                <p className="whitespace-pre-wrap break-words">{mask(entry.text)}</p>
              </div>
            </div>
          );
        }
        if (entry.type === 'chat_reply') {
          return (
            <div key={entry.id} className="mr-2 pl-1">
              <CanvasMarkdown text={mask(entry.text)} />
              {renderChatReplyExtra?.(entry.sourceMessageId)}
            </div>
          );
        }
        return (
          <AgentTurnItem
            key={entry.id}
            turn={entry}
            showStepTag={multiStep && entry.turnIndex === 0}
            mask={mask}
            canSteer={canSteer}
            hasQuestions={hasQuestions}
            onSteerChip={onSteerChip}
            renderChatReplyExtra={renderChatReplyExtra}
          />
        );
      })}
    </div>
  );
}
