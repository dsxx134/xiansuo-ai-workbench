import { TuningCard } from "@/components/workbench/TuningCard";
import { WorkbenchAuditBanner } from "@/components/workbench/WorkbenchAuditCard";
import { SopChat } from "@/components/workbench/SopChat";
import { ChatBubbleTrigger, ChatSide, useChatOpen } from "@/components/workbench/ChatPanel";
import { CascadeGroupBar, FilterSelect, GroupSectionHeader, SaveViewButton, SortControl } from "@/components/workbench/BoardToolbar";
import { createFileRoute, Link } from "@tanstack/react-router";
import { BookOpen, ChevronDown, ChevronRight, History, LayoutGrid, ListChecks, Lock, PenLine, Play, Plus, RotateCcw, Search, SlidersHorizontal, Sparkles, Table2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "@/components/workbench/bits";
import { useServerFn } from "@tanstack/react-start";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { aiStream } from "@/lib/ai-stream";
import {
  BOARD_MODE_LABEL, NO_SKILL_FILTER, SOP_GROUP_DIMS, SOP_GROUP_LABEL, SOP_SORT_KEYS, SOP_SORT_LABEL,
  filterSops, flattenBoardGroups, groupSopsNested, sopBoardViewPref, sortSops,
  type SopRowMeta, type SopUsageFilter,
} from "@/lib/board-filters";
import { useBoardView } from "@/hooks/use-board-view";
import { BUILTIN_PLAYBOOKS, type BuiltinPlaybook } from "@/lib/builtin-playbooks";
import { skillRefKey, skillRefSchema } from "@/lib/skills";
import { changePlaybook, restoreSystemDefaultSopFn } from "@/lib/workbench.functions";
import { SYSTEM_SOP_DEFS, systemSopDefByKey, systemSopKeyForPlaybook, type SystemSopKey } from "@/lib/system-default-sops";
import { SopEditor } from "@/components/workbench/SopEditor";
import { ReferenceDraftGrid, SopGalleryGrid, SopTableView } from "@/components/workbench/SopGallery";
import { cleanRuns, normalizeSteps, stepSchema, type WorkflowStep } from "@/lib/workbench-engine";
import { REPLAY_READONLY_TOAST, useIsReplayReadOnly } from "@/components/workbench/ReplayWorkbenchProvider";
import {
  stateOf,
  useMethodologyStore,
  useSessionStore,
  useTasksStore,
  useTuningStore,
  useUiPanelStore,
} from "@/lib/workbench-store";

export const Route = createFileRoute("/playbooks")({
  validateSearch: (search: Record<string, unknown>): { open?: string } => {
    const out: { open?: string } = {};
    if (typeof search["open"] === "string" && search["open"]) out.open = search["open"];
    return out;
  },
  head: () => ({
    meta: [
      { title: "业务 SOP · 线索 AI" },
      { name: "description", content: "把一类事的标准流程审定、试跑、固化下来，以后同类的事都照它做。" },
      { property: "og:title", content: "业务 SOP · 线索 AI" },
      { property: "og:description", content: "把一类事的标准流程审定、试跑、固化下来，以后同类的事都照它做。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: PlaybooksPage,
});

const STAGES = [
  ["起草", "把你现在怎么做的贴进来让 AI 拆步骤，或从一件做完的事、一份参考草稿开始。", PenLine],
  ["逐步审定", "一步一步看：做什么、用什么资料、开始前要你补充什么、做完要不要你确认。你说了算。", ListChecks],
  ["试跑", "用真实的事跑一遍。哪一步总要重做，就回来改那一步，存成新的一版再跑。", Play],
  ["固化", "同一版完整跑顺过，再由你点“固化”。之后同类的事都照这一版做。", Lock],
] as const;
const newStep = (): WorkflowStep => ({ id: crypto.randomUUID(), title: "新的一步", detail: "", kind: "work", requiresConfirmation: true, pauseOnQuestion: false, needs: [], output: "文档", ask: "", outputName: "", outputPath: "" });
const copySteps = (steps: WorkflowStep[]) => steps.map((s) => ({ ...s, id: crypto.randomUUID() }));

function PlaybooksPage() {
  const search = Route.useSearch();
  return <PlaybooksPageContent searchOverride={search} />;
}

export function PlaybooksPageContent({ searchOverride }: { searchOverride?: ReturnType<typeof Route.useSearch> } = {}) {
  const isReplayReadOnly = useIsReplayReadOnly();
  const { userId, askLogin, refresh } = useSessionStore();
  const { tasks } = useTasksStore();
  const { playbooks, versions, systemDefaultSops: sysMap, removePlaybook } = useMethodologyStore();
  const { memories } = useTuningStore();
  const { assistant, sopDraft, setSopDraft, viewPrefs, saveViewPref } = useUiPanelStore();
  const routeSearch = searchOverride ?? {};
  const fn = useServerFn(changePlaybook);
  const restoreDefaultFn = useServerFn(restoreSystemDefaultSopFn);
  const mut = useMutation({ mutationFn: fn });
  const [restoringKey, setRestoringKey] = useState<SystemSopKey | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [purpose, setPurpose] = useState("");
  const [steps, setSteps] = useState<WorkflowStep[]>([]);
  const [note, setNote] = useState("");
  const [flow, setFlow] = useState("");
  const [drafting, setDrafting] = useState("");
  const bv = useBoardView(sopBoardViewPref, {
    savedPref: viewPrefs?.playbooks,
    onSavePref: (nextPref) => saveViewPref("playbooks", nextPref),
    onSaved: (mode) => toast.success(`已保存业务 SOP「${BOARD_MODE_LABEL[mode]}」规则（不影响其他视图）`),
    onReset: (mode) => toast.success(`已清除业务 SOP「${BOARD_MODE_LABEL[mode]}」的保存规则`),
  });
  const {
    mode: view,
    switchMode: switchView,
    groupDims,
    setGroupDims,
    groupDesc,
    setGroupDesc,
    sortKey,
    setSortKey,
    sortDesc,
    setSortDesc,
    filter,
    setFilter,
    resetFilter,
    showFilters,
    setShowFilters,
    filterCount,
    normalizedSaved,
    prefDirty,
    savingPref,
    saveView,
    resetView,
  } = bv;
  const [showCreateBox, setShowCreateBox] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState<boolean | null>(null);
  const [chatOpen, setChatOpen] = useChatOpen(true);
  const states = useMemo(() => tasks.map(stateOf), [tasks]);

  const openNew = (t: string, s: WorkflowStep[], n: string, why = "") => { setShowCreateBox(false); setEditing("new"); setTitle(t); setPurpose(why); setSteps(s); setNote(n); window.scrollTo({ top: 0 }); };
  const stepsOf = (id: string, version: number) => {
    const parsed = stepSchema.array().safeParse(versions.find((x) => x.playbook_id === id && x.version === version)?.steps);
    return parsed.success ? parsed.data : [];
  };
  useEffect(() => {
    if (!sopDraft) return;
    openNew(sopDraft.title, sopDraft.steps, sopDraft.note, sopDraft.purpose);
    setSopDraft(null);
  }, [sopDraft, setSopDraft]);

  const openExisting = (id: string) => {
    const p = playbooks.find((x) => x.id === id); const list = p ? stepsOf(id, p.current_version) : [];
    if (!p || !list.length) { toast.error("这套 SOP 读取失败"); return; }
    setShowCreateBox(false); setEditing(id); setTitle(p.title); setPurpose(p.purpose); setSteps(list); setNote(""); window.scrollTo({ top: 0 });
  };
  useEffect(() => {
    if (!routeSearch.open) return;
    const target = playbooks.find((x) => x.id === routeSearch.open);
    if (target && editing !== target.id) openExisting(target.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeSearch.open, playbooks.length]);
  const handleRestoreDefault = async (key: SystemSopKey) => {
    if (isReplayReadOnly) { toast.info(REPLAY_READONLY_TOAST); return; }
    setRestoringKey(key);
    try {
      const res = await restoreDefaultFn({ data: { key } });
      await refresh();
      toast.success(`已将「${res.title}」恢复为默认步骤并存为第 ${res.version} 版（历史版本已保留）`);
      if (editing === res.id) setEditing(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "恢复默认步骤失败");
    } finally {
      setRestoringKey(null);
    }
  };
  const patch = (id: string, change: Partial<WorkflowStep>) => setSteps((a) => a.map((x) => (x.id === id ? { ...x, ...change } : x)));
  const move = (i: number, by: number) => setSteps((a) => { const b = [...a]; const x = b[i]; const y = b[i + by]; if (!x || !y) return a; b[i] = y; b[i + by] = x; return b; });
  const save = async () => {
    if (isReplayReadOnly) { toast.info(REPLAY_READONLY_TOAST); return false; }
    try {
      const p = playbooks.find((x) => x.id === editing);
      await mut.mutateAsync({ data: { ...(p ? { id: p.id, revision: p.revision } : {}), title: title.trim(), purpose: purpose.trim(), steps: normalizeSteps(steps), note: note.trim() || (p ? "调整了步骤" : "新建，待试跑") } });
      await refresh(); setEditing(null);
      toast.success(p ? "已存为新的一版，状态回到“试跑中”；只用于以后的新任务" : "已保存为“试跑中”，用一件真实的事跑一遍吧");
      return true;
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有保存成功，修改仍保留"); return false; }
  };
  const fix = async (id: string) => {
    if (isReplayReadOnly) { toast.info(REPLAY_READONLY_TOAST); return; }
    const p = playbooks.find((x) => x.id === id); const list = p ? stepsOf(id, p.current_version) : [];
    if (!p || !list.length) return;
    try { await mut.mutateAsync({ data: { id: p.id, revision: p.revision, title: p.title, steps: list, note: "", fix: true } }); await refresh(); toast.success("已固化。以后同类的事都照这一版做"); }
    catch (e) { toast.error(e instanceof Error ? e.message : "没有固化成功"); }
  };
  const draftFromFlow = async () => {
    if (isReplayReadOnly) { toast.info(REPLAY_READONLY_TOAST); return; }
    if (drafting) return;
    setDrafting("AI 正在准备…");
    try {
      const data = (await aiStream("/api/draft-playbook", { text: flow.trim() }, { status: setDrafting })) as { title: string; steps: unknown };
      openNew(data.title, stepSchema.array().parse(data.steps), "从我粘贴的流程整理而来");
      toast.success("已拆成步骤。这只是草稿，请逐步审定后再保存");
    } catch (e) { toast.error(e instanceof Error ? e.message : "AI 这次没有拆成功"); }
    finally { setDrafting(""); }
  };
  const copyDraft = (p: BuiltinPlaybook) => (userId ? openNew(p.title, copySteps(p.steps), `从参考草稿「${p.title}」复制`, p.when) : askLogin("登录后才能保存自己的 SOP"));
  const removeSop = async (id: string) => {
    const ok = await removePlaybook(id);
    if (ok) { if (editing === id) setEditing(null); toast.success("已删除这套 SOP"); }
    return ok;
  };
  const activePlaybook = editing && editing !== "new" ? (playbooks.find((x) => x.id === editing) ?? null) : null;
  const activeRuns = activePlaybook ? cleanRuns(states, activePlaybook.id, activePlaybook.current_version) : 0;
  const activeVersions = activePlaybook ? versions.filter((v) => v.playbook_id === activePlaybook.id) : [];
  const pbById = new Map(playbooks.map((p) => [p.id, p]));
  const systemSopIds = new Set(Object.values(sysMap ?? {}).filter((id): id is string => !!id));
  const ownPlaybooks = playbooks.filter((p) => !systemSopIds.has(p.id));
  const sopMetaList: SopRowMeta[] = useMemo(() => ownPlaybooks.map((p) => {
    const list = stepsOf(p.id, p.current_version);
    const verUpdated = versions.find((v) => v.playbook_id === p.id && v.version === p.current_version)?.created_at;
    const relatedTasks = states.filter((s) => s.playbookId === p.id);
    const runs = cleanRuns(states, p.id, p.current_version);
    const activeTasks = relatedTasks.filter((s) => s.status !== "done").length;
    const pendingTuning = memories.filter((m) => m.status === "pending" && m.target === "sop" && (m.playbook_id === p.id || m.target_ref === p.id || m.playbook_title === p.title)).length;
    const skillKeys: string[] = [];
    const skillNames: string[] = [];
    for (const st of list) {
      const rawRefs = [...(st.skills ?? []), ...(st.skill ? [st.skill] : [])];
      for (const raw of rawRefs) {
        const ref = skillRefSchema.safeParse(raw);
        if (!ref.success) continue;
        skillKeys.push(skillRefKey(ref.data));
        if (ref.data.name) skillNames.push(ref.data.name);
      }
    }
    return {
      id: p.id,
      title: p.title,
      purpose: p.purpose,
      status: p.status === "fixed" ? "fixed" : "trial",
      currentVersion: p.current_version,
      updatedAt: verUpdated || p.created_at,
      stepCount: list.length,
      runs,
      activeTasks,
      totalTasks: relatedTasks.length,
      pendingTuning,
      skillKeys: [...new Set(skillKeys)],
      skillNames: [...new Set(skillNames)],
    };
  }), [playbooks, versions, memories, states, sysMap]);
  const allSkillNames = useMemo(
    () => [...new Set(sopMetaList.flatMap((x) => x.skillNames))].sort((a, b) => a.localeCompare(b, "zh")),
    [sopMetaList],
  );
  const filteredMeta = sortSops(filterSops(sopMetaList, filter), sortKey, sortDesc);
  const visiblePlaybooks = filteredMeta.map((m) => pbById.get(m.id)).filter((p): p is NonNullable<typeof p> => !!p);
  const groupedSections = groupDims.length > 0
    ? flattenBoardGroups(groupSopsNested(filteredMeta, groupDims, groupDesc)).map((g) => ({
        key: g.key,
        path: g.path,
        playbooks: g.items.map((m) => pbById.get(m.id)).filter((p): p is NonNullable<typeof p> => !!p),
      }))
    : null;
  const showDrafts = draftsOpen ?? ownPlaybooks.length === 0;

  const rollbackVersion = async (version: number, oldSteps: WorkflowStep[]) => {
    if (isReplayReadOnly) { toast.info(REPLAY_READONLY_TOAST); return; }
    if (!activePlaybook) return;
    try {
      await mut.mutateAsync({ data: { id: activePlaybook.id, revision: activePlaybook.revision, title: activePlaybook.title, steps: oldSteps, note: "退回旧版本", rollback: version } });
      await refresh(); setEditing(null);
      toast.success("已退回这一版，状态回到“试跑中”");
    } catch (e) { toast.error(e instanceof Error ? e.message : "退回失败"); }
  };

  if (editing) {
    return (
      <div className="flex min-h-[calc(100dvh-3.5rem)] w-full flex-col">
        <SopEditor
          key={`${editing}-${activePlaybook?.current_version ?? 0}`}
          isNew={editing === "new"}
          activePlaybook={activePlaybook}
          activeRuns={activeRuns}
          versions={activeVersions}
          title={title}
          purpose={purpose}
          steps={steps}
          note={note}
          saving={mut.isPending}
          onTitle={setTitle}
          onPurpose={setPurpose}
          onNote={setNote}
          onPatch={patch}
          onMove={move}
          onRemove={(id) => setSteps((a) => a.filter((x) => x.id !== id))}
          onAdd={() => setSteps((a) => [...a, newStep()])}
          onSave={save}
          onFix={(id) => void fix(id)}
          onRollback={rollbackVersion}
          onClose={() => setEditing(null)}
          systemInfo={activePlaybook ? (() => {
            const key = systemSopKeyForPlaybook(activePlaybook.id, sysMap);
            if (!key) return undefined;
            const def = systemSopDefByKey(key);
            return {
              boardLabel: def.boardLabel,
              restoring: restoringKey === key,
              onRestore: () => handleRestoreDefault(key),
            };
          })() : undefined}
        />
        {userId && (
          <ChatSide open={chatOpen} onOpenChange={setChatOpen} title="和 AI 商量 SOP">
            <SopChat onClose={() => setChatOpen(false)} onOpen={() => setChatOpen(true)} initialPlaybookId={activePlaybook?.id ?? null} />
          </ChatSide>
        )}
        {userId && !chatOpen && (
          <ChatBubbleTrigger testId="sop-chat-open" label="和线索 AI 商量 SOP" busy={assistant.busy} onClick={() => setChatOpen(true)} />
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl px-3.5 pb-24 pt-4 sm:px-5 sm:pt-5 md:px-8">
      <PageHeader icon={BookOpen} title="业务 SOP" hint="一册一套标准做法：点开画册卡片逐步审定、试跑顺了再固化。">
        {userId && !isReplayReadOnly && (
          <Button asChild variant="outline" size="sm" data-testid="playbooks-replay-link">
            <Link to="/replay" search={{ board: "playbooks" }}>
              <History className="size-4" />
              历史快照
            </Link>
          </Button>
        )}
      </PageHeader>
      <ol className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" aria-label="一套 SOP 是怎么定下来的">
        {STAGES.map(([name, text, Icon], i) => (
          <li key={name} title={text} className="inline-flex cursor-help items-center gap-1">
            {i > 0 && <ChevronRight className="size-3 text-border" aria-hidden />}
            <Icon className="size-3.5 text-primary" aria-hidden />
            <span className="font-medium text-foreground/85">{i + 1}. {name}</span>
          </li>
        ))}
      </ol>
      {userId && !isReplayReadOnly && <WorkbenchAuditBanner board="sop" />}
      {userId && <TuningCard target="sop" />}
      {!userId && <p className="mt-4 text-sm"><button type="button" onClick={() => askLogin("登录后可以保存自己的 SOP 和版本")} className="text-primary hover:underline">登录</button>后可以保存自己的 SOP 和版本。</p>}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="inline-flex rounded-xl border border-border bg-card p-0.5 text-sm" role="tablist" aria-label="视图切换" data-testid="sop-view-switch">
          <button type="button" role="tab" aria-selected={view === "gallery"} onClick={() => switchView("gallery")} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition-colors ${view === "gallery" ? "bg-primary-soft text-primary" : "text-muted-foreground hover:text-foreground"}`}><LayoutGrid className="size-3.5" />画册</button>
          <button type="button" role="tab" aria-selected={view === "table"} onClick={() => switchView("table")} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition-colors ${view === "table" ? "bg-primary-soft text-primary" : "text-muted-foreground hover:text-foreground"}`}><Table2 className="size-3.5" />表格</button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {ownPlaybooks.length > 0 && (
            <>
              <SortControl
                value={sortKey}
                options={SOP_SORT_KEYS}
                labels={SOP_SORT_LABEL}
                desc={sortDesc}
                onChangeKey={setSortKey}
                onToggleDesc={() => setSortDesc((v) => !v)}
              />
              <button
                type="button"
                aria-pressed={filter.status === "fixed"}
                onClick={() => setFilter((f) => ({ ...f, status: f.status === "fixed" ? "all" : "fixed" }))}
                className={`h-8 rounded-xl border px-2.5 transition-colors ${filter.status === "fixed" ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}
              >
                仅已固化
              </button>
              <button
                type="button"
                aria-expanded={showFilters}
                data-testid="sop-filter-toggle"
                onClick={() => setShowFilters((v) => !v)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-xl border px-2.5 transition-colors ${showFilters || filterCount > 0 ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}
              >
                <SlidersHorizontal className="size-3.5" />
                <span>筛选{filterCount > 0 ? ` · ${filterCount}` : ""}</span>
              </button>
              <SaveViewButton
                hasSaved={!!normalizedSaved}
                dirty={prefDirty}
                saving={savingPref}
                viewLabel={BOARD_MODE_LABEL[view]}
                testId="playbooks-save-view"
                onSave={() => void saveView()}
                onReset={() => void resetView()}
              />
            </>
          )}
          {userId && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" className="h-8 rounded-xl"><Plus className="size-4" />新建 SOP<ChevronDown className="size-3.5 opacity-75" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setShowCreateBox(true)}><Sparkles className="size-4 text-primary" />粘贴做法，AI 拆步骤</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openNew("", [newStep()], "")}><PenLine className="size-4" />自己从头写</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {ownPlaybooks.length > 0 && showFilters && (
        <section aria-label="业务 SOP 筛选条件" data-testid="sop-filter-panel" className="mt-3 space-y-2.5 rounded-2xl border border-border bg-card/80 p-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative w-full min-w-0 sm:min-w-48 sm:flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
              <input
                aria-label="搜索 SOP"
                value={filter.q ?? ""}
                onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))}
                placeholder="搜 SOP 名称、适用情况或所引 Skill…"
                className="h-8 w-full rounded-xl border border-input bg-background pl-8 pr-2.5 text-xs outline-none focus:border-primary"
              />
            </label>
            <button
              type="button"
              aria-pressed={!!filter.onlyTunable}
              onClick={() => setFilter((f) => ({ ...f, onlyTunable: !f.onlyTunable }))}
              className={`h-8 rounded-xl border px-2.5 transition-colors ${filter.onlyTunable ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}
            >
              仅看有待调优
            </button>
            <button
              type="button"
              aria-pressed={!!filter.onlyFixable}
              onClick={() => setFilter((f) => ({ ...f, onlyFixable: !f.onlyFixable }))}
              className={`h-8 rounded-xl border px-2.5 transition-colors ${filter.onlyFixable ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}
            >
              仅看可固化
            </button>
            {filterCount > 0 && (
              <button type="button" onClick={resetFilter} className="inline-flex h-8 items-center gap-1 rounded-xl px-2 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-3.5" />清空筛选</button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1" role="group" aria-label="按 SOP 状态筛选">
              <span className="mr-0.5 text-muted-foreground">状态：</span>
              {([["all", "全部"], ["fixed", "已固化"], ["trial", "试跑中"]] as const).map(([k, label]) => {
                const on = (filter.status ?? "all") === k;
                return (
                  <button key={k} type="button" aria-pressed={on} onClick={() => setFilter((f) => ({ ...f, status: k }))} className={`rounded-full border px-2.5 py-1 transition-colors ${on ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}>
                    {label}
                  </button>
                );
              })}
            </div>
            <FilterSelect
              ariaLabel="按使用情况筛选"
              value={filter.usage ?? "all"}
              onValueChange={(v) => setFilter((f) => ({ ...f, usage: v as SopUsageFilter }))}
              options={[
                { value: "all", label: "使用情况：全部" },
                { value: "active", label: "有任务正在用" },
                { value: "ran", label: "完整跑完过" },
                { value: "unused", label: "暂未使用" },
              ]}
            />
            <FilterSelect
              ariaLabel="按关联 Skill 筛选"
              value={filter.skill ?? ""}
              onValueChange={(v) => setFilter((f) => ({ ...f, skill: v }))}
              className="max-w-56"
              options={[
                { value: "", label: "关联 Skill：全部" },
                ...allSkillNames.map((n) => ({ value: n, label: n })),
                { value: NO_SKILL_FILTER, label: "未引用 Skill" },
              ]}
            />
          </div>
        </section>
      )}

      {ownPlaybooks.length > 0 && (
        <div className="mt-3">
          <CascadeGroupBar
            dims={groupDims}
            allDims={SOP_GROUP_DIMS}
            desc={groupDesc}
            labels={SOP_GROUP_LABEL}
            onChangeDims={setGroupDims}
            onChangeDesc={setGroupDesc}
            right={<span className="text-xs text-muted-foreground">已固化 {ownPlaybooks.filter((p) => p.status === "fixed").length} · 试跑中 {ownPlaybooks.filter((p) => p.status !== "fixed").length}</span>}
          />
        </div>
      )}

      {userId && showCreateBox && (
        <section className="mt-3 rounded-2xl border border-primary/40 bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">粘贴做法，让 AI 拆成步骤草稿</h2>
            <span className="text-xs text-muted-foreground">也可以直接在右侧的 AI 对话栏让 AI 起草</span>
          </div>
          <Textarea aria-label="粘贴流程" className="mt-2.5 min-h-20" value={flow} maxLength={20000} disabled={!!drafting} onChange={(e) => setFlow(e.target.value)} placeholder="例如：1. 先找 3 个对标账号，看他们最近的爆款 2. 挑出和我产品相关的选题……" />
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button size="sm" disabled={!!drafting || flow.trim().length < 10} onClick={() => void draftFromFlow()}><Sparkles className="size-4" />{drafting ? "正在拆步骤…" : "让 AI 拆成步骤草稿"}</Button>
            <Button size="sm" variant="outline" disabled={!!drafting} onClick={() => openNew("", [newStep()], "")}>自己从头写</Button>
            <Button size="sm" variant="ghost" disabled={!!drafting} onClick={() => setShowCreateBox(false)}>收起</Button>
            <span className="text-xs text-muted-foreground" role="status">{drafting || "拆步骤会用一次 AI 额度。"}</span>
          </div>
        </section>
      )}

      <div className="mt-4 flex items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">我的业务 SOP{ownPlaybooks.length > 0 ? `（${visiblePlaybooks.length}）` : ""}</h2>
        {ownPlaybooks.length > 0 && <span className="text-xs text-muted-foreground">点击任意画册卡片展开编辑</span>}
      </div>
      {visiblePlaybooks.length === 0 ? (
        <div className="mt-3 flex flex-col items-center rounded-2xl border border-dashed border-border bg-card/60 p-6 text-center text-sm text-muted-foreground">
          {ownPlaybooks.length === 0
            ? "你还没有保存过自己的业务 SOP。可以在右侧的线索 AI 里起草一套，或者点下方任意参考草稿卡片复制来审定。"
            : (
              <>
                <p>当前筛选条件下没有 SOP。</p>
                {filterCount > 0 && (
                  <Button type="button" variant="outline" size="sm" className="mt-3" onClick={resetFilter}>清空筛选看全部</Button>
                )}
              </>
            )}
        </div>
      ) : groupedSections ? (
        <div className="mt-4 space-y-6">
          {groupedSections.map((sec) => (
            <section key={sec.key} aria-label={sec.path.join(" · ")}>
              <GroupSectionHeader path={sec.path} count={sec.playbooks.length} />
              {view === "gallery" ? (
                <SopGalleryGrid playbooks={sec.playbooks} states={states} stepsOf={stepsOf} onOpen={openExisting} onFix={(id) => void fix(id)} onDelete={removeSop} fixing={mut.isPending} />
              ) : (
                <SopTableView playbooks={sec.playbooks} states={states} stepsOf={stepsOf} onOpen={openExisting} onFix={(id) => void fix(id)} onDelete={removeSop} fixing={mut.isPending} />
              )}
            </section>
          ))}
        </div>
      ) : view === "gallery" ? (
        <SopGalleryGrid playbooks={visiblePlaybooks} states={states} stepsOf={stepsOf} onOpen={openExisting} onFix={(id) => void fix(id)} onDelete={removeSop} fixing={mut.isPending} />
      ) : (
        <SopTableView playbooks={visiblePlaybooks} states={states} stepsOf={stepsOf} onOpen={openExisting} onFix={(id) => void fix(id)} onDelete={removeSop} fixing={mut.isPending} />
      )}

      {userId && (
        <section className="mt-6" aria-label="工作台默认 SOP" data-testid="system-default-sops">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold">工作台默认 SOP（{SYSTEM_SOP_DEFS.length}）</h2>
            <span className="text-xs text-muted-foreground">驱动三大板块整理对话栏与工作台健康自检修复闭环，支持微调、留版和恢复默认步骤</span>
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2 lg:grid-cols-4">
            {SYSTEM_SOP_DEFS.map((def) => {
              const id = sysMap?.[def.key];
              const pb = id ? pbById.get(id) : undefined;
              const ver = pb?.current_version ?? 1;
              const stepList = pb ? stepsOf(pb.id, pb.current_version) : def.defaultSteps;
              return (
                <article key={def.key} className="flex flex-col justify-between rounded-2xl border border-border bg-card p-4 shadow-2xs">
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="rounded-full bg-primary-soft px-2 py-0.5 font-medium text-primary">{def.boardLabel}</span>
                      <span className="text-muted-foreground">第 {ver} 版 · {stepList.length} 步</span>
                    </div>
                    <h3 className="mt-2 font-semibold text-foreground">{pb?.title ?? def.title}</h3>
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{pb?.purpose || def.purpose}</p>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={!pb} onClick={() => { if (pb) openExisting(pb.id); }}>
                      查看与微调
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="h-7 text-xs text-muted-foreground" disabled={!pb || restoringKey === def.key} onClick={() => void handleRestoreDefault(def.key)}>
                      <RotateCcw className="size-3" />
                      {restoringKey === def.key ? "恢复中…" : "恢复默认步骤"}
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      <section className="mt-6">
        <button
          type="button"
          aria-expanded={showDrafts}
          onClick={() => setDraftsOpen(!showDrafts)}
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-4 py-2.5 text-left transition-colors hover:bg-muted/70"
        >
          <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            {showDrafts ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
            <span className="shrink-0">参考草稿（{BUILTIN_PLAYBOOKS.length}）</span>
            <span className="hidden truncate text-xs font-normal text-muted-foreground sm:inline">预先拟好、还没经你审定，点开可复制为你的草稿</span>
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{showDrafts ? "收起" : "展开"}</span>
        </button>
        {showDrafts && <ReferenceDraftGrid drafts={BUILTIN_PLAYBOOKS} onCopy={copyDraft} />}
      </section>
      {userId && (
        <ChatSide open={chatOpen} onOpenChange={setChatOpen} title="和 AI 商量 SOP">
          <SopChat onClose={() => setChatOpen(false)} onOpen={() => setChatOpen(true)} />
        </ChatSide>
      )}
      {userId && !chatOpen && (
        <ChatBubbleTrigger testId="sop-chat-open" label="和线索 AI 商量 SOP" busy={assistant.busy} onClick={() => setChatOpen(true)} />
      )}
    </div>
  );
}
