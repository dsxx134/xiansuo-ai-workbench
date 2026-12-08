import { Link } from '@tanstack/react-router';
import { ArrowUpRight, MapPin } from 'lucide-react';
import { useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { DeliverableBoard, DeliverableDest } from '@/lib/deliverable-dest';

const TONE: Record<DeliverableBoard, string> = {
  knowledge: 'bg-primary-soft text-primary',
  sop: 'bg-sky-100 text-sky-800',
  skill: 'bg-violet-100 text-violet-800',
  unset: 'bg-attention-soft text-attention-foreground',
  task: 'bg-muted text-muted-foreground',
};

// 「最后准备交给你」每条末尾的沉淀去向角标：明确落在知识库 / 业务 SOP / Skill / 任务成果中的哪一个具体对象。
export function DeliverableDestBadge({
  dest,
  onLocateStep,
}: {
  dest: DeliverableDest;
  onLocateStep?: ((stepIndex: number) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="deliverable-dest-badge"
          aria-label={`沉淀去向：${dest.badge}（${dest.objectName}）`}
          className={`ml-1.5 inline-flex -translate-y-0.5 items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-px align-baseline text-[10px] font-medium leading-4 hover:ring-1 hover:ring-primary ${TONE[dest.board]}`}
        >
          <MapPin className="size-2.5 shrink-0" aria-hidden />
          {dest.badge}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-muted-foreground">产出沉淀去向</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${TONE[dest.board]}`}>
            {dest.boardLabel}
          </span>
        </div>
        <div className="mt-2 space-y-1.5 rounded-xl bg-muted/60 p-2.5 text-foreground">
          <p className="flex items-baseline justify-between gap-2">
            <span className="shrink-0 text-muted-foreground">具体对象</span>
            <span className="min-w-0 truncate font-medium">
              {dest.objectName}
              {dest.outputKind ? ` · ${dest.outputKind}` : ''}
            </span>
          </p>
          {dest.path && (
            <p className="flex items-baseline justify-between gap-2">
              <span className="shrink-0 text-muted-foreground">知识库位置</span>
              <span className="min-w-0 truncate font-medium">知识库 / {dest.path}</span>
            </p>
          )}
          {dest.skillName && (
            <p className="flex items-baseline justify-between gap-2">
              <span className="shrink-0 text-muted-foreground">参考规范</span>
              <span className="min-w-0 truncate">Skill「{dest.skillName}」</span>
            </p>
          )}
          {dest.stepTitle && dest.stepIndex !== undefined && (
            <p className="flex items-baseline justify-between gap-2">
              <span className="shrink-0 text-muted-foreground">对应步骤</span>
              <span className="min-w-0 truncate">第 {dest.stepIndex + 1} 步 · {dest.stepTitle}</span>
            </p>
          )}
        </div>
        <p className="mt-2 leading-relaxed text-muted-foreground">{dest.detail}</p>
        {(dest.stepIndex !== undefined && onLocateStep) || dest.href ? (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
            {dest.stepIndex !== undefined && onLocateStep ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onLocateStep(dest.stepIndex!);
                }}
                className="font-medium text-primary hover:underline"
              >
                定位到第 {dest.stepIndex + 1} 步调整
              </button>
            ) : <span />}
            {dest.href && (
              <Link to={dest.href} className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                去{dest.boardLabel}看看 <ArrowUpRight className="size-3" />
              </Link>
            )}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
