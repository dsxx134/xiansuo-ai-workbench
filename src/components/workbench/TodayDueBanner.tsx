// 首页（默认折叠紧凑单行胶囊）与任务清单顶部（默认展开折叠卡）共用的「今日待开工」提醒组件。
import { Link } from '@tanstack/react-router';
import { AlarmClock, ArrowRight, CalendarClock, ChevronRight, Hand } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import {
  ancestorPath,
  deferScheduleToTomorrow,
  formatScheduleLabel,
  scheduleBucketOf,
  type LayoutChange,
  type TreeTask,
} from '@/lib/task-tree';
import { useWorkbench } from '@/lib/workbench-store';

export interface TodayDueNode extends TreeTask {
  title: string;
  sop?: string;
}

export function TodayDueBanner<T extends TodayDueNode>({
  items,
  allById,
  today,
  nowIso,
  variant,
  pendingCount,
  locked = false,
  onDefer,
}: {
  items: T[];
  allById: ReadonlyMap<string, T>;
  today: string;
  nowIso: string;
  variant: 'home-capsule' | 'tasks-card';
  pendingCount?: number | undefined;
  locked?: boolean | undefined;
  onDefer: (change: LayoutChange) => Promise<boolean> | boolean;
}) {
  const wb = useWorkbench();
  const [open, setOpen] = useState(variant === 'tasks-card');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  if (!items.length) return null;

  const overdueCount = items.filter((t) => scheduleBucketOf(t, today, nowIso) === 'overdue').length;
  const visible = showAll ? items : items.slice(0, variant === 'home-capsule' ? 5 : 6);

  const handleDefer = async (t: T) => {
    if (locked || busyId) return;
    setBusyId(t.id);
    try {
      const next = deferScheduleToTomorrow(t, today);
      const ok = await onDefer({ id: t.id, startAt: next.startAt, dueDate: next.dueDate });
      if (ok) toast.success(`已将「${wb.mask(t.title).slice(0, 18)}」顺延到明天`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '顺延失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  if (variant === 'home-capsule') {
    return (
      <div className="mx-auto mt-8 w-full max-w-2xl" data-testid="home-today-due">
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            aria-expanded={open}
            data-testid="home-today-due-toggle"
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-2 rounded-full border border-attention/50 bg-attention-soft px-4 py-2 text-sm font-medium text-attention-foreground transition-colors hover:border-attention"
          >
            <AlarmClock className="size-4 shrink-0" />
            <span>
              今日待开工 {items.length} 件
              {overdueCount > 0 ? `（含 ${overdueCount} 件逾期）` : ''}
              {typeof pendingCount === 'number' && pendingCount > items.length ? ` · 共 ${pendingCount} 件等你处理` : ''}
            </span>
            <ChevronRight className={`size-4 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
          </button>
          <Link
            to="/tasks"
            data-testid="home-waiting"
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-3.5 py-2 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary"
          >
            <Hand className="size-3.5" />全部任务清单<ArrowRight className="size-3.5" />
          </Link>
        </div>

        {open && (
          <div className="mt-3 rounded-2xl border border-attention/40 bg-card p-3 shadow-xs">
            <ul className="divide-y divide-border/60">
              {visible.map((t) => {
                const isOverdue = scheduleBucketOf(t, today, nowIso) === 'overdue';
                const chain = ancestorPath(allById, t.id);
                const sched = formatScheduleLabel(t.startAt, t.dueDate, today, nowIso, t.stage);
                return (
                  <li key={t.id} data-testid="today-due-item" className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0.5 last:pb-0.5">
                    <div className="min-w-0 flex-1">
                      {chain.length > 0 && <p className="truncate text-[11px] text-muted-foreground">{chain.map((x) => wb.mask(x)).join(' / ')}</p>}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link to="/tasks/$id" params={{ id: t.id }} className="truncate text-sm font-medium text-foreground hover:text-primary">
                          {wb.mask(t.title)}
                        </Link>
                        {sched && (
                          <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${isOverdue ? 'bg-destructive/10 text-destructive' : 'bg-attention-soft text-attention-foreground'}`}>
                            {sched}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={locked || busyId === t.id}
                        onClick={() => void handleDefer(t)}
                        className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                      >
                        <CalendarClock className="size-3" />顺延明天
                      </button>
                      <Link
                        to="/tasks/$id"
                        params={{ id: t.id }}
                        className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-95"
                      >
                        去开工<ArrowRight className="size-3" />
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ul>
            {items.length > visible.length && (
              <div className="mt-2 flex items-center justify-between border-t border-border/60 pt-2 text-xs">
                <button type="button" onClick={() => setShowAll(true)} className="text-primary hover:underline">
                  展开其余 {items.length - visible.length} 件
                </button>
                <Link to="/tasks" search={{ by: 'date' }} className="text-muted-foreground hover:text-primary">去任务清单按日期查看 →</Link>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      aria-label="今日待开工"
      data-testid="tasks-today-due"
      className="mt-4 rounded-2xl border border-attention/45 bg-attention-soft/55 px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          data-testid="tasks-today-due-toggle"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 items-center gap-2 text-left text-sm font-semibold text-attention-foreground"
        >
          <ChevronRight className={`size-4 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
          <AlarmClock className="size-4 shrink-0" />
          <span>今日待开工</span>
          <span className="rounded-full bg-attention px-2 py-0.5 text-xs font-medium text-primary-foreground">{items.length}</span>
          {overdueCount > 0 && (
            <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive">
              含逾期 {overdueCount}
            </span>
          )}
        </button>
        <span className="text-[11px] text-muted-foreground">排期到今天或已逾期、还没点开工的事</span>
      </div>

      {open && (
        <ul className="mt-2.5 divide-y divide-attention/15 rounded-xl border border-attention/25 bg-card px-3 py-1">
          {visible.map((t) => {
            const isOverdue = scheduleBucketOf(t, today, nowIso) === 'overdue';
            const chain = ancestorPath(allById, t.id);
            const sched = formatScheduleLabel(t.startAt, t.dueDate, today, nowIso, t.stage);
            return (
              <li key={t.id} data-testid="today-due-item" className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0 flex-1">
                  {chain.length > 0 && <p className="truncate text-[11px] text-muted-foreground">隶属：{chain.map((x) => wb.mask(x)).join(' / ')}</p>}
                  <div className="flex flex-wrap items-center gap-2">
                    <Link to="/tasks/$id" params={{ id: t.id }} className="truncate text-sm font-medium text-foreground hover:text-primary">
                      {wb.mask(t.title)}
                    </Link>
                    {sched && (
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${isOverdue ? 'bg-destructive/10 text-destructive' : 'bg-attention-soft text-attention-foreground'}`}>
                        {sched}
                      </span>
                    )}
                    {t.sop && <span className="hidden truncate text-[11px] text-muted-foreground sm:inline">SOP：{t.sop}</span>}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={locked || busyId === t.id}
                    onClick={() => void handleDefer(t)}
                    className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                  >
                    <CalendarClock className="size-3" />顺延明天
                  </button>
                  <Link
                    to="/tasks/$id"
                    params={{ id: t.id }}
                    className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-95"
                  >
                    去开工<ArrowRight className="size-3" />
                  </Link>
                </div>
              </li>
            );
          })}
          {items.length > 6 && (
            <li className="py-1.5 text-center">
              <button type="button" onClick={() => setShowAll((v) => !v)} className="text-xs text-primary hover:underline">
                {showAll ? '收起只看前 6 件' : `查看全部 ${items.length} 件今日待开工`}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
