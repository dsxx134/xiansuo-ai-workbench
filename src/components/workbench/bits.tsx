import { Check, CheckCircle2, Circle, CircleDashed, CircleDot, Eye, FlaskConical, Hand, Loader, PauseCircle, RotateCcw, XCircle, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useState } from 'react';
import {
  STAGE_LABEL, WORKFLOW_STATUS_GROUP_LABEL, WORKFLOW_STATUS_LABEL, WORKFLOW_STATUSES, WORKFLOW_STATUS_GROUP,
  resolveWorkflowStatus, type Layout, type Stage, type WorkflowStatus, type WorkflowStatusGroup,
} from '@/lib/task-tree';

// 共同状态的图标和颜色：五种引擎状态在所有页面长得一样，不用读字也能分辨。
const STAGE_STYLE: Record<Stage, { icon: LucideIcon; tone: string; soft: string }> = {
  confirm: { icon: Hand, tone: 'text-attention', soft: 'bg-attention-soft text-attention-foreground' },
  decide: { icon: CircleDot, tone: 'text-attention', soft: 'bg-attention-soft text-attention-foreground' },
  running: { icon: Loader, tone: 'text-primary', soft: 'bg-primary-soft text-accent-foreground' },
  paused: { icon: PauseCircle, tone: 'text-muted-foreground', soft: 'bg-muted text-muted-foreground' },
  done: { icon: CheckCircle2, tone: 'text-success', soft: 'bg-success-soft text-success' },
};
export function StageIcon({ stage, className = 'size-4' }: { stage: Stage; className?: string }) {
  const s = STAGE_STYLE[stage]; const Icon = s.icon;
  return <Icon className={`${className} shrink-0 ${s.tone}`} aria-label={STAGE_LABEL[stage]} />;
}
export function StageBadge({ stage }: { stage: Stage }) {
  const s = STAGE_STYLE[stage]; const Icon = s.icon;
  return <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ${s.soft}`}><Icon className="size-3" aria-hidden />{STAGE_LABEL[stage]}</span>;
}

// HiFox 风格任务工作流状态（待处理 / 待开始 / 进行中 / 待测试 / 待验收 / 已完成 / 已取消）。
export const WORKFLOW_STATUS_STYLE: Record<WorkflowStatus, { icon: LucideIcon; tone: string; pill: string }> = {
  backlog: { icon: CircleDashed, tone: 'text-slate-500', pill: 'border-slate-200 bg-slate-100/90 text-slate-700 hover:bg-slate-200/70' },
  todo: { icon: Circle, tone: 'text-sky-600', pill: 'border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100' },
  in_progress: { icon: CircleDot, tone: 'text-primary', pill: 'border-primary/25 bg-primary-soft text-primary hover:bg-primary/15' },
  testing: { icon: FlaskConical, tone: 'text-violet-600', pill: 'border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100' },
  review: { icon: Eye, tone: 'text-amber-600', pill: 'border-attention/35 bg-attention-soft text-attention-foreground hover:bg-attention/20' },
  done: { icon: CheckCircle2, tone: 'text-success', pill: 'border-success/25 bg-success-soft text-success hover:bg-success/15' },
  canceled: { icon: XCircle, tone: 'text-muted-foreground', pill: 'border-border bg-muted text-muted-foreground hover:bg-muted/80' },
};

const GROUP_ORDER: WorkflowStatusGroup[] = ['unstarted', 'active', 'terminal'];

export function WorkflowStatusBadge({
  status,
  stage,
  schedule,
  today,
  derivedOverride,
}: {
  status?: WorkflowStatus | null | undefined;
  stage: Stage;
  schedule?: Pick<Layout, 'startAt' | 'dueDate'> | null | undefined;
  today?: string | undefined;
  derivedOverride?: WorkflowStatus | undefined;
}) {
  const resolved = derivedOverride ?? resolveWorkflowStatus(status, stage, schedule, today);
  const s = WORKFLOW_STATUS_STYLE[resolved];
  const Icon = s.icon;
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${s.pill}`}>
      <Icon className="size-3" aria-hidden />
      {WORKFLOW_STATUS_LABEL[resolved]}
    </span>
  );
}

export function WorkflowStatusPicker({
  status,
  stage,
  schedule,
  today,
  derivedOverride,
  derivedHint,
  disabled = false,
  compact = false,
  onChange,
}: {
  status?: WorkflowStatus | null | undefined;
  stage: Stage;
  schedule?: Pick<Layout, 'startAt' | 'dueDate'> | null | undefined;
  today?: string | undefined;
  derivedOverride?: WorkflowStatus | undefined;
  derivedHint?: string | undefined;
  disabled?: boolean | undefined;
  compact?: boolean | undefined;
  onChange: (next: WorkflowStatus | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const resolved = derivedOverride ?? resolveWorkflowStatus(status, stage, schedule, today);
  const autoBySchedule = !status && !derivedOverride && stage === 'confirm' && resolved === 'in_progress';
  const s = WORKFLOW_STATUS_STYLE[resolved];
  const Icon = s.icon;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-testid="workflow-status-trigger"
          aria-label={`任务状态：${WORKFLOW_STATUS_LABEL[resolved]}，点一下切换`}
          title={
            derivedHint
              ? `状态：${WORKFLOW_STATUS_LABEL[resolved]}（${derivedHint}，点一下可手动调整）`
              : status
                ? `状态：${WORKFLOW_STATUS_LABEL[resolved]}（手动设定，点一下切换）`
                : autoBySchedule
                  ? `状态：${WORKFLOW_STATUS_LABEL[resolved]}（已到计划开始日，自动进入进行中，点一下可改）`
                  : `状态：${WORKFLOW_STATUS_LABEL[resolved]}（按步骤与日期自动判断，点一下可改）`
          }
          onClick={(e) => e.stopPropagation()}
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border font-medium transition-colors ${s.pill} ${
            compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-0.5 text-[11px]'
          } disabled:opacity-50`}
        >
          <Icon className="size-3 shrink-0" aria-hidden />
          <span>{WORKFLOW_STATUS_LABEL[resolved]}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-52 p-2 text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-2">
          {GROUP_ORDER.map((grp) => (
            <div key={grp}>
              <p className="px-2 pb-1 text-[10px] font-medium text-muted-foreground">{WORKFLOW_STATUS_GROUP_LABEL[grp]}</p>
              <div className="space-y-0.5">
                {WORKFLOW_STATUSES.filter((ws) => WORKFLOW_STATUS_GROUP[ws] === grp).map((ws) => {
                  const style = WORKFLOW_STATUS_STYLE[ws];
                  const ItemIcon = style.icon;
                  const active = resolved === ws;
                  return (
                    <button
                      key={ws}
                      type="button"
                      data-testid={`workflow-status-opt-${ws}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onChange(ws);
                        setOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        active ? 'bg-primary-soft font-medium text-primary' : 'text-foreground hover:bg-muted'
                      }`}
                    >
                      <ItemIcon className={`size-3.5 shrink-0 ${style.tone}`} />
                      <span className="flex-1">{WORKFLOW_STATUS_LABEL[ws]}</span>
                      {active && <Check className="size-3.5 text-primary" />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        {status && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onChange(null);
              setOpen(false);
            }}
            className="mt-2 flex w-full items-center gap-1.5 border-t border-border pt-2 px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="size-3" />
            恢复按步骤与日期自动判断
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}
// 步骤进度条：一格一步，做完的填满。
export function StepBar({ done, total }: { done: number; total: number }) {
  if (!total) return null;
  return <span className="flex items-center gap-0.5" role="img" aria-label={`已完成 ${done}/${total} 步`}>{Array.from({ length: Math.min(total, 12) }, (_, i) => <span key={i} className={`h-1.5 w-3.5 rounded-full ${i < done ? 'bg-primary' : 'bg-border'}`} />)}</span>;
}
// 每个板块统一的页头：图标、名称、一句话，右边最多放一个主操作。
export function PageHeader({ icon: Icon, title, hint, children }: { icon: LucideIcon; title: string; hint: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-primary-soft text-primary"><Icon className="size-5" /></span>
        <div className="min-w-0"><h1 className="text-2xl font-semibold tracking-tight">{title}</h1><p className="text-sm text-muted-foreground">{hint}</p></div>
      </div>
      {children}
    </header>
  );
}
