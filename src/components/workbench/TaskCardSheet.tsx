// 全 5 视图共用的任务标题悬停完整预览（TaskTitleHover）与右侧任务卡管理抽屉（TaskCardSheet）。
import { Link } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import {
  AlarmClock, ArrowUpRight, Calendar, CalendarRange, CheckCircle2, FileText, Flag, Folder, FolderInput, Plus, Timer, Trash2,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { FilterSelect } from '@/components/workbench/BoardToolbar';
import { StepBar, WorkflowStatusBadge, WorkflowStatusPicker } from '@/components/workbench/bits';
import { useBridgeState } from '@/hooks/use-bridge-state';
import { setTaskAutoActivateFn } from '@/lib/bridge.functions';
import {
  DEFAULT_ATOMIC_SCHEDULE_HOURS, HORIZONS, HORIZON_LABEL, HOURS, MAX_ATOMIC_SCHEDULE_HOURS, MAX_TASK_DEPTH, PRIORITIES, PRIORITY_LABEL, UNGROUPED,
  addHoursIso, ancestorPath, assessTaskScheduleGranularity, buildHourlyPresets, canReparent, cleanProject, datePartOf, depthOf,
  formatScheduleLabel, hourPartOf, parentRollupOf, scheduleDurationHours,
  type Horizon, type LayoutChange, type Priority, type Stage, type TreeTask, type WorkflowStatus,
} from '@/lib/task-tree';
import { stateOf, useWorkbench } from '@/lib/workbench-store';

export interface TaskCardNode extends TreeTask {
  title: string;
  sop: string;
  todo: string;
  doing: string;
  done: number;
  total: number;
  sample: boolean;
  steps: { id: string; title: string; status: string }[];
  stepItemOrder?: Record<string, string[]>;
  workflowStatus?: WorkflowStatus | null | undefined;
}

const PRIORITY_TONE: Record<Priority, string> = {
  high: 'bg-attention-soft text-attention-foreground',
  medium: 'bg-primary-soft text-accent-foreground',
  low: 'bg-muted text-muted-foreground',
};

export function TaskTitleHover<T extends TaskCardNode>({
  task,
  allById,
  today,
  onOpenCard,
  children,
}: {
  task: T;
  allById: ReadonlyMap<string, T>;
  today: string;
  onOpenCard?: ((taskId: string) => void) | undefined;
  children: ReactNode;
}) {
  const wb = useWorkbench();
  const chain = ancestorPath(allById, task.id);
  const childCount = [...allById.values()].filter((x) => x.parentId === task.id).length;
  const sched = formatScheduleLabel(task.startAt, task.dueDate, today, undefined, task.stage);
  return (
    <HoverCard openDelay={160} closeDelay={120}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent
        align="start"
        sideOffset={6}
        data-testid="task-title-hovercard"
        className="w-80 rounded-2xl border border-border bg-card p-3.5 text-xs shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="whitespace-normal break-words text-sm font-semibold leading-snug text-foreground">
          {wb.mask(task.title)}
          {task.sample && <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">示例</span>}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <WorkflowStatusBadge status={task.workflowStatus} stage={task.stage} schedule={{ startAt: task.startAt, dueDate: task.dueDate }} today={today} />
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${PRIORITY_TONE[task.priority]}`}>
            <Flag className="size-3" />
            优先级 {PRIORITY_LABEL[task.priority]}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            {task.horizon === 'long' ? <CalendarRange className="size-3" /> : <Timer className="size-3" />}
            {HORIZON_LABEL[task.horizon]}
          </span>
        </div>
        <div className="mt-2 space-y-1 text-[11px] text-muted-foreground">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <Folder className="size-3" />
              {task.project || UNGROUPED}
            </span>
            {sched && (
              <span className="inline-flex items-center gap-1 text-foreground">
                <Calendar className="size-3 text-primary" />
                {sched}
              </span>
            )}
          </p>
          {chain.length > 0 && (
            <p className="truncate">所属链路：{chain.map((x) => wb.mask(x)).join(' / ')}</p>
          )}
          {(task.sop || childCount > 0) && (
            <p className="flex flex-wrap items-center gap-x-3">
              {task.sop && <span>SOP：{task.sop}</span>}
              {childCount > 0 && <span>{childCount} 个子任务</span>}
            </p>
          )}
          {task.total > 0 && (
            <div className="flex items-center gap-2 pt-0.5">
              <StepBar done={task.done} total={task.total} />
              <span className="tabular-nums">{task.done}/{task.total}</span>
              <span className="min-w-0 flex-1 truncate">{task.todo ? wb.mask(task.todo) : task.doing || ''}</span>
            </div>
          )}
        </div>
        <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
          {onOpenCard ? (
            <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => onOpenCard(task.id)}>
              打开任务卡管理
            </Button>
          ) : (
            <span />
          )}
          <Button asChild size="sm" className="h-7 px-2.5 text-xs">
            <Link to="/tasks/$id" params={{ id: task.id }}>
              进入执行页 <ArrowUpRight className="size-3.5" />
            </Link>
          </Button>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

export function TaskCardSheet<T extends TaskCardNode>({
  task,
  allNodes,
  allById,
  projects,
  today,
  locked,
  onClose,
  onSelectTask,
  onMove,
  onAddChild,
  onDelete,
}: {
  task: T | null;
  allNodes: T[];
  allById: ReadonlyMap<string, T>;
  projects: string[];
  today: string;
  locked: boolean;
  onClose: () => void;
  onSelectTask: (id: string) => void;
  onMove: (change: LayoutChange) => void;
  onAddChild: (parent: T, title: string) => Promise<boolean>;
  onDelete: (ids: string[]) => void;
}) {
  const wb = useWorkbench();
  const { data: bridge } = useBridgeState(false, wb.userId);
  const setAutoActivate = useServerFn(setTaskAutoActivateFn);
  const [newProject, setNewProject] = useState('');
  const [sd, setSd] = useState('');
  const [sh, setSh] = useState('');
  const [dd, setDd] = useState('');
  const [dh, setDh] = useState('');
  const [childTitle, setChildTitle] = useState('');
  const [addingChild, setAddingChild] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const [optimisticAuto, setOptimisticAuto] = useState<{ enabled: boolean; missedPolicy: 'run_within_30m' | 'skip' } | null>(null);

  const rawTaskRow = task ? wb.tasks?.find((r) => r.id === task.id) : undefined;
  const serverAutoCfg = task
    ? (wb.taskMeta?.[task.id]?.autoActivate ?? (rawTaskRow ? stateOf(rawTaskRow)?.autoActivate : null) ?? null)
    : null;
  const serverAutoEnabled = Boolean(serverAutoCfg?.enabled);
  const serverMissedPolicy: 'run_within_30m' | 'skip' = serverAutoCfg?.missedPolicy === 'skip' ? 'skip' : 'run_within_30m';

  useEffect(() => {
    if (!task) return;
    const startHour = hourPartOf(task.startAt) || (task.startAt ? '09' : '');
    setSd(datePartOf(task.startAt));
    setSh(startHour);
    setDd(datePartOf(task.dueDate));
    setDh(hourPartOf(task.dueDate) || (task.dueDate ? String(Math.min(23, Number(startHour || '09') + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, '0') : ''));
    setNewProject('');
    setChildTitle('');
  }, [task?.id, task?.startAt, task?.dueDate]);

  useEffect(() => {
    setOptimisticAuto(null);
  }, [task?.id, serverAutoEnabled, serverMissedPolicy]);

  if (!task) {
    return (
      <Sheet open={false} onOpenChange={(o) => { if (!o) onClose(); }}>
        <SheetContent side="right" className="w-full max-w-full sm:max-w-lg" />
      </Sheet>
    );
  }

  const children = allNodes.filter((n) => n.parentId === task.id);
  const rollup = parentRollupOf(allNodes, task.id, today);
  const derivedOverride = rollup.state === 'active' || rollup.state === 'ready_to_close' ? rollup.effectiveStatus : undefined;
  const derivedHint = rollup.state === 'active'
    ? `名下 ${rollup.activeCount + rollup.doneCount}/${rollup.childCount} 个子任务推进中，自动联动`
    : rollup.state === 'ready_to_close'
      ? `名下全部 ${rollup.childCount} 个子任务已达终态，等待确认收口`
      : undefined;
  const depth = depthOf(allNodes, task.id);
  const parentCandidates = allNodes.filter((cand) => cand.id === task.parentId || canReparent(allNodes, task.id, cand.id).ok);
  const results = wb.results.filter((r) => r.taskId === task.id);

  // 构建可点击的祖先链路
  const ancestors: T[] = [];
  {
    const seen = new Set<string>([task.id]);
    let curId = task.parentId;
    while (curId && !seen.has(curId) && ancestors.length < MAX_TASK_DEPTH) {
      seen.add(curId);
      const node = allById.get(curId);
      if (!node) break;
      ancestors.unshift(node);
      curId = node.parentId ?? undefined;
    }
  }

  const hasActiveChildren = children.some((c) => c.stage !== 'done' && c.workflowStatus !== 'done' && c.workflowStatus !== 'canceled');
  const hourlyPresets = buildHourlyPresets(today);
  const onStartChange = (nextDate: string, nextHour: string) => {
    setSd(nextDate);
    setSh(nextHour);
    if (!nextDate) return;
    const s = `${nextDate}T${nextHour || '09'}:00`;
    const curD = dd && dh ? `${dd}T${dh}:00` : '';
    const curDur = curD ? scheduleDurationHours(s, curD) : null;
    if (!curD || curD <= s || (curDur !== null && curDur > MAX_ATOMIC_SCHEDULE_HOURS && !hasActiveChildren)) {
      const bumped = addHoursIso(s, DEFAULT_ATOMIC_SCHEDULE_HOURS);
      setDd(datePartOf(bumped));
      setDh(hourPartOf(bumped));
    }
  };
  const applyDuration = (hours: number) => {
    const baseDate = sd || today;
    const baseHour = sh || '09';
    const s = `${baseDate}T${baseHour}:00`;
    const bumped = addHoursIso(s, hours);
    setSd(baseDate);
    setSh(baseHour);
    setDd(datePartOf(bumped));
    setDh(hourPartOf(bumped));
  };
  const saveSchedule = () => {
    const startAt = sd ? `${sd}T${sh || '09'}:00` : null;
    const fallbackDueHour = String(Math.min(23, Number(sh || '09') + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, '0');
    let dueDate = dd ? `${dd}T${dh || fallbackDueHour}:00` : null;
    if (startAt && (!dueDate || dueDate <= startAt)) {
      dueDate = addHoursIso(startAt, DEFAULT_ATOMIC_SCHEDULE_HOURS);
    }
    onMove({ id: task.id, startAt, dueDate });
  };
  const draftStart = sd && sh ? `${sd}T${sh}:00` : null;
  const draftDue = dd && dh ? `${dd}T${dh}:00` : null;
  const draftGran = assessTaskScheduleGranularity(
    { startAt: draftStart, dueDate: draftDue, workflowStatus: task.workflowStatus ?? null, status: 'running', isSample: task.sample },
    { hasChildren: hasActiveChildren },
  );
  const submitChild = async () => {
    if (!childTitle.trim() || addingChild || locked) return;
    setAddingChild(true);
    const ok = await onAddChild(task, childTitle);
    setAddingChild(false);
    if (ok) setChildTitle('');
  };

  const showAutoActivate = !(bridge && bridge.supported === false);
  const autoEnabled = optimisticAuto ? optimisticAuto.enabled : serverAutoEnabled;
  const missedPolicy = optimisticAuto ? optimisticAuto.missedPolicy : serverMissedPolicy;
  const hasExactStartHour = Boolean(task.startAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(task.startAt));
  const autoToggleDisabled = locked || task.sample || !hasExactStartHour || savingAuto;

  const handleAutoActivateChange = async (nextEnabled: boolean, nextPolicy: 'run_within_30m' | 'skip') => {
    if (locked || task.sample || savingAuto) return;
    if (nextEnabled && !hasExactStartHour) return;
    setSavingAuto(true);
    try {
      await setAutoActivate({
        data: {
          taskId: task.id,
          enabled: nextEnabled,
          missedPolicy: nextPolicy,
        },
      });
      setOptimisticAuto({ enabled: nextEnabled, missedPolicy: nextPolicy });
      await wb.refresh?.();
      toast.success(
        nextEnabled
          ? `已开启到点自动激活（${nextPolicy === 'skip' ? '过点即跳过' : '30 分钟内可补跑'}）`
          : '已关闭到点自动激活',
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存自动激活设置失败');
    } finally {
      setSavingAuto(false);
    }
  };

  return (
    <Sheet open={!!task} onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent
        side="right"
        data-testid="task-card-sheet"
        className="flex w-full max-w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <div className="border-b border-border bg-card px-4 py-3.5 pr-11 sm:px-5 sm:py-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>第 {depth} 层任务卡</span>
            {task.sop && <span className="rounded-full bg-muted px-2 py-0.5">SOP：{task.sop}</span>}
            {task.sample && <span className="rounded-full bg-muted px-2 py-0.5">示例</span>}
          </div>
          <SheetTitle className="mt-1.5 whitespace-normal break-words text-base font-semibold leading-snug text-foreground">
            {wb.mask(task.title)}
          </SheetTitle>
          <SheetDescription className="sr-only">管理任务的生命周期状态、项目归属、优先级、起止时间、母子任务与执行进展</SheetDescription>
          {ancestors.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              <span>上级：</span>
              {ancestors.map((a, i) => (
                <span key={a.id} className="inline-flex items-center gap-1">
                  {i > 0 && <span>/</span>}
                  <button type="button" onClick={() => onSelectTask(a.id)} className="text-primary hover:underline">
                    {wb.mask(a.title)}
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button asChild size="sm">
              <Link to="/tasks/$id" params={{ id: task.id }}>
                进入执行页 <ArrowUpRight className="size-3.5" />
              </Link>
            </Button>
            {rollup.state === 'ready_to_close' && !locked && (
              <Button
                type="button"
                size="sm"
                className="bg-success text-white hover:opacity-95"
                onClick={() => onMove({ id: task.id, workflowStatus: 'done' })}
              >
                子任务已完结 · 确认收口
              </Button>
            )}
            {!locked && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-muted-foreground hover:border-destructive/50 hover:text-destructive"
                onClick={() => onDelete([task.id])}
              >
                <Trash2 className="size-3.5" /> 删除
              </Button>
            )}
          </div>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-4 py-3.5 text-xs sm:px-5 sm:py-4">
          {/* 基本属性管理 */}
          <section className="space-y-3 rounded-2xl border border-border bg-card p-3.5">
            <h3 className="text-xs font-semibold text-foreground">状态与属性</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <p className="text-muted-foreground">工作流状态（HiFox 7 态）</p>
                <WorkflowStatusPicker
                  status={task.workflowStatus}
                  stage={task.stage}
                  schedule={{ startAt: task.startAt, dueDate: task.dueDate }}
                  today={today}
                  derivedOverride={derivedOverride}
                  derivedHint={derivedHint}
                  disabled={locked}
                  onChange={(ws) => onMove({ id: task.id, workflowStatus: ws })}
                />
              </div>
              <div className="space-y-1">
                <p className="text-muted-foreground">所属项目</p>
                <FilterSelect
                  ariaLabel="任务卡所属项目"
                  value={task.project || ''}
                  onValueChange={(v) => {
                    if (!locked) onMove({ id: task.id, project: v });
                  }}
                  className="w-full"
                  options={[
                    { value: '', label: UNGROUPED },
                    ...projects.map((p) => ({ value: p, label: p })),
                  ]}
                />
              </div>
            </div>

            {!locked && (
              <form
                className="flex items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  const clean = cleanProject(newProject);
                  if (!clean) return;
                  onMove({ id: task.id, project: clean });
                  setNewProject('');
                }}
              >
                <input
                  aria-label="新建并归入项目"
                  value={newProject}
                  maxLength={40}
                  onChange={(e) => setNewProject(e.target.value)}
                  placeholder="新建项目名称并归入（回车确认）…"
                  className="h-8 min-w-0 flex-1 rounded-xl border border-input bg-background px-2.5 text-xs outline-none focus:border-primary"
                />
                <Button type="submit" size="sm" variant="outline" className="h-8 rounded-xl" disabled={!newProject.trim()}>
                  归入
                </Button>
              </form>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <p className="text-muted-foreground">优先级</p>
                <div className="inline-flex rounded-xl border border-border bg-muted/40 p-0.5">
                  {PRIORITIES.map((p) => (
                    <button
                      key={p}
                      type="button"
                      disabled={locked}
                      onClick={() => onMove({ id: task.id, priority: p })}
                      className={`rounded-lg px-2.5 py-1 transition-colors ${task.priority === p ? 'bg-card font-medium text-primary shadow-2xs' : 'text-muted-foreground hover:text-foreground'}`}
                    >
                      {PRIORITY_LABEL[p]}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <p className="text-muted-foreground">长短期</p>
                <div className="inline-flex rounded-xl border border-border bg-muted/40 p-0.5">
                  {HORIZONS.map((h) => (
                    <button
                      key={h}
                      type="button"
                      disabled={locked}
                      onClick={() => onMove({ id: task.id, horizon: h })}
                      className={`rounded-lg px-2.5 py-1 transition-colors ${task.horizon === h ? 'bg-card font-medium text-primary shadow-2xs' : 'text-muted-foreground hover:text-foreground'}`}
                    >
                      {HORIZON_LABEL[h]}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* 计划起止时间（精确到小时） */}
          <section className="space-y-2.5 rounded-2xl border border-border bg-card p-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">起止时间（精确到小时 · 建议 1–2h，单卡 ≤ {MAX_ATOMIC_SCHEDULE_HOURS}h）</h3>
              <span className="text-[11px] text-muted-foreground">
                {formatScheduleLabel(task.startAt, task.dueDate, today, undefined, task.stage) || '未排期'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {hourlyPresets.map((p) => (
                <button key={p.id} type="button" disabled={locked} onClick={() => onMove({ id: task.id, startAt: p.startAt, dueDate: p.dueDate })} className="rounded-lg border border-border px-2 py-1 text-left hover:bg-muted">
                  {p.label}
                </button>
              ))}
            </div>
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-1.5">
                <span className="w-8 shrink-0 text-muted-foreground">开始</span>
                <input type="date" aria-label="任务卡开始日期" value={sd} onChange={(e) => onStartChange(e.target.value, sh || '09')} className="h-8 min-w-0 flex-1 rounded-xl border border-input bg-background px-2 text-xs" />
                <select aria-label="任务卡开始小时" value={sh} onChange={(e) => onStartChange(sd || today, e.target.value)} className="h-8 w-[4.5rem] rounded-xl border border-input bg-background px-1.5 text-xs sm:w-20">
                  <option value="">小时</option>
                  {HOURS.map((h) => <option key={h} value={h}>{h}:00</option>)}
                </select>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-8 shrink-0 text-muted-foreground">截止</span>
                <input type="date" aria-label="任务卡截止日期" value={dd} onChange={(e) => { setDd(e.target.value); if (e.target.value && !dh) setDh(String(Math.min(23, Number(sh || '09') + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, '0')); }} className="h-8 min-w-0 flex-1 rounded-xl border border-input bg-background px-2 text-xs" />
                <select aria-label="任务卡截止小时" value={dh} onChange={(e) => { if (!dd) setDd(sd || today); setDh(e.target.value); }} className="h-8 w-[4.5rem] rounded-xl border border-input bg-background px-1.5 text-xs sm:w-20">
                  <option value="">小时</option>
                  {HOURS.map((h) => <option key={h} value={h}>{h}:00</option>)}
                </select>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-8 shrink-0 text-muted-foreground">时长</span>
                {[1, 2, 3].map((h) => (
                  <button key={h} type="button" disabled={locked} onClick={() => applyDuration(h)} className="rounded-md border border-border px-2 py-0.5 text-[11px] hover:border-primary hover:bg-muted">
                    +{h} 小时
                  </button>
                ))}
              </div>
              {!draftGran.ok && (
                <p className="rounded-lg bg-amber-500/15 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200">
                  ⚠️ {draftGran.reasonText}
                </p>
              )}
              {hasActiveChildren && (
                <p className="text-[11px] text-muted-foreground">L1 母任务允许跨时段汇总下级子任务；建议把具体小时落到各 L2 子任务上。</p>
              )}
            </div>
            <div className="flex items-center justify-between pt-1">
              {(task.startAt || task.dueDate) ? (
                <button type="button" disabled={locked} onClick={() => onMove({ id: task.id, startAt: null, dueDate: null })} className="rounded-lg px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground">清空时间</button>
              ) : <span />}
              <Button type="button" size="sm" className="h-7 px-3 text-xs" disabled={locked} onClick={saveSchedule}>保存时间</Button>
            </div>

            {showAutoActivate && (
              <div
                data-testid="task-auto-activate-section"
                className="space-y-2 border-t border-border/70 pt-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="task-auto-activate-toggle"
                    className="flex min-w-0 items-center gap-1.5 font-medium text-foreground"
                  >
                    <AlarmClock className="size-3.5 shrink-0 text-primary" />
                    <span>到点自动激活</span>
                  </label>
                  <Switch
                    id="task-auto-activate-toggle"
                    data-testid="task-auto-activate-toggle"
                    aria-label="到点自动激活"
                    checked={autoEnabled}
                    disabled={autoToggleDisabled}
                    onCheckedChange={(checked) => void handleAutoActivateChange(checked, missedPolicy)}
                  />
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  仅自动跑只读采集/起草，遇到对外发布、发客户或需你确认会自动停下并通知。
                </p>
                {task.sample ? (
                  <p className="text-[11px] text-muted-foreground">示例任务不支持开启到点自动激活。</p>
                ) : !hasExactStartHour ? (
                  <p className="text-[11px] text-muted-foreground">先设好具体开始小时（如 21:15）后可开启。</p>
                ) : null}
                {autoEnabled && hasExactStartHour && !task.sample && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[11px] text-muted-foreground">过点策略</span>
                    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
                      {([
                        ['run_within_30m', '30 分钟内可补跑'],
                        ['skip', '过点即跳过'],
                      ] as const).map(([policy, label]) => (
                        <button
                          key={policy}
                          type="button"
                          disabled={locked || savingAuto}
                          aria-pressed={missedPolicy === policy}
                          onClick={() => void handleAutoActivateChange(true, policy)}
                          className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                            missedPolicy === policy
                              ? 'bg-card font-medium text-primary shadow-2xs'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* 母子级联关系（最多 6 层） */}
          <section className="space-y-2.5 rounded-2xl border border-border bg-card p-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <FolderInput className="size-3.5 text-primary" />
                母子任务关系（最多 {MAX_TASK_DEPTH} 层）
              </h3>
              <span className="text-[11px] text-muted-foreground">当前第 {depth} 层</span>
            </div>
            <div className="space-y-1">
              <p className="text-muted-foreground">所属母任务</p>
              <FilterSelect
                ariaLabel="任务卡所属母任务"
                value={task.parentId ?? ''}
                onValueChange={(v) => { if (!locked) onMove({ id: task.id, parentId: v || null }); }}
                className="w-full"
                options={[
                  { value: '', label: '顶层任务（无母任务）' },
                  ...parentCandidates.map((c) => ({ value: c.id, label: wb.mask(c.title) })),
                ]}
              />
            </div>
            <div className="space-y-1.5 pt-1">
              <p className="text-muted-foreground">直属子任务（{children.length}）</p>
              {children.length > 0 && (
                <ul className="space-y-1">
                  {children.map((ch) => (
                    <li key={ch.id} className="flex items-center gap-2 rounded-xl border border-border/70 bg-muted/25 px-2.5 py-1.5">
                      <WorkflowStatusBadge status={ch.workflowStatus} stage={ch.stage} schedule={{ startAt: ch.startAt, dueDate: ch.dueDate }} today={today} />
                      <button
                        type="button"
                        onClick={() => onSelectTask(ch.id)}
                        className="min-w-0 flex-1 truncate text-left font-medium text-foreground hover:text-primary"
                      >
                        {wb.mask(ch.title)}
                      </button>
                      <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                        {ch.total > 0 ? `${ch.done}/${ch.total}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {depth < MAX_TASK_DEPTH && !locked && (
                <form className="flex items-center gap-1.5 pt-1" onSubmit={(e) => { e.preventDefault(); void submitChild(); }}>
                  <input
                    aria-label="在任务卡里新增子任务"
                    value={childTitle}
                    maxLength={120}
                    onChange={(e) => setChildTitle(e.target.value)}
                    placeholder={`新建第 ${depth + 1} 层子任务…`}
                    className="h-8 min-w-0 flex-1 rounded-xl border border-input bg-background px-2.5 text-xs outline-none focus:border-primary"
                  />
                  <Button type="submit" size="sm" variant="outline" className="h-8 rounded-xl" disabled={addingChild || !childTitle.trim()}>
                    <Plus className="size-3.5" />添加
                  </Button>
                </form>
              )}
            </div>
          </section>

          {/* 步骤进展与名下成果 */}
          {(task.steps.length > 0 || results.length > 0) && (
            <section className="space-y-2.5 rounded-2xl border border-border bg-card p-3.5">
              <h3 className="text-xs font-semibold text-foreground">步骤进度与成果</h3>
              {task.steps.length > 0 && (
                <ol className="space-y-1.5">
                  {task.steps.map((s) => (
                    <li key={s.id} className="flex items-center gap-2">
                      <CheckCircle2 className={`size-3.5 shrink-0 ${s.status === 'done' ? 'text-success' : s.status === 'doing' ? 'text-primary' : 'text-border'}`} />
                      <span className={s.status === 'todo' ? 'text-muted-foreground' : 'text-foreground'}>{s.title}</span>
                    </li>
                  ))}
                </ol>
              )}
              {results.length > 0 && (
                <ul className="space-y-1 border-t border-border/70 pt-2">
                  {results.map((r) => (
                    <li key={r.id}>
                      <Link to="/results/$id" params={{ id: r.id }} className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-muted">
                        <FileText className="size-3.5 shrink-0 text-primary" />
                        <span className="min-w-0 flex-1 truncate text-foreground">{wb.mask(r.title)}</span>
                        <span className="shrink-0 text-[11px] text-muted-foreground">{r.kind}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
