import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ArrowUpRight, Calendar, CalendarRange, ChartGantt, Check, ChevronRight, FileText, Flag, Folder, FolderInput, History, Inbox, LayoutGrid, List, ListTree, Loader2, Pencil, Plus, Search, SlidersHorizontal, Sparkles, Table2, Timer, Trash2, X } from "lucide-react";
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PageHeader, StageIcon, StepBar, WorkflowStatusPicker } from "@/components/workbench/bits";
import { FilterSelect, SaveViewButton, SortControl } from "@/components/workbench/BoardToolbar";
import { useBoardView } from "@/hooks/use-board-view";
import { createBoardViewPref } from "@/lib/board-filters";
import { TaskCardSheet, TaskTitleHover, type TaskCardNode } from "@/components/workbench/TaskCardSheet";
import { ResultTools, TaskListTools } from "@/components/workbench/PageTools";
import { TaskListChat } from "@/components/workbench/TaskListChat";
import { TaskGantt } from "@/components/workbench/TaskGantt";
import { TodayDueBanner } from "@/components/workbench/TodayDueBanner";
import { WorkbenchAuditBanner } from "@/components/workbench/WorkbenchAuditCard";
import { ChatBubbleTrigger, ChatSide, useChatOpen } from "@/components/workbench/ChatPanel";
import { useIsReplayReadOnly } from "@/components/workbench/ReplayWorkbenchProvider";
import {
  DATE_FILTERS, DATE_FILTER_LABEL, DEFAULT_ATOMIC_SCHEDULE_HOURS, DEFAULT_TASK_VIEW_RULE, HORIZON_LABEL, HORIZONS, HOURS, MAX_ATOMIC_SCHEDULE_HOURS, MAX_TASK_DEPTH, PRIORITIES, PRIORITY_LABEL,
  SORT_KEYS, SORT_LABEL, TABLE_COLS, TABLE_COL_LABEL, TASK_VIEW_LABEL, TURNS, TURN_LABEL, UNGROUPED, UNGROUPED_FILTER, VIEWS,
  WORKFLOW_STATUS_LABEL, WORKFLOW_STATUSES, addHoursIso, ancestorPath, applyChanges, assessTaskScheduleGranularity, buildHourlyPresets, buildTaskForest,
  canReparent, changedIds, cleanProject, countActiveFilters, datePartOf, detectScheduleOverlaps, filterTasks, flattenGroups,
  formatScheduleLabel, getTaskViewRule, groupByTurn, groupNested, groupResultsByStep, hourPartOf, nowHourIso, parentRollupOf, parseCol, parseDims, parseMode,
  partitionTreesByDone, scheduleBucketOf, scheduleDurationHours, scheduleKeyOf, setTaskViewRule, sopProgressSummary, sortRows, sortTasksBy, stageOf, todayDueTasks, todayIso,
  type Horizon, type Layout, type LayoutChange, type Mode, type NestedGroup, type Priority, type SingleTaskViewRule, type SortKey,
  type TableCol, type TaskBranch, type TaskFilter, type TaskViewKind, type TaskViewPref, type Turn, type View,
  type WorkflowStatus,
} from "@/lib/task-tree";
import { listLayoutBackups, restoreLayout } from "@/lib/workbench.functions";
import {
  layoutOf,
  stateOf,
  useKnowledgeStore,
  useSessionStore,
  useTasksStore,
  useUiPanelStore,
  type TasksContextValue,
} from "@/lib/workbench-store";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const Route = createFileRoute("/tasks/")({
  validateSearch: (search: Record<string, unknown>): { by?: string; desc?: string; p?: string; mode?: Mode; sort?: TableCol; dir?: "desc"; card?: string } => {
    const raw = search["by"] ?? search["view"];
    const p = typeof search["p"] === "string" ? search["p"].slice(0, 40) : "";
    const card = typeof search["card"] === "string" && UUID_RE.test(search["card"]) ? search["card"] : undefined;
    const mode = parseMode(search["mode"]);
    const sort = mode === "table" ? parseCol(search["sort"]) : undefined;
    const extra = {
      ...(mode ? { mode } : {}),
      ...(sort ? { sort, ...(search["dir"] === "desc" ? { dir: "desc" as const } : {}) } : {}),
      ...(card ? { card } : {}),
    };
    if (!raw) return { ...(p ? { p } : {}), ...extra };
    const dims = parseDims(raw);
    const desc = parseDims(search["desc"] ?? "").filter((d) => dims.includes(d) && String(search["desc"] ?? "").includes(d));
    return { by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}), ...extra };
  },
  head: () => ({
    meta: [
      { title: "任务清单 · 线索 AI" },
      { name: "description", content: "先看等你处理的事，其余 AI 在做；支持日期排期、6 层母子任务与多维筛选。" },
      { property: "og:title", content: "任务清单 · 线索 AI" },
      { property: "og:description", content: "先看等你处理的事，其余 AI 在做；支持日期排期、6 层母子任务与多维筛选。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: TasksPage,
});

const VIEW_LABEL: Record<View, string> = { project: "按项目", status: "按状态", priority: "按优先级", horizon: "按长短期", date: "按日期" };
const PRIORITY_TONE: Record<Priority, string> = { high: "bg-attention-soft text-attention-foreground", medium: "bg-primary-soft text-accent-foreground", low: "bg-muted text-muted-foreground" };
type Node = TaskCardNode & {
  was: Layout;
  changed: boolean;
};

type AutoActivateBadgeInfo = {
  label: string;
  tone: string;
  title: string;
};

function pickLatestByAt<T extends { at?: string }>(items: readonly T[]): T | null {
  let best: T | null = null;
  let bestTs = -Infinity;
  for (const item of items) {
    const ts = item.at ? Date.parse(item.at) : NaN;
    const score = Number.isFinite(ts) ? ts : 0;
    if (!best || score > bestTs) {
      best = item;
      bestTs = score;
    }
  }
  return best;
}

function startTimeLabelOf(startAt?: string | null): string {
  if (!startAt) return "";
  const m = /T(\d{2}:\d{2})/.exec(startAt);
  if (m) return m[1]!;
  const h = hourPartOf(startAt);
  return h ? `${h}:00` : "";
}

const Picking = createContext<{ on: boolean; picked: Set<string>; toggle: (id: string) => void; ask: (ids: string[]) => void }>({ on: false, picked: new Set(), toggle: () => undefined, ask: () => undefined });
const ScheduleHealthCtx = createContext<{
  parentIds: ReadonlySet<string>;
  overlapByTaskId: ReadonlyMap<string, string>;
  autoActivateByTaskId: ReadonlyMap<string, AutoActivateBadgeInfo>;
}>({
  parentIds: new Set(),
  overlapByTaskId: new Map(),
  autoActivateByTaskId: new Map(),
});

const TASKS_BOARD_VIEW_PREF = createBoardViewPref<TaskFilter, TaskViewKind, SingleTaskViewRule, TaskViewPref>("tasks", {
  defaultMode: "list",
  defaultRule: DEFAULT_TASK_VIEW_RULE,
  countFilters: countActiveFilters,
  getRule: getTaskViewRule,
  setRule: setTaskViewRule,
});

function viewSearchParams(savedPref: TaskViewPref | null | undefined, kind: TaskViewKind) {
  if (kind === "list") return {};
  const r = getTaskViewRule(savedPref, kind);
  const rDims = kind === "tree" ? (r?.by ?? ["project"]) : r?.by;
  const rDesc = rDims ? (r?.desc?.filter((x) => rDims.includes(x)) ?? []) : [];
  return {
    ...(rDims ? { by: rDims.join(","), ...(rDesc.length ? { desc: rDesc.join(",") } : {}) } : {}),
    ...(kind === "table" && r?.tableSort ? { sort: r.tableSort, ...(r.tableDir === "desc" ? { dir: "desc" as const } : {}) } : {}),
    ...(kind !== "tree" ? { mode: kind } : {}),
  };
}

function TasksPage() {
  const search = Route.useSearch();
  return <TasksPageContent searchOverride={search} />;
}

export function TasksPageContent({ searchOverride }: { searchOverride?: ReturnType<typeof Route.useSearch> }) {
  const { userId, mask, refresh, kb } = useSessionStore();
  const isReplayReadOnly = useIsReplayReadOnly();
  const { tasks, results, taskMeta, busy, hasMore, submit, removeTasks, changeLayout, loadMore } = useTasksStore();
  const { materials } = useKnowledgeStore();
  const { assistant, ask, layoutProposal: proposal, setLayoutProposal, taskPlan: plan, setTaskPlan, viewPrefs, saveViewPref } = useUiPanelStore();
  const search = searchOverride ?? {};
  const mode = proposal ? undefined : search.mode;
  const currentViewKind: TaskViewKind = mode ?? (search.by ? "tree" : "list");
  const savedPref = viewPrefs?.tasks;
  const savedRule = getTaskViewRule(savedPref, currentViewKind);
  const dims = search.by ? parseDims(search.by) : (savedRule?.by ?? ["project"]);
  const desc = search.by ? (search.desc ? parseDims(search.desc) : []) : (savedRule?.desc ?? []);
  const view: View = dims[0] ?? "project";
  const keep = { ...(mode ? { mode } : {}), ...(mode === "table" && search.sort ? { sort: search.sort, ...(search.dir ? { dir: "desc" as const } : {}) } : {}) };
  const searchFor = (nextDims: View[], nextDesc: View[]) => { const d = nextDesc.filter((x) => nextDims.includes(x)); return { by: nextDims.join(","), ...(d.length ? { desc: d.join(",") } : {}), ...keep }; };
  const organize = (!!search.by && !mode) || !!proposal;
  const grouped = organize || !!mode;
  const [chatOpen, setChatOpen] = useChatOpen(false);
  const canChat = !!userId;
  const [creating, setCreating] = useState("");
  const [activeCardId, setActiveCardId] = useState<string | null>(() => search.card ?? null);
  useEffect(() => {
    if (search.card) setActiveCardId(search.card);
  }, [search.card]);

  const bv = useBoardView(TASKS_BOARD_VIEW_PREF, {
    savedPref,
    controlledMode: currentViewKind,
    initialFilter: search.p ? { project: search.p } : undefined,
    suppressSavedFilterHydration: Boolean(search.p),
    normalizeSavedRule: (saved) => ({
      ...saved,
      desc: saved.desc.filter((x) => saved.by.includes(x)),
      filter: TASKS_BOARD_VIEW_PREF.normalizeFilter(saved.filter ?? {}),
      ...(saved.tableSort ? { tableSort: saved.tableSort, tableDir: saved.tableDir ?? "asc" } : {}),
    }),
    buildRule: (base) => ({
      ...base,
      by: currentViewKind === "list" ? (["project"] as View[]) : dims,
      desc: currentViewKind === "list" ? [] : desc.filter((x) => dims.includes(x)),
      filter: !base.filter.project && search.p
        ? TASKS_BOARD_VIEW_PREF.normalizeFilter({ ...base.filter, project: search.p })
        : base.filter,
      ...(currentViewKind === "table" && search.sort
        ? { tableSort: search.sort, tableDir: search.dir === "desc" ? "desc" as const : "asc" as const }
        : {}),
    }),
    onSavePref: (nextPref) => saveViewPref("tasks", nextPref),
    onSaved: (vk) => toast.success(`已保存「${TASK_VIEW_LABEL[vk]}」视图规则（不影响其他视图）`),
    onReset: (vk) => toast.success(`已清除「${TASK_VIEW_LABEL[vk]}」视图的保存规则`),
  });
  const {
    sortKey,
    setSortKey,
    sortDesc,
    setSortDesc,
    showFilters,
    setShowFilters,
    filter,
    setFilter,
    resetFilter,
    savingPref,
    normalizedSaved,
    prefDirty,
    saveView,
    resetView,
  } = bv;
  const activeFilter: TaskFilter = !filter.project && search.p ? { ...filter, project: search.p } : filter;
  const filterCount = countActiveFilters(activeFilter);

  // 实时时钟：跨分钟/跨天或切回标签页时自动刷新今天日期，保证日期分桶与自动工作流状态实时推进。
  const [clock, setClock] = useState(() => ({ today: todayIso(), nowIso: nowHourIso() }));
  useEffect(() => {
    const tick = () => {
      const nextToday = todayIso();
      const nextNow = nowHourIso();
      setClock((cur) => (cur.today === nextToday && cur.nowIso === nextNow ? cur : { today: nextToday, nowIso: nextNow }));
    };
    const timer = window.setInterval(tick, 60_000);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  const { today, nowIso } = clock;

  const base = tasks.map((t) => layoutOf(t, taskMeta));
  const shown = proposal ? applyChanges(base, proposal) : base;
  const changed = new Set(proposal ? changedIds(base, shown) : []);
  const byId = new Map(shown.map((l) => [l.id, l]));
  const allNodes: Node[] = tasks.map((t) => {
    const st = stateOf(t); const was = layoutOf(t, taskMeta);
    return {
      ...(byId.get(t.id) ?? was),
      sop: st.sample ? "" : st.playbookTitle,
      was,
      changed: changed.has(t.id),
      stage: stageOf(st),
      updatedAt: t.updated_at,
      title: t.title,
      sample: st.sample,
      todo: todoOf(st),
      done: st.steps.filter((s) => s.status === "done").length,
      total: st.steps.length,
      doing: st.steps.find((s) => s.status === "doing")?.title ?? "",
      steps: st.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
      stepItemOrder: Object.fromEntries(st.outputs.map((o) => [o.stepId, o.items.map((it) => it.title)])),
    };
  });
  const allById = new Map(allNodes.map((n) => [n.id, n]));
  const scheduleHealth = useMemo(() => {
    const parentIds = new Set<string>();
    for (const node of allNodes) {
      if (node.parentId && node.stage !== "done" && node.workflowStatus !== "done" && node.workflowStatus !== "canceled") {
        parentIds.add(node.parentId);
      }
    }
    const overlapByTaskId = new Map<string, string>();
    for (const ov of detectScheduleOverlaps(
      allNodes.map((n) => ({
        id: n.id,
        title: n.title,
        status: n.stage === "done" ? "done" : "running",
        workflowStatus: n.workflowStatus ?? null,
        parentId: n.parentId ?? null,
        startAt: n.startAt ?? null,
        dueDate: n.dueDate ?? null,
        isSample: n.sample,
      })),
    )) {
      if (!overlapByTaskId.has(ov.a.id)) overlapByTaskId.set(ov.a.id, `与「${ov.b.title.slice(0, 14)}」在 ${ov.overlapWindow} 撞车`);
      if (!overlapByTaskId.has(ov.b.id)) overlapByTaskId.set(ov.b.id, `与「${ov.a.title.slice(0, 14)}」在 ${ov.overlapWindow} 撞车`);
    }
    const autoRuns = kb?.autoActivation?.runs ?? [];
    const notifyLogs = kb?.ownerNotify?.logs ?? [];
    const autoActivateByTaskId = new Map<string, AutoActivateBadgeInfo>();
    const autoActivateTaskIds = new Set<string>();
    for (const t of tasks) {
      const st = stateOf(t);
      const layout = byId.get(t.id) ?? layoutOf(t, taskMeta);
      const enabled = Boolean(taskMeta?.[t.id]?.autoActivate?.enabled || st.autoActivate?.enabled);
      const active = !st.sample && st.status !== "done" && layout.workflowStatus !== "done" && layout.workflowStatus !== "canceled";
      if (!enabled || !active) continue;
      autoActivateTaskIds.add(t.id);
      const latestRun = pickLatestByAt(autoRuns.filter((r) => r.taskId === t.id));
      const latestNotify = pickLatestByAt(notifyLogs.filter((l) => l.taskId === t.id));
      if (latestRun?.status === "failed") {
        autoActivateByTaskId.set(t.id, {
          label: "⚠️ 自动激活受阻",
          tone: "bg-destructive/10 text-destructive",
          title: latestRun.reason || "到点自动激活受阻，请点开查看原因",
        });
      } else if (latestNotify?.status === "sent" && st.status === "waiting") {
        autoActivateByTaskId.set(t.id, {
          label: "🔔 已推通知待验收",
          tone: "bg-attention-soft text-attention-foreground",
          title: latestNotify.title || "已推送待验收通知，等待你确认",
        });
      } else {
        const timePart = startTimeLabelOf(layout.startAt);
        autoActivateByTaskId.set(t.id, {
          label: `⏰ ${timePart || "到点"} 自动激活`,
          tone: "bg-primary-soft text-primary",
          title: "已开启到点自动激活（仅自动跑只读采集/起草，高风险必停）",
        });
      }
    }
    return { parentIds, overlapByTaskId, autoActivateByTaskId, autoActivateTaskIds };
  }, [allNodes, tasks, taskMeta, kb?.autoActivation?.runs, kb?.ownerNotify?.logs, byId]);
  const filteredNodes = sortTasksBy(filterTasks(allNodes, activeFilter, today, nowIso), sortKey, sortDesc, today, nowIso);
  const dueToday = todayDueTasks(allNodes, today, nowIso);

  const groups = groupNested(filteredNodes, dims, desc, today, nowIso);
  const projects = [...new Set(allNodes.map((n) => n.project).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh"));
  const sops = [...new Set(allNodes.map((n) => n.sop).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh"));
  const locked = !!proposal || assistant.busy;
  const orphans = hasMore ? [] : results.filter((r) => !tasks.some((t) => t.id === r.taskId));
  const waiting = filteredNodes.filter((n) => n.stage === "confirm" || n.stage === "decide").length;
  const finished = filteredNodes.filter((n) => n.stage === "done").length;

  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [doomed, setDoomed] = useState<string[] | null>(null);
  const [withFiles, setWithFiles] = useState(false);
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const doomedTasks = (doomed ?? []).map((id) => allNodes.find((n) => n.id === id)).filter((n): n is Node => !!n);
  const doomedResults = results.filter((r) => doomed?.includes(r.taskId)).length;
  const doomedFiles = materials.filter((m) => m.task_id && doomed?.includes(m.task_id)).length;
  const move = (change: LayoutChange): Promise<boolean> => (locked ? Promise.resolve(false) : changeLayout([change]));
  const addChildTask = async (parent: Node, title: string): Promise<boolean> => {
    const clean = title.trim();
    if (!clean || locked) return false;
    const newId = await submit(clean);
    if (!newId) return false;
    const parentStart = parent.startAt ?? null;
    const parentDur = scheduleDurationHours(parent.startAt, parent.dueDate);
    const childStartAt = parentStart
      ? (hourPartOf(parentStart) ? parentStart : `${datePartOf(parentStart)}T09:00`)
      : null;
    const childDueDate = childStartAt
      ? (parent.dueDate && parentDur !== null && parentDur > 0 && parentDur <= MAX_ATOMIC_SCHEDULE_HOURS
          ? parent.dueDate
          : addHoursIso(childStartAt, DEFAULT_ATOMIC_SCHEDULE_HOURS))
      : null;
    await changeLayout([{
      id: newId,
      project: parent.project,
      priority: parent.priority,
      horizon: parent.horizon,
      parentId: parent.id,
      ...(childStartAt ? { startAt: childStartAt } : {}),
      ...(childDueDate ? { dueDate: childDueDate } : {}),
    }]);
    toast.success(`已添加子任务「${clean.slice(0, 20)}」`);
    return true;
  };
  const adopt = async () => { if (!proposal) return; const n = proposal.length; if (await changeLayout(proposal, "AI 整理之前")) { setLayoutProposal(null); toast.success(`已调整 ${n} 件。改动前的结构已备份，可在“还原”里找回`); } };

  return (
    <div className={`mx-auto w-full px-3.5 pb-24 pt-4 sm:px-5 sm:pt-6 md:px-8 ${mode === "table" || mode === "gantt" ? "max-w-6xl" : "max-w-4xl"}`}>
      <TaskListTools tasks={tasks} /><ResultTools results={results} />
      <ConfirmDelete open={!!doomed} onOpenChange={(o) => { if (!o) setDoomed(null); }} title={doomedTasks.length === 1 ? `删除「${mask(doomedTasks[0]?.title ?? "")}」？` : `删除这 ${doomedTasks.length} 件任务？`}
        onConfirm={async () => { const n = doomedTasks.length; const ok = await removeTasks(doomedTasks.map((t) => t.id), withFiles); if (ok) { setPicked(new Set()); setPicking(false); if (plan) setTaskPlan({ create: plan.create, remove: [] }); toast.success(`已删除 ${n} 件任务`); } return ok; }}>
        <p>会一起删掉：这{doomedTasks.length > 1 ? "些" : "件"}任务的步骤进度和过程记录{doomedResults ? `、名下的 ${doomedResults} 份成果` : ""}。删除后不能恢复。</p>
        <p>会保留：所用的 SOP、知识库里的资料。</p>
        {doomedFiles > 0 && <label className="flex items-start gap-2 text-foreground"><input type="checkbox" className="mt-1" checked={withFiles} onChange={(e) => setWithFiles(e.target.checked)} /><span>同时删除它归档到知识库的 {doomedFiles} 份产出文件（不勾就留在知识库里）</span></label>}
        {doomedTasks.some((t) => t.stage === "running") && <p className="text-attention-foreground">其中有 AI 正在做的任务，没做完的那份结果会作废。</p>}
      </ConfirmDelete>
      <ScheduleHealthCtx.Provider value={scheduleHealth}>
      <Picking.Provider value={{ on: picking, picked, toggle, ask: (ids) => { setWithFiles(false); setDoomed(ids); } }}>
      <PageHeader icon={ListTree} title="任务清单" hint={organize ? "任务树：按项目、状态、优先级、长短期与日期归类，支持 6 层母子任务。" : mode ? "换个看法：分组、排序和筛选照旧，点任何一件直接去处理。" : "先处理等你的事，其余 AI 在做；可切换工作流状态、挂接子任务与计划日期。"}>
        {allNodes.length > 0 && (picking
          ? <><Button size="sm" variant="destructive" disabled={!picked.size || locked} onClick={() => { setWithFiles(false); setDoomed([...picked]); }}><Trash2 className="size-4" />删除所选（{picked.size}）</Button><Button size="sm" variant="ghost" onClick={() => { setPicking(false); setPicked(new Set()); }}>取消</Button></>
          : <Button size="sm" variant="ghost" onClick={() => setPicking(true)}>选择</Button>)}
        {organize && userId && <Backups disabled={locked} onRestored={refresh} />}
        {userId && !isReplayReadOnly && (
          <Button asChild variant="outline" size="sm" data-testid="tasks-replay-link">
            <Link to="/replay" search={{ board: "tasks" }}>
              <History className="size-4" />
              历史快照
            </Link>
          </Button>
        )}
      </PageHeader>
      {userId && <WorkbenchAuditBanner board="tasks" />}

      {allNodes.length > 0 && !proposal && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label="换个看法" data-testid="view-switch" className="inline-flex max-w-full overflow-x-auto rounded-xl border border-border bg-card p-0.5 text-sm">
            {([
              ["list", "清单", List],
              ["tree", "任务树", FolderInput],
              ["gallery", "画册", LayoutGrid],
              ["table", "表格", Table2],
              ["gantt", "甘特", ChartGantt],
            ] as const).map(([k, label, Icon]) => {
              const on = k === "list" ? !grouped : k === "tree" ? organize : mode === k;
              return <Link key={k} to="/tasks" search={viewSearchParams(savedPref, k)} aria-pressed={on} className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs transition-colors sm:px-3 sm:text-sm ${on ? "bg-primary-soft font-medium text-primary" : "text-muted-foreground hover:text-foreground"}`}><Icon className="size-3.5" />{label}</Link>;
            })}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <SortControl
              value={sortKey}
              options={SORT_KEYS}
              labels={SORT_LABEL}
              desc={sortDesc}
              onChangeKey={setSortKey}
              onToggleDesc={() => setSortDesc((v) => !v)}
            />
            <button type="button" aria-pressed={!!activeFilter.hideDone} onClick={() => setFilter((f) => ({ ...f, hideDone: !f.hideDone }))} className={`h-8 rounded-xl border px-2.5 transition-colors ${activeFilter.hideDone ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}>
              隐藏已完成
            </button>
            <button type="button" aria-expanded={showFilters} data-testid="task-filter-toggle" onClick={() => setShowFilters((v) => !v)} className={`inline-flex h-8 items-center gap-1.5 rounded-xl border px-2.5 transition-colors ${showFilters || filterCount > 0 ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}>
              <SlidersHorizontal className="size-3.5" />
              <span>筛选{filterCount > 0 ? ` · ${filterCount}` : ""}</span>
            </button>
            <SaveViewButton
              hasSaved={!!normalizedSaved}
              dirty={prefDirty}
              saving={savingPref}
              viewLabel={TASK_VIEW_LABEL[currentViewKind]}
              testId="tasks-save-view"
              onSave={() => void saveView()}
              onReset={() => void resetView()}
            />
          </div>
        </div>
      )}

      {allNodes.length > 0 && showFilters && (
        <section aria-label="筛选条件" data-testid="task-filter-panel" className="mt-3 space-y-2.5 rounded-2xl border border-border bg-card/80 p-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative w-full min-w-0 sm:min-w-48 sm:flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
              <input aria-label="搜索任务" value={activeFilter.q ?? ""} onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))} placeholder="搜任务名、项目、SOP、母任务或日期…" className="h-8 w-full rounded-xl border border-input bg-background pl-8 pr-2.5 text-xs outline-none focus:border-primary" />
            </label>
            <FilterSelect
              ariaLabel="按层级筛选"
              value={activeFilter.level ?? "all"}
              onValueChange={(v) => setFilter((f) => ({ ...f, level: v as "all" | "root" }))}
              options={[{ value: "all", label: "全部层级" }, { value: "root", label: "只看顶层母任务" }]}
            />
            {filterCount > 0 && (
              <button type="button" onClick={resetFilter} className="inline-flex h-8 items-center gap-1 rounded-xl px-2 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-3.5" />清空筛选</button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按日期筛选">
            <span className="mr-1 text-muted-foreground">日期：</span>
            {DATE_FILTERS.map((df) => {
              const on = (activeFilter.date ?? "all") === df;
              return (
                <button key={df} type="button" aria-pressed={on} onClick={() => setFilter((f) => ({ ...f, date: df }))} className={`rounded-full border px-2.5 py-1 transition-colors ${on ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}>
                  {DATE_FILTER_LABEL[df]}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <FilterSelect
              ariaLabel="按任务状态筛选"
              value={activeFilter.workflowStatus ?? "all"}
              onValueChange={(v) => setFilter((f) => ({ ...f, workflowStatus: v as "all" | WorkflowStatus }))}
              options={[{ value: "all", label: "状态：全部" }, ...WORKFLOW_STATUSES.map((ws) => ({ value: ws, label: WORKFLOW_STATUS_LABEL[ws] }))]}
            />
            <FilterSelect
              ariaLabel="按处理方筛选"
              value={activeFilter.turn ?? "all"}
              onValueChange={(v) => setFilter((f) => ({ ...f, turn: v as "all" | Turn }))}
              options={[{ value: "all", label: "轮次：全部" }, ...TURNS.map((tr) => ({ value: tr, label: TURN_LABEL[tr] }))]}
            />
            <FilterSelect
              ariaLabel="按项目筛选"
              value={activeFilter.project ?? ""}
              onValueChange={(v) => setFilter((f) => ({ ...f, project: v }))}
              options={[{ value: "", label: "项目：全部" }, ...projects.map((p) => ({ value: p, label: p })), { value: UNGROUPED_FILTER, label: UNGROUPED }]}
            />
            <FilterSelect
              ariaLabel="按优先级筛选"
              value={activeFilter.priority ?? "all"}
              onValueChange={(v) => setFilter((f) => ({ ...f, priority: v as "all" | Priority }))}
              options={[{ value: "all", label: "优先级：全部" }, ...PRIORITIES.map((pr) => ({ value: pr, label: `优先级 ${PRIORITY_LABEL[pr]}` }))]}
            />
            <FilterSelect
              ariaLabel="按长短期筛选"
              value={activeFilter.horizon ?? "all"}
              onValueChange={(v) => setFilter((f) => ({ ...f, horizon: v as "all" | Horizon }))}
              options={[{ value: "all", label: "长短期：全部" }, ...HORIZONS.map((hz) => ({ value: hz, label: HORIZON_LABEL[hz] }))]}
            />
            {sops.length > 0 && (
              <FilterSelect
                ariaLabel="按业务 SOP 筛选"
                value={activeFilter.sop ?? ""}
                onValueChange={(v) => setFilter((f) => ({ ...f, sop: v }))}
                className="max-w-52"
                options={[{ value: "", label: "所用 SOP：全部" }, ...sops.map((s) => ({ value: s, label: s }))]}
              />
            )}
          </div>
        </section>
      )}

      {allNodes.length > 0 && !proposal && dueToday.length > 0 && (
        <TodayDueBanner
          items={dueToday}
          allById={allById}
          today={today}
          nowIso={nowIso}
          variant="tasks-card"
          locked={locked}
          onDefer={(change) => move(change)}
        />
      )}

      {plan && (
        <section aria-label="AI 提的新建和删除" data-testid="task-plan" className="mt-4 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm">
          <div className="flex items-start justify-between gap-3">
            <p className="text-attention-foreground"><span className="font-medium">这是 AI 列的方案，还没有做。</span>逐项点了才生效。</p>
            <button type="button" aria-label="收起这份方案" onClick={() => setTaskPlan(null)} className="rounded-md p-1 text-attention-foreground hover:bg-card"><X className="size-4" /></button>
          </div>
          {plan.create.length > 0 && (
            <ul className="mt-3 space-y-2" aria-label="建议新建">
              {plan.create.map((text) => (
                <li key={text} className="flex items-start gap-3 rounded-xl border border-border bg-card px-3 py-2">
                  <Plus className="mt-0.5 size-4 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1 whitespace-pre-wrap leading-relaxed">{mask(text)}<span className="mt-0.5 block text-xs text-muted-foreground">新建后先等你确认 AI 的理解，不会自己开跑。</span></span>
                  <Button size="sm" disabled={!!creating || busy} data-testid="plan-create" onClick={async () => { setCreating(text); const id = await submit(text); setCreating(""); if (id) { setTaskPlan({ create: plan.create.filter((x) => x !== text), remove: plan.remove }); toast.success("已新建，在「等我处理」里"); } }}>{creating === text ? <Loader2 className="size-3.5 animate-spin" /> : null}新建这件事</Button>
                </li>
              ))}
            </ul>
          )}
          {plan.remove.some((id) => allNodes.some((n) => n.id === id)) && (
            <div className="mt-3 rounded-xl border border-destructive/30 bg-card px-3 py-2" aria-label="建议删除">
              <p className="font-medium">AI 认为你想删掉这 {plan.remove.filter((id) => allNodes.some((n) => n.id === id)).length} 件：</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">{plan.remove.flatMap((id) => { const n = allNodes.find((x) => x.id === id); return n ? [<li key={id}>{mask(n.title)}</li>] : []; })}</ul>
              <div className="mt-2 flex justify-end"><Button size="sm" variant="outline" className="border-destructive/40 text-destructive hover:bg-destructive/10" data-testid="plan-delete" onClick={() => { setWithFiles(false); setDoomed(plan.remove.filter((id) => allNodes.some((n) => n.id === id))); }}><Trash2 className="size-3.5" />核对后删除…</Button></div>
            </div>
          )}
          {!plan.create.length && !plan.remove.some((id) => allNodes.some((n) => n.id === id)) && <p className="mt-2 text-muted-foreground">这份方案里的事都处理完了。</p>}
        </section>
      )}

      {!grouped && allNodes.length > 0 && (
        <TurnList nodes={filteredNodes} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} sortKey={sortKey} sortDesc={sortDesc} locked={locked} onMove={move} onAddChild={addChildTask} onOpenCard={setActiveCardId} />
      )}
      {grouped && allNodes.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div role="group" aria-label="怎么分组" className="flex flex-wrap items-center gap-1.5 text-sm">
            <span className="text-xs text-muted-foreground">依次按</span>
            {VIEWS.map((v) => { const at = dims.indexOf(v); const on = at >= 0; const down = desc.includes(v); return (
              <span key={v} className={`inline-flex items-center overflow-hidden rounded-full border transition-colors ${on ? "border-primary bg-primary-soft text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}>
                <Link to="/tasks" search={searchFor(on ? (dims.length > 1 ? dims.filter((d) => d !== v) : dims) : [...dims, v], desc)} aria-pressed={on} title={on ? (dims.length > 1 ? "点一下去掉这一层" : "至少留一层") : "点一下加一层"} className="flex items-center gap-1.5 py-1 pl-3 pr-2">
                  {on && dims.length > 1 && <span className="flex size-4 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground">{at + 1}</span>}{VIEW_LABEL[v].replace("按", "")}
                </Link>
                {on && <Link to="/tasks" search={searchFor(dims, down ? desc.filter((d) => d !== v) : [...desc, v])} aria-label={`${VIEW_LABEL[v]}：现在是${down ? "倒序" : "正序"}，点一下反过来`} title={down ? "倒序，点一下改正序" : "正序，点一下改倒序"} className="border-l border-primary/30 px-1.5 py-1 hover:bg-primary hover:text-primary-foreground">{down ? <ArrowDownWideNarrow className="size-3.5" /> : <ArrowUpNarrowWide className="size-3.5" />}</Link>}
              </span>
            ); })}
          </div>
          <p className="flex items-center gap-3 text-xs text-muted-foreground" data-testid="task-counts"><span className="flex items-center gap-1"><StageIcon stage="decide" className="size-3.5" />等我 {waiting}</span><span className="flex items-center gap-1"><StageIcon stage="running" className="size-3.5" />在做 {filteredNodes.length - waiting - finished}</span><span className="flex items-center gap-1"><StageIcon stage="done" className="size-3.5" />做完 {finished}</span></p>
        </div>
      )}

      {(proposal || (assistant.busy && assistant.pending)) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm text-attention-foreground" role="status">
          {proposal
            ? <><span><span className="font-medium">这是 AI 提的方案，还没有生效。</span> {changed.size} 件任务会调整，已用边框标出；任务和成果一件都不会少。</span><span className="flex gap-2"><Button size="sm" onClick={() => void adopt()}><Check className="size-3.5" />就这么定</Button><Button size="sm" variant="outline" className="bg-card" onClick={() => setLayoutProposal(null)}><X className="size-3.5" />不采用</Button></span></>
            : <span className="flex items-center gap-2"><Loader2 className="size-4 animate-spin" />{assistant.status || "AI 正在想…"}</span>}
        </div>
      )}

      {allNodes.length > 0 && filteredNodes.length === 0 && (
        <div className="mt-6 flex flex-col items-center rounded-2xl border border-dashed border-border px-6 py-10 text-center text-sm">
          <p className="font-medium text-foreground">没有符合当前筛选条件的任务</p>
          <Button type="button" variant="outline" size="sm" className="mt-3" onClick={resetFilter}>清空筛选看全部</Button>
        </div>
      )}

      <div className={organize ? "mt-4 space-y-3" : "hidden"}>
        {organize && groups.map((g) => <GroupCard key={`${dims.join()}-${g.key}`} group={g} view={view} projects={projects} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} sortKey={sortKey} sortDesc={sortDesc} onMove={move} onAddChild={addChildTask} onOpenCard={setActiveCardId} onAskGroup={() => void ask("tasks", "请把未归类的任务归到合适的项目里，并判断它们的优先级和长期短期。")} />)}
      </div>
      {mode === "gallery" && filteredNodes.length > 0 && <Gallery groups={flattenGroups(groups)} allById={allById} today={today} sortKey={sortKey} sortDesc={sortDesc} locked={locked} onMove={move} onOpenCard={setActiveCardId} />}
      {mode === "table" && filteredNodes.length > 0 && <TaskTable groups={flattenGroups(groups)} allById={allById} today={today} sort={search.sort} desc={search.dir === "desc"} sortKey={sortKey} sortDesc={sortDesc} base={{ by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}) }} locked={locked} onMove={move} onOpenCard={setActiveCardId} />}
      {mode === "gantt" && filteredNodes.length > 0 && (
        <TaskGantt<Node>
          groups={flattenGroups(groups)}
          allById={allById}
          today={today}
          nowIso={nowIso}
          sortKey={sortKey}
          sortDesc={sortDesc}
          autoActivateTaskIds={scheduleHealth.autoActivateTaskIds}
          onOpenCard={setActiveCardId}
          renderStatusControl={(t) => <TaskStatusControl t={t} allNodes={allNodes} today={today} locked={locked} onMove={move} />}
          renderDateControl={(t) => <DatePickerPill t={t} today={today} nowIso={nowIso} locked={locked} onMove={move} />}
          {...(picking ? { renderPicker: (t) => <input type="checkbox" aria-label={`选中「${t.title}」`} checked={picked.has(t.id)} onChange={() => toggle(t.id)} className="size-3.5 shrink-0" /> } : {})}
        />
      )}
      {orphans.length > 0 && (
        <section aria-label="其他成果" className="mt-3 rounded-2xl border border-border bg-card p-3">
          <p className="px-2 text-sm font-semibold">其他成果<span className="ml-2 rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground">{orphans.length}</span></p>
          <ul className="mt-1">{orphans.map((r) => <ResultLinkItem key={r.id} result={r} mask={mask} size="md" />)}</ul>
        </section>
      )}
      {hasMore && <button className="mt-4 text-sm text-primary" onClick={() => void loadMore()}>加载更多</button>}
      {allNodes.length === 0 && orphans.length === 0 && (
        <div className="mt-10 flex flex-col items-center rounded-3xl border border-dashed border-border px-6 py-14 text-center">
          <span className="flex size-14 items-center justify-center rounded-2xl bg-primary-soft text-primary"><Inbox className="size-6" /></span>
          <p className="mt-4 font-medium">还没有交给 AI 的事</p>
          <Button asChild className="mt-4"><Link to="/">去首页说一件事</Link></Button>
        </div>
      )}
      </Picking.Provider>
      </ScheduleHealthCtx.Provider>
      <TaskCardSheet
        task={activeCardId ? (allById.get(activeCardId) ?? null) : null}
        allNodes={allNodes}
        allById={allById}
        projects={projects}
        today={today}
        locked={locked}
        onClose={() => setActiveCardId(null)}
        onSelectTask={setActiveCardId}
        onMove={move}
        onAddChild={addChildTask}
        onDelete={(ids) => {
          setWithFiles(false);
          setDoomed(ids);
          setActiveCardId(null);
        }}
      />
      {canChat && (
        <ChatSide open={chatOpen} onOpenChange={setChatOpen} title="和 AI 说任务">
          <TaskListChat onClose={() => setChatOpen(false)} onOpen={() => setChatOpen(true)} />
        </ChatSide>
      )}
      {canChat && !chatOpen && (
        <ChatBubbleTrigger testId="tasks-chat-open" label="和线索 AI 说任务" busy={assistant.busy} onClick={() => setChatOpen(true)} />
      )}
    </div>
  );
}

function AutoActivateBadge({ taskId }: { taskId: string }) {
  const { autoActivateByTaskId } = useContext(ScheduleHealthCtx);
  const info = autoActivateByTaskId.get(taskId);
  if (!info) return null;
  return (
    <span
      data-testid="auto-activate-badge"
      title={info.title}
      className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${info.tone}`}
    >
      {info.label}
    </span>
  );
}

function DateBadge({ taskId, startAt, dueDate, stage, workflowStatus, today, nowIso, isSample }: { taskId?: string | undefined; startAt?: string | null | undefined; dueDate?: string | null | undefined; stage: Node["stage"]; workflowStatus?: WorkflowStatus | null | undefined; today: string; nowIso?: string; isSample?: boolean | undefined }) {
  const { parentIds, overlapByTaskId } = useContext(ScheduleHealthCtx);
  const target = dueDate || startAt;
  if (!target) return null;
  const now = nowIso ?? nowHourIso();
  const b = scheduleBucketOf({ startAt: startAt ?? null, dueDate: dueDate ?? null, stage, workflowStatus: workflowStatus ?? null }, today, now);
  const label = formatScheduleLabel(startAt, dueDate, today, now, stage);
  const hasChildren = Boolean(taskId && parentIds.has(taskId));
  const gran = assessTaskScheduleGranularity(
    { startAt: startAt ?? null, dueDate: dueDate ?? null, workflowStatus: workflowStatus ?? null, status: stage === "done" ? "done" : "running", isSample },
    { hasChildren },
  );
  const overlapHint = taskId ? overlapByTaskId.get(taskId) : undefined;
  const warnText = overlapHint
    ? "撞车"
    : !gran.ok
      ? (gran.issue === "too_broad" && gran.durationHours ? `${gran.durationHours}h太泛` : "缺小时")
      : "";
  const cls = b === "overdue"
    ? "bg-destructive/10 text-destructive"
    : warnText
      ? "bg-amber-500/15 text-amber-800 dark:text-amber-200"
      : b === "today"
        ? "bg-attention-soft text-attention-foreground"
        : b === "tomorrow"
          ? "bg-primary-soft text-primary"
          : "bg-muted text-muted-foreground";
  return (
    <span
      title={overlapHint || (!gran.ok ? gran.reasonText : undefined)}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${cls}`}
    >
      <Calendar className="size-3" />
      {label}
      {warnText && <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold">· {warnText}</span>}
    </span>
  );
}

function DatePickerPill({ t, today, nowIso: passedNowIso, locked, onMove }: { t: Node; today: string; nowIso?: string; locked: boolean; onMove: (c: LayoutChange) => void }) {
  const { parentIds, overlapByTaskId } = useContext(ScheduleHealthCtx);
  const [open, setOpen] = useState(false);
  const [sd, setSd] = useState(() => datePartOf(t.startAt));
  const [sh, setSh] = useState(() => hourPartOf(t.startAt) || (t.startAt ? "09" : ""));
  const [dd, setDd] = useState(() => datePartOf(t.dueDate));
  const [dh, setDh] = useState(() => hourPartOf(t.dueDate) || (t.dueDate ? "11" : ""));
  const nowIso = passedNowIso ?? nowHourIso();
  const target = scheduleKeyOf(t);
  const b = scheduleBucketOf(t, today, nowIso);
  const hasChildren = parentIds.has(t.id);
  const gran = assessTaskScheduleGranularity(
    { startAt: t.startAt ?? null, dueDate: t.dueDate ?? null, workflowStatus: t.workflowStatus ?? null, status: t.stage === "done" ? "done" : "running", isSample: t.sample },
    { hasChildren },
  );
  const overlapHint = overlapByTaskId.get(t.id);
  const warnText = overlapHint
    ? "撞车"
    : !gran.ok
      ? (gran.issue === "too_broad" && gran.durationHours ? `${gran.durationHours}h太泛` : "缺小时")
      : "";
  const label = target ? formatScheduleLabel(t.startAt, t.dueDate, today, nowIso, t.stage) : "设时间";
  const cls = !target
    ? "border border-dashed border-border/80 bg-transparent text-muted-foreground hover:border-border hover:bg-muted"
    : b === "overdue"
      ? "bg-destructive/10 text-destructive"
      : warnText
        ? "bg-amber-500/15 font-medium text-amber-800 dark:text-amber-200"
        : b === "today"
          ? "bg-attention-soft font-medium text-attention-foreground"
          : b === "tomorrow"
            ? "bg-primary-soft text-primary"
            : "bg-muted text-muted-foreground";

  const resetDraft = () => {
    const startDate = datePartOf(t.startAt);
    const startHour = hourPartOf(t.startAt) || (t.startAt ? "09" : "");
    setSd(startDate);
    setSh(startHour);
    setDd(datePartOf(t.dueDate));
    setDh(hourPartOf(t.dueDate) || (t.dueDate ? String(Math.min(23, Number(startHour || "09") + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, "0") : ""));
  };
  const applyPreset = (startAt: string | null, dueDate: string | null) => {
    onMove({ id: t.id, startAt, dueDate });
    setOpen(false);
  };
  const applyDuration = (hours: number) => {
    const baseDate = sd || today;
    const baseHour = sh || "09";
    const s = `${baseDate}T${baseHour}:00`;
    const nextDue = addHoursIso(s, hours);
    setSd(baseDate);
    setSh(baseHour);
    setDd(datePartOf(nextDue));
    setDh(hourPartOf(nextDue));
  };
  const saveDraft = () => {
    const startAt = sd ? `${sd}T${sh || "09"}:00` : null;
    const fallbackDueHour = String(Math.min(23, Number(sh || "09") + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, "0");
    let dueDate = dd ? `${dd}T${dh || fallbackDueHour}:00` : null;
    if (startAt && (!dueDate || dueDate <= startAt)) {
      dueDate = addHoursIso(startAt, DEFAULT_ATOMIC_SCHEDULE_HOURS);
    }
    onMove({ id: t.id, startAt, dueDate });
    setOpen(false);
  };
  const onStartChange = (nextDate: string, nextHour: string) => {
    setSd(nextDate);
    setSh(nextHour);
    if (!nextDate) return;
    const s = `${nextDate}T${nextHour || "09"}:00`;
    const curD = dd && dh ? `${dd}T${dh}:00` : "";
    const curDur = curD ? scheduleDurationHours(s, curD) : null;
    if (!curD || curD <= s || (curDur !== null && curDur > MAX_ATOMIC_SCHEDULE_HOURS && !hasChildren)) {
      const bumped = addHoursIso(s, DEFAULT_ATOMIC_SCHEDULE_HOURS);
      setDd(datePartOf(bumped));
      setDh(hourPartOf(bumped));
    }
  };
  const draftStart = sd && sh ? `${sd}T${sh}:00` : null;
  const draftDue = dd && dh ? `${dd}T${dh}:00` : null;
  const draftCheck = assessTaskScheduleGranularity(
    { startAt: draftStart, dueDate: draftDue, workflowStatus: t.workflowStatus ?? null, status: "running", isSample: t.sample },
    { hasChildren },
  );
  const presets = buildHourlyPresets(today);
  return (
    <Popover open={open} onOpenChange={(v) => { if (v) resetDraft(); setOpen(v); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={locked}
          title={overlapHint || (!gran.ok ? gran.reasonText : (target ? `起止时间：${t.startAt || "未设"} → ${t.dueDate || "未设"}，点一下修改` : "设置精确到小时的起止时间（建议 1–2 小时）"))}
          aria-label={`计划时间：${label}`}
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs transition-colors ${cls}`}
        >
          <Calendar className="size-3" />
          {label}
          {warnText && <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold">· {warnText}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(20rem,calc(100vw-1.5rem))] p-3 text-xs">
        <div className="mb-2 flex items-center justify-between gap-2">
          <p className="font-medium text-muted-foreground">小时排期（建议 1–2h，单卡 ≤ {MAX_ATOMIC_SCHEDULE_HOURS}h）</p>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          {presets.map((p) => (
            <button key={p.id} type="button" onClick={() => applyPreset(p.startAt, p.dueDate)} className="rounded-lg border border-border px-2 py-1 text-left hover:bg-muted">
              {p.label}
            </button>
          ))}
        </div>
        <div className="mt-2.5 space-y-2 border-t border-border pt-2.5">
          <div className="flex items-center gap-1.5">
            <span className="w-8 shrink-0 text-muted-foreground">开始</span>
            <input type="date" aria-label="开始日期" value={sd} onChange={(e) => onStartChange(e.target.value, sh || "09")} className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2 text-xs" />
            <select aria-label="开始小时" value={sh} onChange={(e) => onStartChange(sd || today, e.target.value)} className="h-8 w-20 rounded-lg border border-input bg-background px-1.5 text-xs">
              <option value="">小时</option>
              {HOURS.map((h) => <option key={h} value={h}>{h}:00</option>)}
            </select>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="w-8 shrink-0 text-muted-foreground">截止</span>
            <input type="date" aria-label="截止日期" value={dd} onChange={(e) => { setDd(e.target.value); if (e.target.value && !dh) setDh(String(Math.min(23, Number(sh || "09") + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, "0")); }} className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2 text-xs" />
            <select aria-label="截止小时" value={dh} onChange={(e) => { if (!dd) setDd(sd || today); setDh(e.target.value); }} className="h-8 w-20 rounded-lg border border-input bg-background px-1.5 text-xs">
              <option value="">小时</option>
              {HOURS.map((h) => <option key={h} value={h}>{h}:00</option>)}
            </select>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="w-8 shrink-0 text-muted-foreground">时长</span>
            {[1, 2, 3].map((h) => (
              <button key={h} type="button" onClick={() => applyDuration(h)} className="rounded-md border border-border px-2 py-0.5 text-[11px] hover:border-primary hover:bg-muted">
                +{h} 小时
              </button>
            ))}
          </div>
          {!draftCheck.ok && (
            <p className="rounded-lg bg-amber-500/15 px-2 py-1 text-[11px] text-amber-900 dark:text-amber-200">
              ⚠️ {draftCheck.reasonText}
            </p>
          )}
          {hasChildren && (
            <p className="text-[11px] text-muted-foreground">L1 母任务允许跨时段汇总下级子任务。</p>
          )}
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border pt-2">
          {(sd || dd || t.startAt || t.dueDate)
            ? <button type="button" onClick={() => applyPreset(null, null)} className="rounded-lg px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground">清空时间</button>
            : <span />}
          <Button type="button" size="sm" className="h-7 px-3 text-xs" onClick={saveDraft}>确定</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const leafLabel = (path: string[]) => path.join(" · ");

function rollupStatusMeta(rollup: ReturnType<typeof parentRollupOf> | null) {
  const derivedOverride = rollup && (rollup.state === "active" || rollup.state === "ready_to_close") ? rollup.effectiveStatus : undefined;
  const derivedHint = rollup?.state === "active"
    ? `名下 ${rollup.activeCount + rollup.doneCount}/${rollup.childCount} 个子任务推进中，自动联动`
    : rollup?.state === "ready_to_close"
      ? `名下全部 ${rollup.childCount} 个子任务已达终态，等待确认收口`
      : undefined;
  return { derivedOverride, derivedHint };
}

function TaskStatusControl({
  t,
  allNodes,
  today,
  locked,
  hasChildren = true,
  onMove,
}: {
  t: Node;
  allNodes: Node[];
  today: string;
  locked: boolean;
  hasChildren?: boolean;
  onMove: (c: LayoutChange) => Promise<boolean> | void;
}) {
  const rollup = hasChildren ? parentRollupOf(allNodes, t.id, today) : null;
  const { derivedOverride, derivedHint } = rollupStatusMeta(rollup);
  return (
    <WorkflowStatusPicker
      compact
      status={t.workflowStatus}
      stage={t.stage}
      schedule={{ startAt: t.startAt, dueDate: t.dueDate }}
      today={today}
      derivedOverride={derivedOverride}
      derivedHint={derivedHint}
      disabled={locked}
      onChange={(ws) => onMove({ id: t.id, workflowStatus: ws })}
    />
  );
}

function PriorityPill({
  priority,
  locked,
  onChange,
}: {
  priority: Priority;
  locked: boolean;
  onChange: (next: Priority) => void;
}) {
  const nextPriority = PRIORITIES[(PRIORITIES.indexOf(priority) + 1) % PRIORITIES.length] ?? "medium";
  return (
    <button
      type="button"
      disabled={locked}
      title="点一下换优先级"
      aria-label={`优先级 ${PRIORITY_LABEL[priority]}，点一下改成${PRIORITY_LABEL[nextPriority]}`}
      onClick={() => onChange(nextPriority)}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ${PRIORITY_TONE[priority]}`}
    >
      <Flag className="size-3" />
      {PRIORITY_LABEL[priority]}
    </button>
  );
}

function HorizonPill({
  horizon,
  locked,
  onChange,
}: {
  horizon: Horizon;
  locked: boolean;
  onChange: (next: Horizon) => void;
}) {
  const nextHorizon: Horizon = horizon === "short" ? "long" : "short";
  return (
    <button
      type="button"
      disabled={locked}
      title="点一下切换长期 / 短期"
      aria-label={`${HORIZON_LABEL[horizon]}，点一下改成${HORIZON_LABEL[nextHorizon]}`}
      onClick={() => onChange(nextHorizon)}
      className="hidden shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground sm:inline-flex"
    >
      {horizon === "long" ? <CalendarRange className="size-3" /> : <Timer className="size-3" />}
      {HORIZON_LABEL[horizon]}
    </button>
  );
}

function ResultLinkItem({
  result,
  mask,
  size = "sm",
}: {
  result: TasksContextValue["results"][number];
  mask: (text: string) => string;
  size?: "sm" | "md";
}) {
  return (
    <li>
      <Link
        to="/results/$id"
        params={{ id: result.id }}
        className={`flex items-center gap-2 rounded-lg px-2 hover:bg-muted ${size === "md" ? "py-1.5 text-sm" : "py-1 text-xs"}`}
      >
        <FileText className={`${size === "md" ? "size-4" : "size-3.5"} shrink-0 text-primary`} />
        <span className="min-w-0 flex-1 truncate text-foreground">{mask(result.title)}</span>
        <span className={`shrink-0 text-muted-foreground ${size === "md" ? "text-xs" : "text-[11px]"}`}>
          {result.kind}{result.sample ? " · 示例" : ""}
        </span>
      </Link>
    </li>
  );
}

function BranchToggleButtons({
  t,
  hasChildren,
  childrenOpen,
  stepsOpen,
  onToggleChildren,
  onToggleSteps,
}: {
  t: Node;
  hasChildren: boolean;
  childrenOpen: boolean;
  stepsOpen: boolean;
  onToggleChildren: () => void;
  onToggleSteps: () => void;
}) {
  const pick = useContext(Picking);
  return (
    <>
      {pick.on && (
        <input
          type="checkbox"
          aria-label={`选中「${t.title}」`}
          checked={pick.picked.has(t.id)}
          onChange={() => pick.toggle(t.id)}
          className="size-4 shrink-0"
        />
      )}
      {hasChildren ? (
        <button
          type="button"
          data-testid="toggle-children"
          aria-expanded={childrenOpen}
          aria-label={`${childrenOpen ? "收起" : "展开"}「${t.title}」的子任务`}
          onClick={onToggleChildren}
          className="rounded-md p-0.5 text-muted-foreground hover:text-foreground"
        >
          <ChevronRight className={`size-4 transition-transform ${childrenOpen ? "rotate-90" : ""}`} />
        </button>
      ) : (
        <button
          type="button"
          data-testid="toggle-steps"
          aria-expanded={stepsOpen}
          aria-label={`${stepsOpen ? "收起" : "展开"}「${t.title}」的 SOP 步骤与成果`}
          onClick={onToggleSteps}
          className="rounded-md p-0.5 text-muted-foreground hover:text-foreground"
        >
          <ChevronRight className={`size-4 transition-transform ${stepsOpen ? "rotate-90" : ""}`} />
        </button>
      )}
    </>
  );
}

function BranchCountPills({
  t,
  branch,
  resultsCount,
  hasChildren,
  hasOwnSteps,
  childrenOpen,
  stepsOpen,
  onToggleChildren,
  onToggleSteps,
}: {
  t: Node;
  branch: TaskBranch<Node>;
  resultsCount: number;
  hasChildren: boolean;
  hasOwnSteps: boolean;
  childrenOpen: boolean;
  stepsOpen: boolean;
  onToggleChildren: () => void;
  onToggleSteps: () => void;
}) {
  return (
    <>
      {hasChildren && (
        <button
          type="button"
          aria-expanded={childrenOpen}
          onClick={onToggleChildren}
          className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
        >
          子 {branch.stats.done}/{branch.stats.total}
        </button>
      )}
      {hasChildren && hasOwnSteps && (
        <button
          type="button"
          aria-expanded={stepsOpen}
          onClick={onToggleSteps}
          className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary hover:text-primary"
        >
          {t.total > 0 ? `步骤 ${t.done}/${t.total}` : `成果 ${resultsCount}`}
        </button>
      )}
    </>
  );
}

function ParentCloseoutBanner({
  t,
  rollup,
  hasRemainingOwnSteps,
  mask,
  onMove,
  className,
}: {
  t: Node;
  rollup: ReturnType<typeof parentRollupOf>;
  hasRemainingOwnSteps: boolean;
  mask: (text: string) => string;
  onMove: (c: LayoutChange) => Promise<boolean> | void;
  className: string;
}) {
  return (
    <div
      data-testid="parent-closeout-prompt"
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success/40 bg-success-soft/60 px-3 py-1.5 text-xs text-success ${className}`}
    >
      <span>
        名下 {rollup.childCount} 个子任务已全部到达终态（完成 {rollup.doneCount}
        {rollup.canceledCount > 0 ? `，取消 ${rollup.canceledCount}` : ""}）。
      </span>
      <div className="flex items-center gap-1.5">
        {hasRemainingOwnSteps && (
          <Link
            to="/tasks/$id"
            params={{ id: t.id }}
            className="rounded-full border border-success/40 bg-card px-2.5 py-0.5 font-medium text-foreground hover:border-primary hover:text-primary"
          >
            继续母任务步骤
          </Link>
        )}
        <button
          type="button"
          data-testid="parent-confirm-closeout"
          onClick={async () => {
            const ok = await onMove({ id: t.id, workflowStatus: "done" });
            if (ok !== false) toast.success(`已确认收口「${mask(t.title).slice(0, 18)}」`);
          }}
          className="rounded-full bg-success px-2.5 py-0.5 font-medium text-white hover:opacity-95"
        >
          确认收口
        </button>
      </div>
    </div>
  );
}

function InlineAddChildForm({
  depth,
  childTitle,
  submittingChild,
  onChangeTitle,
  onSubmit,
  onCancel,
  className,
}: {
  depth: number;
  childTitle: string;
  submittingChild: boolean;
  onChangeTitle: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  className: string;
}) {
  return (
    <form
      className={`flex items-center gap-2 bg-muted/30 text-xs ${className}`}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <input
        autoFocus
        aria-label="输入子任务名称"
        value={childTitle}
        maxLength={120}
        onChange={(e) => onChangeTitle(e.target.value)}
        placeholder={`新建第 ${depth + 1} 层子任务（回车提交）…`}
        className="h-7 min-w-0 flex-1 rounded-lg border border-input bg-background px-2.5 text-xs"
      />
      <Button type="submit" size="sm" className="h-7 px-2.5 text-xs" disabled={submittingChild || !childTitle.trim()}>
        {submittingChild ? "添加中…" : "添加"}
      </Button>
      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onCancel}>
        取消
      </Button>
    </form>
  );
}

function Gallery({ groups, allById, today, sortKey, sortDesc, locked, onMove, onOpenCard }: { groups: { key: string; path: string[]; tasks: Node[] }[]; allById: ReadonlyMap<string, Node>; today: string; sortKey: SortKey; sortDesc: boolean; locked: boolean; onMove: (c: LayoutChange) => void; onOpenCard: (id: string) => void }) {
  const { mask } = useSessionStore();
  const { results } = useTasksStore();
  const pick = useContext(Picking);
  const allArr = useMemo(() => [...allById.values()], [allById]);
  const childCountByParent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of allArr) {
      if (node.parentId) counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1);
    }
    return counts;
  }, [allArr]);
  return (
    <div className="mt-4 space-y-6" data-testid="task-gallery">
      {groups.map((g) => (
        <section key={g.key} aria-label={leafLabel(g.path)}>
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">{leafLabel(g.path)}<span className="rounded-full bg-muted px-2 text-xs font-normal text-muted-foreground">{g.tasks.length}</span></h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {sortTasksBy(g.tasks, sortKey, sortDesc, today).map((t) => {
              const latest = results.find((r) => r.taskId === t.id);
              const chain = ancestorPath(allById, t.id);
              const childCount = childCountByParent.get(t.id) ?? 0;
              return (
                <li key={t.id} data-testid="task-card" className={`relative flex flex-col rounded-2xl border bg-card transition-colors hover:border-primary ${t.stage === "confirm" || t.stage === "decide" ? "border-attention/50" : "border-border"}`}>
                  {pick.on && <input type="checkbox" aria-label={`选中「${t.title}」`} checked={pick.picked.has(t.id)} onChange={() => pick.toggle(t.id)} className="absolute right-3 top-3 z-10 size-4" />}
                  <div className="flex flex-wrap items-center gap-1.5 px-4 pt-3.5 text-xs text-muted-foreground">
                    <TaskStatusControl t={t} allNodes={allArr} today={today} locked={locked} hasChildren={childCount > 0} onMove={onMove} />
                    {t.priority === "high" && t.stage !== "done" && <span className="inline-flex items-center gap-1 text-attention-foreground"><Flag className="size-3" />高</span>}
                    <DateBadge taskId={t.id} startAt={t.startAt} dueDate={t.dueDate} stage={t.stage} workflowStatus={t.workflowStatus} today={today} isSample={t.sample} />
                    <AutoActivateBadge taskId={t.id} />
                    <Link to="/tasks/$id" params={{ id: t.id }} title="进入执行页" aria-label={`进入「${t.title}」执行页`} className="ml-auto inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] text-primary hover:bg-primary-soft">
                      执行 <ArrowUpRight className="size-3" />
                    </Link>
                  </div>
                  <TaskTitleHover task={t} allById={allById} today={today} onOpenCard={onOpenCard}>
                    <button type="button" data-testid="task-open-card" onClick={() => onOpenCard(t.id)} className="flex min-h-28 flex-1 flex-col px-4 pb-4 pt-2 text-left">
                      {chain.length > 0 && <span className="truncate text-[11px] text-muted-foreground">隶属：{chain.map((x) => mask(x)).join(" / ")}</span>}
                      <span className="mt-1 line-clamp-2 text-sm font-medium leading-snug">{mask(t.title)}{t.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}</span>
                      {t.todo ? <span className="mt-1.5 line-clamp-2 text-xs font-medium text-attention-foreground">{mask(t.todo)}</span>
                        : latest ? <span className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{mask(latest.summary || latest.title)}</span>
                        : t.doing ? <span className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">正在：{t.doing}</span> : null}
                      <span className="mt-auto flex items-center gap-2 pt-3 text-xs text-muted-foreground">{t.total > 0 && <><StepBar done={t.done} total={t.total} /><span className="tabular-nums">{t.done}/{t.total}</span></>}{childCount > 0 && <span>{childCount} 子任务</span>}{t.project && <span className="ml-auto inline-flex min-w-0 items-center gap-1"><Folder className="size-3 shrink-0" /><span className="truncate">{t.project}</span></span>}</span>
                    </button>
                  </TaskTitleHover>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function TaskTable({ groups, allById, today, sort, desc, sortKey, sortDesc, base, locked, onMove, onOpenCard }: { groups: { key: string; path: string[]; tasks: Node[] }[]; allById: ReadonlyMap<string, Node>; today: string; sort: TableCol | undefined; desc: boolean; sortKey: SortKey; sortDesc: boolean; base: { by: string; desc?: string }; locked: boolean; onMove: (c: LayoutChange) => void; onOpenCard: (id: string) => void }) {
  const { mask } = useSessionStore();
  const pick = useContext(Picking);
  const allArr = useMemo(() => [...allById.values()], [allById]);
  const parentsWithChildren = useMemo(() => {
    const s = new Set<string>();
    for (const node of allArr) {
      if (node.parentId) s.add(node.parentId);
    }
    return s;
  }, [allArr]);
  return (
    <div className="mt-4 overflow-x-auto rounded-2xl border border-border bg-card" data-testid="task-table">
      <table className="w-full min-w-[780px] text-left text-sm">
        <thead className="border-b border-border text-xs text-muted-foreground">
          <tr>
            {pick.on && <th className="w-8 px-3 py-2"><span className="sr-only">选择</span></th>}
            {TABLE_COLS.map((c) => { const on = sort === c; return (
              <th key={c} scope="col" aria-sort={on ? (desc ? "descending" : "ascending") : "none"} className="whitespace-nowrap px-3 py-2 font-medium">
                <Link to="/tasks" search={{ ...base, mode: "table", sort: c, ...(on && !desc ? { dir: "desc" as const } : {}) }} className={`inline-flex items-center gap-1 hover:text-foreground ${on ? "text-primary" : ""}`} title={on ? (desc ? "现在倒序，点一下改正序" : "现在正序，点一下改倒序") : "点一下按这一列排"}>{TABLE_COL_LABEL[c]}{on && (desc ? <ArrowDownWideNarrow className="size-3.5" /> : <ArrowUpNarrowWide className="size-3.5" />)}</Link>
              </th>
            ); })}
          </tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.key} className="border-b border-border last:border-0">
            <tr className="bg-muted/50"><th colSpan={TABLE_COLS.length + (pick.on ? 1 : 0)} scope="rowgroup" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">{leafLabel(g.path)}<span className="ml-2 font-normal">{g.tasks.length}</span></th></tr>
            {(sort ? sortRows(g.tasks, sort, desc) : sortTasksBy(g.tasks, sortKey, sortDesc, today)).map((t) => {
              const chain = ancestorPath(allById, t.id);
              return (
                <tr key={t.id} data-testid="task-table-row" className="border-t border-border/60 hover:bg-muted/40">
                  {pick.on && <td className="px-3 py-2"><input type="checkbox" aria-label={`选中「${t.title}」`} checked={pick.picked.has(t.id)} onChange={() => pick.toggle(t.id)} className="size-4" /></td>}
                  <td className="max-w-80 px-3 py-2">
                    {chain.length > 0 && <span className="block truncate text-[11px] text-muted-foreground">{chain.map((x) => mask(x)).join(" / ")}</span>}
                    <div className="flex items-center gap-1.5">
                      <TaskTitleHover task={t} allById={allById} today={today} onOpenCard={onOpenCard}>
                        <button type="button" data-testid="task-open-card" onClick={() => onOpenCard(t.id)} className="min-w-0 flex-1 truncate text-left font-medium hover:text-primary">
                          {mask(t.title)}
                        </button>
                      </TaskTitleHover>
                      <Link to="/tasks/$id" params={{ id: t.id }} title="进入执行页" aria-label={`进入「${t.title}」执行页`} className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-primary">
                        <ArrowUpRight className="size-3.5" />
                      </Link>
                    </div>
                    {t.todo && <span className="block truncate text-xs text-attention-foreground">{mask(t.todo)}</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{t.project || UNGROUPED}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1">
                      {(t.dueDate || t.startAt) ? <DateBadge taskId={t.id} startAt={t.startAt} dueDate={t.dueDate} stage={t.stage} workflowStatus={t.workflowStatus} today={today} isSample={t.sample} /> : <span className="text-xs text-muted-foreground">—</span>}
                      <AutoActivateBadge taskId={t.id} />
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2"><TaskStatusControl t={t} allNodes={allArr} today={today} locked={locked} hasChildren={parentsWithChildren.has(t.id)} onMove={onMove} /></td>
                  <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{PRIORITY_LABEL[t.priority]}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{HORIZON_LABEL[t.horizon]}</td>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted-foreground">{t.updatedAt.slice(0, 10)}</td>
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}

function todoOf(st: ReturnType<typeof stateOf>): string {
  if (st.status === "done") return "";
  if (st.status === "confirming" || st.status === "draft") return "确认 AI 的理解";
  if (st.status === "waiting") return st.decisions.find((d) => !d.resolved)?.title ?? "等你看一眼再继续";
  if (st.error) return "这一步没做成，等你决定要不要重做";
  if (st.paused) return "已暂停，等你点继续";
  return "";
}

// 清单与任务树共用的步骤展开面板：顶部清晰标明 SOP 执行到第几步，每一步下方直接缩进挂载该步正序产出物。
function TaskStepsPanel({ t, results }: { t: Node; results: TasksContextValue["results"] }) {
  const { mask } = useSessionStore();
  const [collapsedSteps, setCollapsedSteps] = useState<Set<string>>(() => new Set());
  const toggleStep = (sid: string) => setCollapsedSteps((prev) => {
    const next = new Set(prev);
    if (next.has(sid)) next.delete(sid);
    else next.add(sid);
    return next;
  });
  const { byStep, unmapped } = groupResultsByStep(t.steps, results, t.stepItemOrder);
  const summary = sopProgressSummary({ sop: t.sop, steps: t.steps, stage: t.stage });
  const stepBadge = (status: string): { label: string; cls: string } => {
    if (status === "done") return { label: "已完成", cls: "bg-success-soft text-success" };
    if (status === "doing") {
      if (t.stage === "decide") return { label: "待确认", cls: "bg-attention-soft text-attention-foreground" };
      if (t.stage === "paused") return { label: "已暂停", cls: "bg-muted text-muted-foreground" };
      return { label: "进行中", cls: "bg-primary-soft text-primary" };
    }
    return { label: "未开始", cls: "bg-muted/70 text-muted-foreground" };
  };
  return (
    <div data-testid="task-steps-panel" className="ml-8 mr-3 mb-2 border-l-2 border-border/80 pl-3.5 pt-1 text-sm">
      <div data-testid="task-sop-progress" className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs">
        <span className="font-medium text-foreground">{summary}</span>
        <Link to="/tasks/$id" params={{ id: t.id }} className="shrink-0 text-primary hover:underline">去执行页 →</Link>
      </div>
      {t.steps.length > 0 ? (
        <ol className="space-y-2">
          {t.steps.map((s, idx) => {
            const stepResults = byStep[s.id] ?? [];
            const folded = collapsedSteps.has(s.id);
            const badge = stepBadge(s.status);
            return (
              <li key={s.id} data-testid={`step-node-${s.id}`} className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`size-2 shrink-0 rounded-full ${s.status === "done" ? "bg-success" : s.status === "doing" ? "bg-primary" : "bg-border"}`} aria-hidden />
                  <span className={`text-sm font-medium ${s.status === "todo" ? "text-muted-foreground font-normal" : "text-foreground"}`}>{idx + 1}. {s.title}</span>
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}>{badge.label}</span>
                  {stepResults.length > 0 && (
                    <button
                      type="button"
                      aria-expanded={!folded}
                      onClick={() => toggleStep(s.id)}
                      className="inline-flex items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      <ChevronRight className={`size-3 transition-transform ${!folded ? "rotate-90" : ""}`} />
                      {stepResults.length} 份产出
                    </button>
                  )}
                </div>
                {stepResults.length > 0 && !folded && (
                  <ul className="ml-4 space-y-0.5 border-l border-border/60 pl-2.5" aria-label={`${s.title}的成果`}>
                    {stepResults.map((r) => <ResultLinkItem key={r.id} result={r} mask={mask} />)}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-xs text-muted-foreground">步骤要等你确认 AI 的理解后才定。</p>
      )}
      {unmapped.length > 0 && (
        <div className="mt-2.5 border-t border-border/60 pt-2">
          <p className="mb-1 text-[11px] font-medium text-muted-foreground">其他成果（{unmapped.length}）</p>
          <ul className="space-y-0.5" aria-label="其他成果">
            {unmapped.map((r) => <ResultLinkItem key={r.id} result={r} mask={mask} />)}
          </ul>
        </div>
      )}
    </div>
  );
}

const TURN_EMPTY: Record<Turn, string> = { mine: "没有等你的事", ai: "现在没有 AI 在做的事", done: "还没有做完的事" };
function TurnList({ nodes, allNodes, allById, today, nowIso, sortKey, sortDesc, locked, onMove, onAddChild, onOpenCard }: {
  nodes: Node[]; allNodes: Node[]; allById: ReadonlyMap<string, Node>; today: string; nowIso: string; sortKey: SortKey; sortDesc: boolean; locked: boolean;
  onMove: (c: LayoutChange) => Promise<boolean> | void; onAddChild: (parent: Node, title: string) => Promise<boolean>; onOpenCard: (id: string) => void;
}) {
  const { results } = useTasksStore();
  const [allDone, setAllDone] = useState(false);
  const g = groupByTurn(nodes, sortKey, sortDesc, today, nowIso);
  return (
    <div className="mt-6 space-y-6" data-testid="turn-list">
      {TURNS.map((turn) => {
        const forest = buildTaskForest(g[turn]);
        const visibleBranches = turn === "done" && !allDone ? forest.slice(0, 5) : forest;
        return (
          <section key={turn} aria-label={TURN_LABEL[turn]} data-testid={`turn-${turn}`}>
            <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <StageIcon stage={turn === "mine" ? "decide" : turn === "ai" ? "running" : "done"} />{TURN_LABEL[turn]}
              <span className={`rounded-full px-2 text-xs font-normal ${turn === "mine" && g[turn].length ? "bg-attention text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{g[turn].length}</span>
            </h2>
            {!g[turn].length && <p className="rounded-2xl border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">{TURN_EMPTY[turn]}</p>}
            {g[turn].length > 0 && (
              <ul className={`divide-y overflow-hidden rounded-2xl border bg-card ${turn === "mine" ? "divide-attention/20 border-attention/40" : "divide-border border-border"}`}>
                {visibleBranches.map((branch) => (
                  <TurnBranchRow key={branch.task.id} branch={branch} turn={turn} resultsOf={(id) => results.filter((r) => r.taskId === id)} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} />
                ))}
              </ul>
            )}
            {turn === "done" && forest.length > 5 && <button type="button" onClick={() => setAllDone(!allDone)} className="mt-2 text-xs text-primary hover:underline">{allDone ? "只看最近 5 组" : `显示全部 ${forest.length} 组`}</button>}
          </section>
        );
      })}
    </div>
  );
}

function TurnBranchRow({ branch, turn, resultsOf, allNodes, allById, today, nowIso, locked, onMove, onAddChild, onOpenCard }: {
  branch: TaskBranch<Node>; turn: Turn; resultsOf: (id: string) => TasksContextValue["results"];
  allNodes: Node[]; allById: ReadonlyMap<string, Node>; today: string; nowIso: string; locked: boolean;
  onMove: (c: LayoutChange) => Promise<boolean> | void; onAddChild: (parent: Node, title: string) => Promise<boolean>; onOpenCard: (id: string) => void;
}) {
  const { mask } = useSessionStore();
  const [childrenOpen, setChildrenOpen] = useState(true);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [addingChild, setAddingChild] = useState(false);
  const [childTitle, setChildTitle] = useState("");
  const [submittingChild, setSubmittingChild] = useState(false);
  const t = branch.task;
  const results = resultsOf(t.id);
  const hasChildren = branch.children.length > 0;
  const hasOwnSteps = t.steps.length > 0 || results.length > 0;
  const rollup = hasChildren ? parentRollupOf(allNodes, t.id, today) : null;
  const hasRemainingOwnSteps = t.steps.some((s) => s.status !== "done");
  const chain = branch.depth === 1 ? ancestorPath(allById, t.id) : [];

  const submitChild = async () => {
    if (!childTitle.trim() || submittingChild) return;
    setSubmittingChild(true);
    const ok = await onAddChild(t, childTitle);
    setSubmittingChild(false);
    if (ok) { setChildTitle(""); setAddingChild(false); setChildrenOpen(true); }
  };

  return (
    <li data-testid="task-row" style={branch.depth > 1 ? { paddingLeft: `${(branch.depth - 1) * 14}px` } : undefined} className={branch.depth > 1 ? "border-t border-border/50 bg-muted/15" : ""}>
      <div className="flex flex-col gap-2 px-3 py-3 transition-colors hover:bg-muted/70 sm:flex-row sm:items-center sm:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <BranchToggleButtons
            t={t}
            hasChildren={hasChildren}
            childrenOpen={childrenOpen}
            stepsOpen={stepsOpen}
            onToggleChildren={() => setChildrenOpen((v) => !v)}
            onToggleSteps={() => setStepsOpen((v) => !v)}
          />
          <TaskTitleHover task={t} allById={allById} today={today} onOpenCard={onOpenCard}>
            <button type="button" data-testid="task-open-card" onClick={() => onOpenCard(t.id)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left sm:gap-3">
              <StageIcon stage={t.stage} />
              <span className="min-w-0 flex-1">
                {chain.length > 0 && <span className="mb-0.5 block truncate text-[11px] text-muted-foreground">母任务：{chain.map((x) => mask(x)).join(" / ")}</span>}
                <span className="block truncate text-sm font-medium hover:text-primary">
                  {branch.depth > 1 && <span className="mr-1.5 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">L{branch.depth}</span>}
                  {mask(t.title)}
                  {t.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}
                </span>
                <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {t.total > 0 && <StepBar done={t.done} total={t.total} />}
                  {turn === "mine" && t.todo && <span className="truncate font-medium text-attention-foreground">{mask(t.todo)}</span>}
                  {turn === "ai" && <span className="truncate">{t.doing || "准备下一步"}</span>}
                  {turn === "done" && <span>{results.length ? `${results.length} 份成果` : "已完成"}</span>}
                  {t.sop && <span className="truncate" title="这件事用的 SOP">SOP：{t.sop}</span>}
                  {t.project && <span className="hidden shrink-0 items-center gap-1 sm:inline-flex"><Folder className="size-3" />{t.project}</span>}
                  {t.priority === "high" && turn !== "done" && <span className="inline-flex shrink-0 items-center gap-1 text-attention-foreground"><Flag className="size-3" />高</span>}
                  <AutoActivateBadge taskId={t.id} />
                </span>
              </span>
            </button>
          </TaskTitleHover>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pl-6 sm:shrink-0 sm:flex-nowrap sm:pl-0">
          <BranchCountPills
            t={t}
            branch={branch}
            resultsCount={results.length}
            hasChildren={hasChildren}
            hasOwnSteps={hasOwnSteps}
            childrenOpen={childrenOpen}
            stepsOpen={stepsOpen}
            onToggleChildren={() => setChildrenOpen((v) => !v)}
            onToggleSteps={() => setStepsOpen((v) => !v)}
          />
          <TaskStatusControl t={t} allNodes={allNodes} today={today} locked={locked} hasChildren={hasChildren} onMove={onMove} />
          <DatePickerPill t={t} today={today} nowIso={nowIso} locked={locked} onMove={onMove} />
          {branch.depth < MAX_TASK_DEPTH && !locked && (
            <button type="button" onClick={() => setAddingChild((v) => !v)} title={`在第 ${branch.depth} 层下挂子任务`} className="hidden rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary hover:text-primary sm:inline-flex">
              + 子任务
            </button>
          )}
          <ParentMovePopover t={t} projects={[]} allNodes={allNodes} locked={locked} onMove={onMove} compactOnlyParent />
          <Link to="/tasks/$id" params={{ id: t.id }} className="ml-auto shrink-0 sm:ml-0">
            {turn === "mine" ? <span className="rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground">去处理</span> : <ChevronRight className="size-4 text-muted-foreground" />}
          </Link>
        </div>
      </div>
      {rollup?.state === "ready_to_close" && !locked && (
        <ParentCloseoutBanner t={t} rollup={rollup} hasRemainingOwnSteps={hasRemainingOwnSteps} mask={mask} onMove={onMove} className="mx-3 mb-2 sm:mx-4" />
      )}
      {addingChild && (
        <InlineAddChildForm
          depth={branch.depth}
          childTitle={childTitle}
          submittingChild={submittingChild}
          onChangeTitle={setChildTitle}
          onSubmit={() => void submitChild()}
          onCancel={() => { setAddingChild(false); setChildTitle(""); }}
          className="border-t border-border/60 px-4 py-2 pl-12"
        />
      )}
      {stepsOpen && <TaskStepsPanel t={t} results={results} />}
      {hasChildren && childrenOpen && (
        <ul>
          {branch.children.map((child) => (
            <TurnBranchRow key={child.task.id} branch={child} turn={turn} resultsOf={resultsOf} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} />
          ))}
        </ul>
      )}
    </li>
  );
}

// 组里再按下一个条件分：最内层组把任务排成最多 6 层母子森林。
function Rows({ tasks, children, view, projects, allNodes, allById, today, nowIso, locked, sortKey, sortDesc, onMove, onAddChild, onOpenCard }: {
  tasks: Node[]; children: NestedGroup<Node>[]; view: View; projects: string[]; allNodes: Node[]; allById: ReadonlyMap<string, Node>;
  today: string; nowIso: string; locked: boolean; sortKey: SortKey; sortDesc: boolean; onMove: (c: LayoutChange) => void; onAddChild: (parent: Node, title: string) => Promise<boolean>; onOpenCard: (id: string) => void;
}) {
  if (!children.length) {
    const forest = buildTaskForest(sortTasksBy(tasks, sortKey, sortDesc, today, nowIso));
    return <>{forest.map((branch) => <TreeBranchRow key={branch.task.id} branch={branch} view={view} projects={projects} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} />)}</>;
  }
  const keep = new Set(tasks.map((t) => t.id));
  return <>{children.map((c) => { const mine = c.tasks.filter((t) => keep.has(t.id)); return mine.length ? (
    <li key={`${c.dim}-${c.key}`} className="mb-1">
      <p className="flex items-center gap-2 px-2 pb-0.5 pt-2 text-xs font-medium text-muted-foreground"><span className="h-px w-3 bg-border" />{c.label}<span className="rounded-full bg-muted px-1.5 font-normal">{mine.length}</span></p>
      <ul className="ml-3 border-l border-border pl-1"><Rows tasks={mine} children={c.children} view={view} projects={projects} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} sortKey={sortKey} sortDesc={sortDesc} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} /></ul>
    </li>
  ) : null; })}</>;
}

function GroupCard({ group, view, projects, allNodes, allById, today, nowIso, locked, sortKey, sortDesc, onMove, onAddChild, onOpenCard, onAskGroup }: {
  group: NestedGroup<Node>; view: View; projects: string[]; allNodes: Node[]; allById: ReadonlyMap<string, Node>;
  today: string; nowIso: string; locked: boolean; sortKey: SortKey; sortDesc: boolean; onMove: (c: LayoutChange) => void; onAddChild: (parent: Node, title: string) => Promise<boolean>; onOpenCard: (id: string) => void; onAskGroup: () => void;
}) {
  const { userId } = useSessionStore();
  const { changeLayout } = useTasksStore();
  const byProject = view === "project";
  const byStatus = view === "status";
  const [open, setOpen] = useState(!(byStatus && (group.key === "done" || group.key === "canceled")));
  const [showDone, setShowDone] = useState(false);
  const [over, setOver] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  // 按整棵母子树划分已完成与进行中，保证进行中母任务名下已完成的子任务始终留在母任务下面不拆散。
  const { active, done } = partitionTreesByDone(group.tasks);
  const allDone = byStatus && (group.key === "done" || group.key === "canceled");
  const canDrop = (byProject || byStatus) && !locked;
  const rename = () => { const name = cleanProject(renaming ?? ""); setRenaming(null); if (name && name !== group.key) void changeLayout(group.tasks.map((t) => ({ id: t.id, project: name }))); };
  return (
    <section aria-label={group.label}
      onDragOver={canDrop ? (e) => { e.preventDefault(); setOver(true); } : undefined} onDragLeave={() => setOver(false)}
      onDrop={canDrop ? (e) => {
        e.preventDefault();
        setOver(false);
        const id = e.dataTransfer.getData("text/task-id");
        if (!id || group.tasks.some((t) => t.id === id)) return;
        if (byProject) onMove({ id, project: group.key });
        else if (byStatus) onMove({ id, workflowStatus: group.key as WorkflowStatus });
      } : undefined}
      className={`rounded-2xl border bg-card transition-colors ${over ? "border-primary bg-primary-soft" : "border-border"}`}>
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-0.5 text-left hover:bg-muted">
          <ChevronRight className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`} />
          {byProject && <Folder className={`size-4 shrink-0 ${group.key ? "text-primary" : "text-muted-foreground"}`} />}
          {renaming === null ? <span className="min-w-0 truncate font-semibold">{group.label}</span> : null}
          {renaming === null && <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground">{group.tasks.length}</span>}
        </button>
        {renaming !== null && (
          <form className="flex min-w-0 flex-1 gap-2" onSubmit={(e) => { e.preventDefault(); rename(); }}>
            <input autoFocus aria-label="项目名称" value={renaming} maxLength={40} onChange={(e) => setRenaming(e.target.value)} className="min-w-0 flex-1 rounded-lg border border-input bg-background px-2 py-1 text-sm" />
            <Button type="submit" size="sm">改名</Button><Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(null)}>取消</Button>
          </form>
        )}
        {byProject && group.key && renaming === null && !locked && <button type="button" aria-label={`给项目「${group.label}」改名`} title="改名" onClick={() => setRenaming(group.key)} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><Pencil className="size-3.5" /></button>}
        {byProject && !group.key && userId && <Button size="sm" variant="outline" disabled={locked} onClick={onAskGroup}><Sparkles className="size-3.5" />让 AI 分一下</Button>}
      </div>
      {open && (
        <ul className="border-t border-border px-2 py-1.5">
          <Rows tasks={allDone ? group.tasks : active} children={group.children} view={view} projects={projects} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} sortKey={sortKey} sortDesc={sortDesc} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} />
          {!allDone && done.length > 0 && (
            <li>
              <button type="button" aria-expanded={showDone} onClick={() => setShowDone(!showDone)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted">
                <ChevronRight className={`size-3.5 transition-transform ${showDone ? "rotate-90" : ""}`} /><StageIcon stage="done" className="size-3.5" />已完成 {done.length} 件
              </button>
              {showDone && <ul><Rows tasks={done} children={group.children} view={view} projects={projects} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} sortKey={sortKey} sortDesc={sortDesc} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} /></ul>}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function ParentMovePopover({ t, projects, allNodes, locked, onMove, compactOnlyParent = false }: {
  t: Node; projects: string[]; allNodes: Node[]; locked: boolean; onMove: (c: LayoutChange) => void; compactOnlyParent?: boolean;
}) {
  const { mask } = useSessionStore();
  const [moving, setMoving] = useState(false);
  const [name, setName] = useState("");
  const to = (project: string) => { setMoving(false); setName(""); if (cleanProject(project) !== t.project) onMove({ id: t.id, project }); };
  const parentCandidates = allNodes.filter((cand) => cand.id === t.parentId || canReparent(allNodes, t.id, cand.id).ok);
  return (
    <Popover open={moving} onOpenChange={setMoving}>
      <PopoverTrigger asChild>
        <button type="button" disabled={locked} title={compactOnlyParent ? "调整所属母任务" : "移到别的项目或母任务"} aria-label={`整理「${t.title}」的归属`} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-card hover:text-foreground">
          <FolderInput className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(16rem,calc(100vw-1.5rem))] p-2.5 text-xs">
        <p className="px-1 pb-1 font-medium text-muted-foreground">所属母任务（最多 {MAX_TASK_DEPTH} 层）</p>
        <select
          aria-label="选择所属母任务"
          value={t.parentId ?? ""}
          onChange={(e) => { onMove({ id: t.id, parentId: e.target.value || null }); setMoving(false); }}
          className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
        >
          <option value="">顶层（无母任务）</option>
          {parentCandidates.map((cand) => <option key={cand.id} value={cand.id}>{mask(cand.title)}</option>)}
        </select>
        {!compactOnlyParent && (
          <>
            <p className="mt-2.5 border-t border-border px-1 pb-1 pt-2 font-medium text-muted-foreground">移到项目</p>
            <div className="max-h-44 overflow-auto">
              {projects.filter((p) => p !== t.project).map((p) => <button key={p} type="button" onClick={() => to(p)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"><Folder className="size-3.5 text-primary" /><span className="truncate">{p}</span></button>)}
              {t.project && <button type="button" onClick={() => to("")} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-muted"><Folder className="size-3.5" />{UNGROUPED}</button>}
            </div>
            <form className="mt-1 flex gap-1.5 border-t border-border pt-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) to(name); }}>
              <input aria-label="新项目名称" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="新项目…" className="min-w-0 flex-1 rounded-lg border border-input bg-background px-2 py-1 text-sm" />
              <Button type="submit" size="sm" disabled={!name.trim()}>移入</Button>
            </form>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function TreeBranchRow({ branch, view, projects, allNodes, allById, today, nowIso, locked, onMove, onAddChild, onOpenCard }: {
  branch: TaskBranch<Node>; view: View; projects: string[]; allNodes: Node[]; allById: ReadonlyMap<string, Node>;
  today: string; nowIso: string; locked: boolean; onMove: (c: LayoutChange) => Promise<boolean> | void; onAddChild: (parent: Node, title: string) => Promise<boolean>; onOpenCard: (id: string) => void;
}) {
  const { mask } = useSessionStore();
  const { results: allResults } = useTasksStore();
  const pick = useContext(Picking);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [childrenOpen, setChildrenOpen] = useState(true);
  const [addingChild, setAddingChild] = useState(false);
  const [childTitle, setChildTitle] = useState("");
  const [submittingChild, setSubmittingChild] = useState(false);
  const t = branch.task;
  const results = allResults.filter((r) => r.taskId === t.id);
  const hasChildren = branch.children.length > 0;
  const hasOwnSteps = t.steps.length > 0 || results.length > 0;
  const rollup = hasChildren ? parentRollupOf(allNodes, t.id, today) : null;
  const hasRemainingOwnSteps = t.steps.some((s) => s.status !== "done");
  const chain = branch.depth === 1 ? ancestorPath(allById, t.id) : [];

  const submitChild = async () => {
    if (!childTitle.trim() || submittingChild) return;
    setSubmittingChild(true);
    const ok = await onAddChild(t, childTitle);
    setSubmittingChild(false);
    if (ok) { setChildTitle(""); setAddingChild(false); setChildrenOpen(true); }
  };

  return (
    <li draggable={(view === "project" || view === "status") && !locked} onDragStart={(e) => { e.dataTransfer.setData("text/task-id", t.id); e.dataTransfer.effectAllowed = "move"; }}
      style={branch.depth > 1 ? { marginLeft: `${(branch.depth - 1) * 14}px` } : undefined}
      className={`rounded-xl ${branch.depth > 1 ? "border-l border-border/70 pl-1.5" : ""} ${t.changed ? "my-1 ring-2 ring-attention/60" : ""}`} data-testid="task-row">
      <div className="flex flex-col gap-2 rounded-xl px-2 py-2.5 hover:bg-muted sm:flex-row sm:items-center sm:py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <BranchToggleButtons
            t={t}
            hasChildren={hasChildren}
            childrenOpen={childrenOpen}
            stepsOpen={stepsOpen}
            onToggleChildren={() => setChildrenOpen((v) => !v)}
            onToggleSteps={() => setStepsOpen((v) => !v)}
          />
          <StageIcon stage={t.stage} />
          <TaskTitleHover task={t} allById={allById} today={today} onOpenCard={onOpenCard}>
            <button type="button" data-testid="task-open-card" onClick={() => onOpenCard(t.id)} className="min-w-0 flex-1 text-left">
              {chain.length > 0 && <span className="block truncate text-[11px] text-muted-foreground">母任务：{chain.map((x) => mask(x)).join(" / ")}</span>}
              <span className="block truncate text-sm font-medium hover:text-primary">
                {branch.depth > 1 && <span className="mr-1.5 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">L{branch.depth}</span>}
                {mask(t.title)}
                {t.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}
              </span>
              <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <StepBar done={t.done} total={t.total} />
                {t.doing ? <span className="truncate">{t.doing}</span> : null}
                {t.sop && <span className="truncate" title="这件事用的 SOP">SOP：{t.sop}</span>}
                {view !== "project" && <span className="truncate">{t.project || UNGROUPED}</span>}
                {t.changed && t.was.project !== t.project && <span className="truncate text-attention-foreground">原：{t.was.project || UNGROUPED}</span>}
                <AutoActivateBadge taskId={t.id} />
              </span>
            </button>
          </TaskTitleHover>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pl-6 sm:shrink-0 sm:flex-nowrap sm:pl-0">
          <BranchCountPills
            t={t}
            branch={branch}
            resultsCount={results.length}
            hasChildren={hasChildren}
            hasOwnSteps={hasOwnSteps}
            childrenOpen={childrenOpen}
            stepsOpen={stepsOpen}
            onToggleChildren={() => setChildrenOpen((v) => !v)}
            onToggleSteps={() => setStepsOpen((v) => !v)}
          />
          <DatePickerPill t={t} today={today} nowIso={nowIso} locked={locked} onMove={onMove} />
          <TaskStatusControl t={t} allNodes={allNodes} today={today} locked={locked} hasChildren={hasChildren} onMove={onMove} />
          <PriorityPill priority={t.priority} locked={locked} onChange={(priority) => onMove({ id: t.id, priority })} />
          <HorizonPill horizon={t.horizon} locked={locked} onChange={(horizon) => onMove({ id: t.id, horizon })} />
          {branch.depth < MAX_TASK_DEPTH && !locked && (
            <button type="button" title={`在第 ${branch.depth} 层下新增子任务`} onClick={() => setAddingChild((v) => !v)} className="hidden shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-card hover:text-primary sm:inline-flex">
              + 子任务
            </button>
          )}
          <ParentMovePopover t={t} projects={projects} allNodes={allNodes} locked={locked} onMove={onMove} />
          <Link to="/tasks/$id" params={{ id: t.id }} title="进入执行页" aria-label={`进入「${t.title}」执行页`} className="ml-auto shrink-0 rounded-md p-1 text-muted-foreground hover:bg-card hover:text-primary sm:ml-0"><ArrowUpRight className="size-4" /></Link>
          {!pick.on && <button type="button" disabled={locked} title="删除这件任务" aria-label={`删除「${t.title}」`} onClick={() => pick.ask([t.id])} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-card hover:text-destructive disabled:opacity-50"><Trash2 className="size-4" /></button>}
        </div>
      </div>
      {rollup?.state === "ready_to_close" && !locked && (
        <ParentCloseoutBanner t={t} rollup={rollup} hasRemainingOwnSteps={hasRemainingOwnSteps} mask={mask} onMove={onMove} className="ml-8 mr-2 mb-1.5" />
      )}
      {addingChild && (
        <InlineAddChildForm
          depth={branch.depth}
          childTitle={childTitle}
          submittingChild={submittingChild}
          onChangeTitle={setChildTitle}
          onSubmit={() => void submitChild()}
          onCancel={() => { setAddingChild(false); setChildTitle(""); }}
          className="ml-8 mt-1 rounded-lg border border-border/70 px-2.5 py-1.5"
        />
      )}
      {stepsOpen && <TaskStepsPanel t={t} results={results} />}
      {hasChildren && childrenOpen && (
        <ul className="mt-0.5 space-y-0.5">
          {branch.children.map((child) => (
            <TreeBranchRow key={child.task.id} branch={child} view={view} projects={projects} allNodes={allNodes} allById={allById} today={today} nowIso={nowIso} locked={locked} onMove={onMove} onAddChild={onAddChild} onOpenCard={onOpenCard} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Backups({ disabled, onRestored }: { disabled: boolean; onRestored: () => Promise<void> }) {
  const list = useServerFn(listLayoutBackups); const restore = useServerFn(restoreLayout);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Awaited<ReturnType<typeof listLayoutBackups>> | null>(null);
  const [busy, setBusy] = useState("");
  const load = async (next: boolean) => { setOpen(next); if (!next) return; setItems(null); try { setItems(await list()); } catch (e) { toast.error(e instanceof Error ? e.message : "读取备份失败"); setOpen(false); } };
  const back = async (id: string) => {
    setBusy(id);
    try { const r = await restore({ data: { id } }); await onRestored(); setOpen(false); toast.success(r.changed ? `已还原，${r.changed} 件任务回到当时的位置` : "现在的结构和那一份一样，不需要还原"); }
    catch (e) { toast.error(e instanceof Error ? e.message : "没有还原成功"); }
    finally { setBusy(""); }
  };
  return (
    <Dialog open={open} onOpenChange={(v) => void load(v)}>
      <DialogTrigger asChild><Button variant="outline" size="sm" disabled={disabled}><History className="size-4" />还原</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>还原任务结构</DialogTitle><DialogDescription>每次整理之前都会自动存一份。还原只改任务归在哪里，不会动任务和成果的内容。</DialogDescription></DialogHeader>
        {items === null && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取…</p>}
        {items?.length === 0 && <p className="text-sm text-muted-foreground">还没有备份。第一次调整结构时会自动存一份。</p>}
        <ul className="max-h-80 space-y-2 overflow-auto">
          {items?.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-3 rounded-xl border border-border p-3 text-sm">
              <span className="min-w-0"><span className="block font-medium">{new Date(b.created_at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span><span className="block truncate text-xs text-muted-foreground">{b.reason} · 当时 {b.count} 件任务</span></span>
              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void back(b.id)}>{busy === b.id ? "正在还原…" : "还原到这一份"}</Button>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
