import { Link } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { StageIcon } from '@/components/workbench/bits';
import { TaskTitleHover, type TaskCardNode } from '@/components/workbench/TaskCardSheet';
import {
  ACTIVE_DAY_END_HOUR,
  ACTIVE_DAY_START_HOUR,
  GANTT_WIDTH_BOUNDS,
  addDaysIso,
  assessTaskScheduleGranularity,
  buildTaskForest,
  clampGanttWidths,
  datePartOf,
  flattenForest,
  formatScheduleLabel,
  ganttBarOf,
  ganttWindow,
  parseLocalDateTimeMs,
  scheduleBucketOf,
  sortTasksBy,
  turnOf,
  type GanttLayoutWidths,
  type GanttScale,
  type SortKey,
} from '@/lib/task-tree';
import { useWorkbench } from '@/lib/workbench-store';

export type GanttTask = TaskCardNode;

const GANTT_LS_KEY = 'xiansuo-gantt-layout-v1';

function barTone(t: GanttTask, today: string, nowIso: string): string {
  const b = scheduleBucketOf(t, today, nowIso);
  if (t.workflowStatus === 'canceled') return 'bg-muted-foreground/70 text-white hover:bg-muted-foreground';
  if (t.stage === 'done' || t.workflowStatus === 'done') return 'bg-success/80 text-white hover:bg-success';
  if (b === 'overdue') return 'bg-destructive/85 text-white hover:bg-destructive';
  if (turnOf(t.stage) === 'mine') return 'bg-attention text-primary-foreground hover:opacity-95';
  return 'bg-primary text-primary-foreground hover:opacity-95';
}

export function TaskGantt<T extends GanttTask>({
  groups,
  allById,
  today,
  nowIso,
  sortKey,
  sortDesc,
  autoActivateTaskIds,
  renderDateControl,
  renderStatusControl,
  renderPicker,
  onOpenCard,
}: {
  groups: { key: string; path: string[]; tasks: T[] }[];
  allById: ReadonlyMap<string, T>;
  today: string;
  nowIso: string;
  sortKey: SortKey;
  sortDesc: boolean;
  autoActivateTaskIds?: ReadonlySet<string> | undefined;
  renderDateControl: (task: T) => ReactNode;
  renderStatusControl?: ((task: T) => ReactNode) | undefined;
  renderPicker?: (task: T) => ReactNode;
  onOpenCard?: ((taskId: string) => void) | undefined;
}) {
  const wb = useWorkbench();
  const [scale, setScale] = useState<GanttScale>('day');
  const [fullDayHours, setFullDayHours] = useState(false);
  const [anchorDate, setAnchorDate] = useState(today);
  const [widths, setWidths] = useState<GanttLayoutWidths>(() => clampGanttWidths());
  const [dragging, setDragging] = useState<'left' | number | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const cleanDragRef = useRef<(() => void) | null>(null);
  const toggleCollapse = (id: string) => setCollapsedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(GANTT_LS_KEY);
      if (raw) setWidths(clampGanttWidths(JSON.parse(raw) as Partial<GanttLayoutWidths>));
    } catch { /* ignore */ }
    const mq = window.matchMedia('(max-width: 639px)');
    const onMq = () => setIsMobile(mq.matches);
    onMq();
    mq.addEventListener('change', onMq);
    return () => {
      mq.removeEventListener('change', onMq);
      cleanDragRef.current?.();
    };
  }, []);

  const persistWidths = (next: GanttLayoutWidths) => {
    if (typeof window === 'undefined') return;
    try { window.localStorage.setItem(GANTT_LS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const updateWidths = (updater: (cur: GanttLayoutWidths) => Partial<GanttLayoutWidths>) => {
    setWidths((cur) => {
      const clamped = clampGanttWidths({ ...cur, ...updater(cur) });
      persistWidths(clamped);
      return clamped;
    });
  };

  const startLeftResize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    cleanDragRef.current?.();
    const startX = e.clientX;
    const startLeft = widths.leftWidth;
    setDragging('left');
    const onMove = (ev: PointerEvent) => {
      updateWidths(() => ({ leftWidth: startLeft + (ev.clientX - startX) }));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      setDragging(null);
      cleanDragRef.current = null;
    };
    cleanDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
  };

  const startColResize = (e: React.PointerEvent, colIndex: number) => {
    e.preventDefault();
    e.stopPropagation();
    cleanDragRef.current?.();
    const startX = e.clientX;
    const field = scale === 'day' ? 'dayColWidth' : 'hourColWidth';
    const startCol = widths[field];
    const divisor = Math.max(1, colIndex + 1);
    setDragging(colIndex);
    const onMove = (ev: PointerEvent) => {
      const nextCol = startCol + (ev.clientX - startX) / divisor;
      updateWidths(() => ({ [field]: nextCol }));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      setDragging(null);
      cleanDragRef.current = null;
    };
    cleanDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
  };

  const colWidth = scale === 'day' ? widths.dayColWidth : widths.hourColWidth;
  const effectiveLeftWidth = isMobile ? Math.min(widths.leftWidth, 168) : widths.leftWidth;
  const allTasks = groups.flatMap((g) => g.tasks);
  const groupForests = groups.map((g) => {
    const forest = buildTaskForest(sortTasksBy(g.tasks, sortKey, sortDesc, today, nowIso));
    const allFlat = flattenForest(forest);
    const parentIds = allFlat.filter((r) => r.hasChildren).map((r) => r.task.id);
    const visibleRows = flattenForest(forest, collapsedIds);
    return { g, visibleRows, parentIds };
  });
  const allParentIds = groupForests.flatMap((x) => x.parentIds);
  const anyExpandedParent = allParentIds.some((id) => !collapsedIds.has(id));
  const win = ganttWindow(
    allTasks,
    scale,
    anchorDate,
    today,
    scale === 'hour' && !fullDayHours ? { startHour: ACTIVE_DAY_START_HOUR, endHour: ACTIVE_DAY_END_HOUR } : undefined,
  );
  const timelineWidth = win.cols.length * colWidth;
  const leftStyle = { width: `${effectiveLeftWidth}px`, minWidth: `${effectiveLeftWidth}px` };
  const timelineStyle = {
    width: `${timelineWidth}px`,
    minWidth: `${timelineWidth}px`,
    gridTemplateColumns: `repeat(${win.cols.length}, ${colWidth}px)`,
  };
  const nowMs = parseLocalDateTimeMs(nowIso, 12) ?? Date.now();
  const nowInView = nowMs >= win.startMs && nowMs <= win.endMs;
  const nowPct = nowInView ? ((nowMs - win.startMs) / Math.max(1, win.endMs - win.startMs)) * 100 : 0;
  const currentHour = nowIso.slice(11, 13);

  const stepDays = scale === 'day' ? 7 : 1;
  const rangeLabel = scale === 'hour'
    ? `${win.anchorDate}（${fullDayHours ? '00:00–23:00' : '09:00–23:00 活跃时段'}）`
    : `${win.startDate.slice(5)} ~ ${win.endDate.slice(5)}`;
  const colField = scale === 'day' ? 'dayColWidth' : 'hourColWidth';
  const defaultCol = scale === 'day' ? GANTT_WIDTH_BOUNDS.dayDefault : GANTT_WIDTH_BOUNDS.hourDefault;

  return (
    <div className={`mt-4 space-y-3 ${dragging !== null ? 'select-none' : ''}`} data-testid="task-gantt">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-border bg-muted/50 p-0.5">
            <button
              type="button"
              aria-pressed={scale === 'day'}
              onClick={() => setScale('day')}
              className={`rounded-md px-2.5 py-1 transition-colors ${scale === 'day' ? 'bg-card font-medium text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
            >
              按天（14 天）
            </button>
            <button
              type="button"
              aria-pressed={scale === 'hour'}
              onClick={() => setScale('hour')}
              className={`rounded-md px-2.5 py-1 transition-colors ${scale === 'hour' ? 'bg-card font-medium text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
            >
              按小时（09–23）
            </button>
          </div>
          {scale === 'hour' && (
            <button
              type="button"
              data-testid="gantt-toggle-fullday"
              onClick={() => setFullDayHours((v) => !v)}
              className="rounded-lg border border-border bg-background px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {fullDayHours ? '切回 09–23 活跃段' : '展开 00–23 全天'}
            </button>
          )}
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-border bg-background">
            <button type="button" aria-label="上一段时间" onClick={() => setAnchorDate((d) => addDaysIso(d, -stepDays))} className="px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground">
              <ChevronLeft className="size-3.5" />
            </button>
            <button type="button" onClick={() => setAnchorDate(today)} className="border-x border-border px-2.5 py-1 font-medium hover:bg-muted">
              回到今天
            </button>
            <button type="button" aria-label="下一段时间" onClick={() => setAnchorDate((d) => addDaysIso(d, stepDays))} className="px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground">
              <ChevronRight className="size-3.5" />
            </button>
          </div>
          <span className="px-1 font-medium tabular-nums text-foreground">{rangeLabel}</span>
          {allParentIds.length > 0 && (
            <button
              type="button"
              data-testid="gantt-toggle-all"
              onClick={() => setCollapsedIds(anyExpandedParent ? new Set(allParentIds) : new Set())}
              className="rounded-lg border border-border bg-background px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {anyExpandedParent ? '收起子任务' : '展开全部子任务'}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-border bg-background" title="也可直接拖动列边线或左侧分组边线调整宽度">
            <button
              type="button"
              aria-label="收窄时间列宽"
              onClick={() => updateWidths((c) => ({ [colField]: c[colField] - 12 }))}
              className="px-1.5 py-1 hover:bg-muted hover:text-foreground"
            >
              <Minus className="size-3" />
            </button>
            <button
              type="button"
              onClick={() => updateWidths(() => ({ leftWidth: GANTT_WIDTH_BOUNDS.leftDefault, [colField]: defaultCol }))}
              title="点击恢复默认列宽"
              className="border-x border-border px-2 py-0.5 tabular-nums hover:bg-muted hover:text-foreground"
            >
              列宽 {colWidth}px
            </button>
            <button
              type="button"
              aria-label="拉宽时间列宽"
              onClick={() => updateWidths((c) => ({ [colField]: c[colField] + 12 }))}
              className="px-1.5 py-1 hover:bg-muted hover:text-foreground"
            >
              <Plus className="size-3" />
            </button>
          </div>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-attention" />等我处理</span>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-primary" />AI 在做</span>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-success" />已完成</span>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-destructive" />已逾期</span>
          {autoActivateTaskIds && autoActivateTaskIds.size > 0 && (
            <span className="inline-flex items-center gap-1">⏰ 自动激活</span>
          )}
        </div>
      </div>

      <div className="touch-pan-x overflow-x-auto rounded-2xl border border-border bg-card">
        <div style={{ minWidth: `${effectiveLeftWidth + timelineWidth}px` }}>
          <div className="flex border-b border-border bg-muted/40 text-[11px] font-medium text-muted-foreground">
            <div
              style={leftStyle}
              className="sticky left-0 z-30 flex shrink-0 items-center justify-between border-r border-border bg-muted px-2.5 py-2 sm:px-3"
            >
              <span>任务（{allTasks.length}）</span>
              <span className="hidden font-normal sm:inline">状态 · 时间</span>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="拖动调整左侧任务列宽度"
                title="左右拖动调整任务列宽度，双击恢复默认"
                data-testid="gantt-left-resizer"
                onPointerDown={startLeftResize}
                onDoubleClick={() => updateWidths(() => ({ leftWidth: GANTT_WIDTH_BOUNDS.leftDefault }))}
                className={`absolute bottom-0 right-0 top-0 z-40 w-2 translate-x-1/2 cursor-col-resize transition-colors ${dragging === 'left' ? 'bg-primary/60' : 'hover:bg-primary/40'}`}
              />
            </div>
            <div className="relative z-0 grid shrink-0 overflow-hidden" style={timelineStyle}>
              {win.cols.map((col, idx) => {
                const isNowHour = scale === 'hour' && col.isToday && col.key.endsWith(`-${currentHour}`);
                const activeCol = scale === 'day' ? col.isToday : isNowHour;
                return (
                  <div
                    key={col.key}
                    className={`relative border-l border-border/60 px-1 py-1.5 text-center first:border-l-0 ${activeCol ? 'bg-primary-soft/70 font-semibold text-primary' : idx % 2 === 1 && scale === 'hour' ? 'bg-muted/25' : ''}`}
                  >
                    <div className="truncate leading-tight tabular-nums">{col.label}</div>
                    {col.sub && <div className="truncate text-[10px] font-normal opacity-80">{col.sub}</div>}
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`拖动调整 ${col.label} 列宽度`}
                      title="左右拖动调整时间列宽度，双击恢复默认"
                      data-testid="gantt-col-resizer"
                      onPointerDown={(e) => startColResize(e, idx)}
                      onDoubleClick={() => updateWidths(() => ({ [colField]: defaultCol }))}
                      className={`absolute bottom-0 right-0 top-0 z-20 w-2 translate-x-1/2 cursor-col-resize transition-colors ${dragging === idx ? 'bg-primary/60' : 'hover:bg-primary/40'}`}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {groupForests.map(({ g, visibleRows: rows }) => {
            return (
              <div key={g.key} className="border-b border-border last:border-b-0">
                <div className="flex border-b border-border/70 bg-muted/30">
                  <div
                    style={leftStyle}
                    className="sticky left-0 z-20 shrink-0 border-r border-border bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground"
                  >
                    <span className="block truncate">{g.path.join(' · ')} <span className="ml-1 font-normal">({g.tasks.length})</span></span>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="拖动调整左侧分组列宽度"
                      title="左右拖动调整左侧列宽度，双击恢复默认"
                      data-testid="gantt-group-resizer"
                      onPointerDown={startLeftResize}
                      onDoubleClick={() => updateWidths(() => ({ leftWidth: GANTT_WIDTH_BOUNDS.leftDefault }))}
                      className={`absolute bottom-0 right-0 top-0 z-30 w-2 translate-x-1/2 cursor-col-resize transition-colors ${dragging === 'left' ? 'bg-primary/60' : 'hover:bg-primary/40'}`}
                    />
                  </div>
                  <div style={{ width: `${timelineWidth}px`, minWidth: `${timelineWidth}px` }} className="shrink-0" />
                </div>

                {rows.map(({ task: t, depth, stats, hasChildren, subtreeIds }) => {
                  const isCollapsed = collapsedIds.has(t.id);
                  const isAutoActivate = Boolean(autoActivateTaskIds?.has(t.id));
                  const bar = ganttBarOf(t, win.startMs, win.endMs);
                  const schedLabel = formatScheduleLabel(t.startAt, t.dueDate, today, nowIso, t.stage);
                  const gran = assessTaskScheduleGranularity(
                    { startAt: t.startAt ?? null, dueDate: t.dueDate ?? null, workflowStatus: t.workflowStatus ?? null, status: t.stage === 'done' ? 'done' : 'running', isSample: t.sample },
                    { hasChildren },
                  );
                  const coarseTag = !gran.ok && gran.issue === 'too_broad' && gran.durationHours ? ` · ⚠️${gran.durationHours}h太泛` : '';
                  const rollupSpan = !bar && subtreeIds.length > 0
                    ? subtreeIds
                        .map((id) => {
                          const child = allById.get(id);
                          return child ? ganttBarOf(child, win.startMs, win.endMs) : null;
                        })
                        .filter((x): x is NonNullable<typeof x> => !!x)
                    : [];
                  const rollupBar = rollupSpan.length > 0
                    ? (() => {
                        const s = Math.min(...rollupSpan.map((x) => x.startMs));
                        const e = Math.max(...rollupSpan.map((x) => x.endMs));
                        if (e <= win.startMs || s >= win.endMs) return null;
                        const span = Math.max(1, win.endMs - win.startMs);
                        const leftPct = ((Math.max(s, win.startMs) - win.startMs) / span) * 100;
                        const widthPct = Math.max(2.5, Math.min(100 - leftPct, ((Math.min(e, win.endMs) - Math.max(s, win.startMs)) / span) * 100));
                        return { leftPct, widthPct };
                      })()
                    : null;

                  const jumpDate = datePartOf(t.startAt || t.dueDate);
                  return (
                    <div key={t.id} data-testid="gantt-row" className={`flex min-h-11 items-stretch border-t border-border/50 first:border-t-0 hover:bg-muted/25 ${depth > 1 ? 'bg-muted/10' : ''}`}>
                      <div
                        className="sticky left-0 z-20 flex shrink-0 items-center gap-1.5 border-r border-border bg-card px-2.5 py-1.5"
                        style={{ ...leftStyle, ...(depth > 1 ? { paddingLeft: `${10 + (depth - 1) * 14}px` } : {}) }}
                      >
                        {renderPicker?.(t)}
                        {hasChildren ? (
                          <button
                            type="button"
                            data-testid="gantt-toggle-children"
                            aria-expanded={!isCollapsed}
                            aria-label={`${isCollapsed ? '展开' : '收起'}「${t.title}」的子任务`}
                            onClick={() => toggleCollapse(t.id)}
                            className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <ChevronRight className={`size-3.5 transition-transform ${!isCollapsed ? 'rotate-90' : ''}`} />
                          </button>
                        ) : (
                          <span className="inline-block w-4 shrink-0" aria-hidden />
                        )}
                        <StageIcon stage={t.stage} />
                        {depth > 1 && <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">L{depth}</span>}
                        <TaskTitleHover task={t} allById={allById} today={today} onOpenCard={onOpenCard}>
                          {onOpenCard ? (
                            <button
                              type="button"
                              data-testid="task-open-card"
                              onClick={() => onOpenCard(t.id)}
                              className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:text-primary"
                            >
                              {wb.mask(t.title)}
                            </button>
                          ) : (
                            <Link to="/tasks/$id" params={{ id: t.id }} className="min-w-0 flex-1 truncate text-xs font-medium hover:text-primary">
                              {wb.mask(t.title)}
                            </Link>
                          )}
                        </TaskTitleHover>
                        {hasChildren && (
                          <button
                            type="button"
                            onClick={() => toggleCollapse(t.id)}
                            aria-expanded={!isCollapsed}
                            title={isCollapsed ? '点一下展开名下子任务' : '点一下收起名下子任务'}
                            className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            子 {stats.done}/{stats.total}
                          </button>
                        )}
                        <span className="hidden shrink-0 items-center gap-1 sm:inline-flex">
                          {renderStatusControl?.(t)}
                          {renderDateControl(t)}
                        </span>
                        <div
                          role="separator"
                          aria-hidden
                          onPointerDown={startLeftResize}
                          onDoubleClick={() => updateWidths(() => ({ leftWidth: GANTT_WIDTH_BOUNDS.leftDefault }))}
                          className={`absolute bottom-0 right-0 top-0 z-30 w-2 translate-x-1/2 cursor-col-resize transition-colors ${dragging === 'left' ? 'bg-primary/60' : 'hover:bg-primary/40'}`}
                        />
                      </div>

                      <div className="relative z-0 flex shrink-0 items-center overflow-hidden" style={{ width: `${timelineWidth}px`, minWidth: `${timelineWidth}px` }}>
                        <div className="pointer-events-none absolute inset-0 grid" style={timelineStyle}>
                          {win.cols.map((col) => (
                            <div key={col.key} className={`border-l border-border/40 first:border-l-0 ${col.isToday && scale === 'day' ? 'bg-primary-soft/20' : ''}`} />
                          ))}
                        </div>
                        {nowInView && (
                          <div aria-hidden style={{ left: `${nowPct}%` }} className="pointer-events-none absolute bottom-0 top-0 z-10 w-px bg-destructive/75" />
                        )}

                        {bar?.visible && (
                          <TaskTitleHover task={t} allById={allById} today={today} onOpenCard={onOpenCard}>
                            {onOpenCard ? (
                              <button
                                type="button"
                                onClick={() => onOpenCard(t.id)}
                                style={{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%` }}
                                className={`relative z-10 flex h-6 items-center overflow-hidden rounded-md px-2 text-left text-[11px] font-medium shadow-xs transition-opacity ${barTone(t, today, nowIso)} ${!gran.ok ? 'ring-1 ring-amber-400/90' : ''} ${bar.clampedLeft ? 'rounded-l-none' : ''} ${bar.clampedRight ? 'rounded-r-none' : ''}`}
                              >
                                {isAutoActivate && (
                                  <span data-testid="gantt-auto-activate-icon" title="已开启到点自动激活" aria-label="到点自动激活" className="mr-1 shrink-0">⏰</span>
                                )}
                                <span className="min-w-0 truncate">{wb.mask(t.title)} · {schedLabel}{coarseTag}{isCollapsed && stats.total > 0 ? ` · 含 ${stats.total} 子` : ''}</span>
                              </button>
                            ) : (
                              <Link
                                to="/tasks/$id"
                                params={{ id: t.id }}
                                style={{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%` }}
                                className={`relative z-10 flex h-6 items-center overflow-hidden rounded-md px-2 text-[11px] font-medium shadow-xs transition-opacity ${barTone(t, today, nowIso)} ${!gran.ok ? 'ring-1 ring-amber-400/90' : ''} ${bar.clampedLeft ? 'rounded-l-none' : ''} ${bar.clampedRight ? 'rounded-r-none' : ''}`}
                              >
                                {isAutoActivate && (
                                  <span data-testid="gantt-auto-activate-icon" title="已开启到点自动激活" aria-label="到点自动激活" className="mr-1 shrink-0">⏰</span>
                                )}
                                <span className="min-w-0 truncate">{wb.mask(t.title)} · {schedLabel}{coarseTag}{isCollapsed && stats.total > 0 ? ` · 含 ${stats.total} 子` : ''}</span>
                              </Link>
                            )}
                          </TaskTitleHover>
                        )}

                        {bar && !bar.visible && jumpDate && (
                          <button
                            type="button"
                            onClick={() => setAnchorDate(jumpDate)}
                            className={`relative z-10 mx-2 rounded-full border border-border bg-background/90 px-2.5 py-0.5 text-[11px] text-primary hover:border-primary ${bar.side === 'right' ? 'ml-auto' : ''}`}
                          >
                            {bar.side === 'left' ? `← 跳到 ${schedLabel}` : `跳到 ${schedLabel} →`}
                          </button>
                        )}

                        {!bar && rollupBar && (
                          <div
                            title={`${wb.mask(t.title)}（按子任务起止区间汇总）`}
                            style={{ left: `${rollupBar.leftPct}%`, width: `${rollupBar.widthPct}%` }}
                            className="relative z-10 flex h-4 items-center rounded-md border border-dashed border-primary/50 bg-primary-soft/60 px-2 text-[10px] text-primary"
                          >
                            <span className="truncate">子任务汇总（{stats.done}/{stats.total}）</span>
                          </div>
                        )}

                        {!bar && !rollupBar && (
                          <span className="relative z-10 px-3 text-[11px] text-muted-foreground/70">未设时间</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
