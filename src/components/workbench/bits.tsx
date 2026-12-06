import { CheckCircle2, CircleDot, Hand, Loader, PauseCircle, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { STAGE_LABEL, type Stage } from '@/lib/task-tree';

// 共同状态的图标和颜色：五种状态在所有页面长得一样，不用读字也能分辨。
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
