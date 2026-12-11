// L1→L2 子任务扇出派发预览卡（FanOutDispatchCard）、母任务按日聚焦联动条（ParentChildrenStrip）与 L2 母任务面包屑（ParentTaskBreadcrumb）。
import { Link } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { ArrowRight, ArrowUpLeft, ArrowUpRight, Calendar, CheckCircle2, ChevronRight, GitBranch, Loader2, Play } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { WorkflowStatusBadge } from '@/components/workbench/bits';
import { buildFanOutDrafts, partitionFanOutChildren, shouldShowFanOutDispatchCard, type FanOutOrigin } from '@/lib/sop-skill';
import { formatScheduleLabel, parentRollupOf, stageOf, todayIso, type TreeTask } from '@/lib/task-tree';
import { canBatchStartTask, type StepOutput, type WorkflowStep } from '@/lib/workbench-engine';
import { batchStartChildTasks, dispatchFanOutChildren } from '@/lib/workbench.functions';
import { layoutOf, stateOf, useWorkbench } from '@/lib/workbench-store';

export function ParentTaskBreadcrumb({ taskId }: { taskId: string }) {
  const wb = useWorkbench();
  const parentId = wb.kb.taskMeta[taskId]?.parentId;
  if (!parentId) return null;
  const parent = wb.tasks.find((x) => x.id === parentId);
  if (!parent) return null;
  return (
    <Link
      to="/tasks/$id"
      params={{ id: parent.id }}
      data-testid="parent-task-breadcrumb"
      title={`返回母任务：${wb.mask(parent.title)}`}
      className="inline-flex max-w-[260px] items-center gap-1 rounded-full border border-primary/30 bg-primary-soft/50 px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary-soft"
    >
      <ArrowUpLeft className="size-3.5 shrink-0" />
      <span className="truncate">母任务：{wb.mask(parent.title)}</span>
    </Link>
  );
}

export function FanOutDispatchCard({
  taskId,
  step,
  output,
}: {
  taskId: string;
  step: WorkflowStep;
  output: StepOutput;
}) {
  const wb = useWorkbench();
  const dispatchFn = useServerFn(dispatchFanOutChildren);
  const fanOut = step.fanOut;
  const today = todayIso();

  const existingChildren = useMemo(() => {
    return wb.tasks
      .filter((t) => wb.kb.taskMeta[t.id]?.parentId === taskId)
      .map((t) => ({
        id: t.id,
        title: t.title,
        fanOutOrigin: (wb.kb.taskMeta[t.id]?.fanOutOrigin ?? null) as FanOutOrigin | null,
      }));
  }, [wb.tasks, wb.kb.taskMeta, taskId]);

  const drafts = useMemo(() => {
    if (!fanOut?.enabled || !output.items.length) return [];
    return buildFanOutDrafts({
      sourceTaskId: taskId,
      sourceStepId: step.id,
      items: output.items,
      existingChildren,
      extractSchedule: fanOut.extractSchedule,
      today,
    });
  }, [fanOut, output.items, existingChildren, taskId, step.id, today]);

  const [selected, setSelected] = useState<Set<string>>(() => new Set(drafts.filter((d) => !d.alreadyDispatched).map((d) => d.itemId)));
  const [titles, setTitles] = useState<Record<string, string>>(() => Object.fromEntries(drafts.map((d) => [d.itemId, d.title])));
  const [dates, setDates] = useState<Record<string, string>>(() => Object.fromEntries(drafts.map((d) => [d.itemId, d.scheduleDate])));
  const [dispatching, setDispatching] = useState(false);

  const draftsKey = drafts.map((d) => `${d.itemId}:${d.alreadyDispatched ? 1 : 0}:${d.title}:${d.scheduleDate}`).join('|');

  useEffect(() => {
    setSelected(new Set(drafts.filter((d) => !d.alreadyDispatched).map((d) => d.itemId)));
    setTitles(Object.fromEntries(drafts.map((d) => [d.itemId, d.title])));
    setDates(Object.fromEntries(drafts.map((d) => [d.itemId, d.scheduleDate])));
  }, [taskId, step.id, draftsKey]);

  // 所有卡片都已派发后自动隐藏预览卡，避免与下方的「名下 L2 子任务」联动条双份重复。
  if (!fanOut?.enabled || !shouldShowFanOutDispatchCard(drafts)) return null;

  const pendingDrafts = drafts.filter((d) => !d.alreadyDispatched);
  const chosenItems = pendingDrafts.filter((d) => selected.has(d.itemId));
  const targetLabel = fanOut.targetMode === 'skill'
    ? `按 Skill 直跑（${fanOut.targetSkills.map((s) => s.name).join(' + ') || '待选'}）`
    : `下游业务 SOP「${fanOut.targetPlaybookTitle || wb.playbooks.find((p) => p.id === fanOut.targetPlaybookId)?.title || '自动匹配'}」`;

  const handleDispatch = async () => {
    if (!chosenItems.length || dispatching) return;
    setDispatching(true);
    try {
      const res = await dispatchFn({
        data: {
          sourceTaskId: taskId,
          stepId: step.id,
          targetMode: fanOut.targetMode,
          targetPlaybookId: fanOut.targetPlaybookId ?? null,
          targetSkills: fanOut.targetSkills,
          inheritProject: fanOut.inheritProject,
          inheritPriority: fanOut.inheritPriority,
          items: chosenItems.map((d) => {
            const day = (dates[d.itemId] ?? d.scheduleDate).trim();
            return {
              itemId: d.itemId,
              title: (titles[d.itemId] ?? d.title).trim() || d.title,
              body: d.body,
              ...(day ? { startAt: `${day}T09:00`, dueDate: `${day}T21:00` } : {}),
            };
          }),
        },
      });
      await wb.refresh();
      toast.success(`已派发 ${res.created.length} 条 L2 子任务${res.skipped ? `（跳过 ${res.skipped} 条已派发）` : ''}，均停在等确认状态`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '派发 L2 子任务失败');
    } finally {
      setDispatching(false);
    }
  };

  return (
    <section
      aria-label="派发 L2 子任务预览"
      data-testid="fanout-dispatch-card"
      className="mt-4 rounded-2xl border border-primary/30 bg-primary-soft/35 p-4 text-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="flex items-center gap-1.5 font-semibold text-foreground">
            <GitBranch className="size-4 text-primary" />
            L1 → L2 子任务扇出预览（{step.title}）
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            下游执行方式：{targetLabel} · 派发后自动继承资料与排期，停在等确认状态，绝不静默自动开跑。
          </p>
        </div>
        {pendingDrafts.length > 0 && (
          <Button
            type="button"
            size="sm"
            data-testid="fanout-dispatch-submit"
            disabled={!chosenItems.length || dispatching || wb.busy}
            onClick={() => void handleDispatch()}
          >
            {dispatching ? <Loader2 className="size-3.5 animate-spin" /> : <GitBranch className="size-3.5" />}
            派发已选 {chosenItems.length} 条 L2 子任务
          </Button>
        )}
      </div>

      <ul className="mt-3 space-y-2">
        {drafts.map((d) => {
          const checked = !d.alreadyDispatched && selected.has(d.itemId);
          return (
            <li
              key={d.itemId}
              data-testid="fanout-draft-row"
              className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs ${d.alreadyDispatched ? 'border-border/60 bg-muted/40 text-muted-foreground' : 'border-border bg-card'}`}
            >
              <input
                type="checkbox"
                disabled={d.alreadyDispatched || dispatching}
                checked={d.alreadyDispatched || checked}
                aria-label={`选择派发「${d.title}」`}
                onChange={() => setSelected((prev) => {
                  const next = new Set(prev);
                  if (next.has(d.itemId)) next.delete(d.itemId);
                  else next.add(d.itemId);
                  return next;
                })}
                className="size-3.5 shrink-0 accent-primary"
              />
              {d.alreadyDispatched ? (
                <>
                  <span className="min-w-0 flex-1 truncate font-medium">{wb.mask(d.title)}</span>
                  <span className="rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success">已派发</span>
                  {d.existingChildId && (
                    <Link to="/tasks/$id" params={{ id: d.existingChildId }} className="inline-flex items-center gap-0.5 text-primary hover:underline">
                      去查看<ArrowUpRight className="size-3" />
                    </Link>
                  )}
                </>
              ) : (
                <>
                  <Input
                    aria-label={`子任务标题：${d.title}`}
                    value={titles[d.itemId] ?? d.title}
                    maxLength={120}
                    onChange={(e) => setTitles((cur) => ({ ...cur, [d.itemId]: e.target.value }))}
                    className="h-7 min-w-44 flex-1 bg-background text-xs font-medium"
                  />
                  <label className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Calendar className="size-3 shrink-0" />
                    <input
                      type="date"
                      aria-label={`子任务排期：${d.title}`}
                      value={dates[d.itemId] ?? d.scheduleDate}
                      onChange={(e) => setDates((cur) => ({ ...cur, [d.itemId]: e.target.value }))}
                      className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                    />
                  </label>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ParentChildrenStrip({ taskId }: { taskId: string }) {
  const wb = useWorkbench();
  const batchStart = useServerFn(batchStartChildTasks);
  const [starting, setStarting] = useState(false);
  const today = todayIso();

  const allTreeNodes: (TreeTask & { title: string; readyToStart: boolean; hasQuestion: boolean; riskyFirstStep: boolean })[] = useMemo(() => {
    return wb.tasks.map((row) => {
      const st = stateOf(row);
      const l = layoutOf(row, wb.kb.taskMeta);
      const firstStep = st.steps[0];
      const riskyFirstStep = st.status === 'confirming' && !!firstStep && firstStep.kind !== 'work';
      const hasQuestion = st.status === 'confirming' && !!st.understanding.question && !st.answer;
      const readyToStart = canBatchStartTask(st).ok;
      return {
        ...l,
        title: row.title,
        stage: stageOf(st),
        updatedAt: row.updated_at,
        readyToStart,
        hasQuestion,
        riskyFirstStep,
      };
    });
  }, [wb.tasks, wb.kb.taskMeta]);

  const children = useMemo(() => allTreeNodes.filter((n) => n.parentId === taskId), [allTreeNodes, taskId]);
  const { actionableNow, todayOrOverdue, upcoming, done, primaryActionTask, primaryActionBucket, upcomingDateSpan } = useMemo(
    () => partitionFanOutChildren(children, today),
    [children, today],
  );
  const primaryLabel = useMemo(() => {
    if (!primaryActionTask) return '';
    if (primaryActionBucket === 'overdue') return '去处理已逾期';
    if (primaryActionBucket === 'today') return primaryActionTask.stage === 'confirm' ? '去执行今天' : '继续今天';
    return primaryActionTask.stage === 'confirm' ? '去执行这一条' : '继续推进';
  }, [primaryActionTask, primaryActionBucket]);

  if (!children.length) return null;

  const parentRow = wb.tasks.find((x) => x.id === taskId);
  const parentState = parentRow ? stateOf(parentRow) : null;
  const parentHasRemainingSteps = !!parentState && parentState.steps.some((s) => s.status !== 'done');
  const rollup = parentRollupOf(allTreeNodes, taskId, today);
  // 批量确认开工严格只作用于「今天与已逾期」子任务，绝不把未排期或未来排期的任务一起提前开工。
  const startableToday = todayOrOverdue.filter((c) => c.readyToStart);

  const handleBatchStart = async () => {
    if (!startableToday.length || starting) return;
    setStarting(true);
    try {
      const res = await batchStart({ data: { parentTaskId: taskId, childIds: startableToday.map((c) => c.id) } });
      await wb.refresh();
      if (res.startedIds.length) {
        toast.success(`已确认开工今日 ${res.startedIds.length} 条 L2 子任务${res.skipped.length ? `（跳过 ${res.skipped.length} 条需单条确认）` : ''}`);
      } else if (res.skipped.length) {
        toast.info(`未启动任何子任务：${res.skipped[0]?.reason ?? '请逐条确认'}`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '批量开工失败');
    } finally {
      setStarting(false);
    }
  };

  const renderChildRow = (ch: (typeof children)[number], highlight = false) => {
    const sched = formatScheduleLabel(ch.startAt, ch.dueDate, today, undefined, ch.stage);
    return (
      <li
        key={ch.id}
        className={`flex flex-wrap items-center justify-between gap-2 py-2 ${highlight ? 'rounded-xl bg-primary-soft/35 px-2.5 -mx-1' : ''}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkflowStatusBadge status={ch.workflowStatus} stage={ch.stage} schedule={{ startAt: ch.startAt, dueDate: ch.dueDate }} today={today} />
          <Link to="/tasks/$id" params={{ id: ch.id }} className="min-w-0 flex-1 truncate font-medium text-foreground hover:text-primary">
            {wb.mask(ch.title)}
          </Link>
          {ch.hasQuestion && <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-[10px] text-attention-foreground">需单条回答</span>}
          {ch.riskyFirstStep && <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-[10px] text-attention-foreground">首步高风险</span>}
          {sched && <span className="shrink-0 text-[11px] text-muted-foreground">{sched}</span>}
        </div>
        <Link to="/tasks/$id" params={{ id: ch.id }} className="shrink-0 font-medium text-primary hover:underline">
          进入 →
        </Link>
      </li>
    );
  };

  return (
    <section
      aria-label="名下 L2 子任务"
      data-testid="parent-children-strip"
      className="mt-4 rounded-2xl border border-border bg-card p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <GitBranch className="size-4 text-primary" />
          <span className="text-sm font-semibold text-foreground">名下 L2 子任务</span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            完成 {rollup.doneCount}/{rollup.childCount}
          </span>
          {todayOrOverdue.length > 0 ? (
            <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-medium text-primary">
              今日待推进 {todayOrOverdue.length}
            </span>
          ) : actionableNow.length > 0 ? (
            <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-medium text-primary">
              当前待推进 {actionableNow.length}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {primaryActionTask && (
            <Button asChild size="sm" className="h-7 px-2.5 text-xs" data-testid="primary-today-child">
              <Link to="/tasks/$id" params={{ id: primaryActionTask.id }}>
                {primaryLabel}
                <ArrowRight className="size-3" />
              </Link>
            </Button>
          )}
          {startableToday.length >= 2 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              data-testid="batch-start-children"
              disabled={starting || wb.busy}
              onClick={() => void handleBatchStart()}
            >
              {starting ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
              批量开工今日（{startableToday.length}）
            </Button>
          )}
          {rollup.state === 'ready_to_close' && (
            <>
              {parentHasRemainingSteps && (
                <span className="text-[11px] text-muted-foreground">母任务仍有后续步骤可继续，或直接收口</span>
              )}
              <Button
                type="button"
                size="sm"
                className="h-7 bg-success px-2.5 text-xs text-white hover:opacity-95"
                data-testid="parent-strip-closeout"
                disabled={wb.busy}
                onClick={async () => {
                  const ok = await wb.changeLayout([{ id: taskId, workflowStatus: 'done' }]);
                  if (ok) toast.success('已确认收口母任务');
                }}
              >
                <CheckCircle2 className="size-3" />子任务已完结 · 确认收口
              </Button>
            </>
          )}
        </div>
      </div>

      {actionableNow.length > 0 ? (
        <ul className="mt-2.5 space-y-1 divide-y divide-border/50">
          {actionableNow.map((ch) => renderChildRow(ch, ch.id === primaryActionTask?.id))}
        </ul>
      ) : (
        <p className="mt-2.5 rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          今天没有待执行的子任务{upcoming[0] ? `，下一条排在 ${formatScheduleLabel(upcoming[0].startAt, upcoming[0].dueDate, today, undefined, upcoming[0].stage) || '后续日期'}` : '。'}
        </p>
      )}

      {upcoming.length > 0 && (
        <details className="group mt-2.5 border-t border-border/60 pt-2" data-testid="upcoming-children-fold">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-1 py-1 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
              未来排期（{upcoming.length} 条{upcomingDateSpan ? ` · ${upcomingDateSpan}` : ''}）
            </span>
            <span className="text-[11px] text-muted-foreground/80">到日子自动置顶，点此提前查看</span>
          </summary>
          <ul className="mt-1.5 divide-y divide-border/50 pl-2">
            {upcoming.map((ch) => renderChildRow(ch))}
          </ul>
        </details>
      )}

      {done.length > 0 && (
        <details className="group mt-2 border-t border-border/60 pt-2" data-testid="done-children-fold">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 py-1 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground">
            <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
            已完成（{done.length} 条）
          </summary>
          <ul className="mt-1.5 divide-y divide-border/50 pl-2">
            {done.map((ch) => renderChildRow(ch))}
          </ul>
        </details>
      )}
    </section>
  );
}
