import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { CalendarRange, Check, ChevronRight, FileText, Flag, Folder, FolderInput, History, Inbox, LayoutGrid, List, ListTree, Loader2, Pencil, Plus, Sparkles, Table2, Timer, Trash2, X } from "lucide-react";
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from "lucide-react";
import { createContext, useContext, useState } from "react";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PageHeader, StageBadge, StageIcon, StepBar } from "@/components/workbench/bits";
import { ResultTools, TaskListTools } from "@/components/workbench/PageTools";
import { TaskListChat } from "@/components/workbench/TaskListChat";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { HORIZON_LABEL, PRIORITIES, PRIORITY_LABEL, TURNS, TURN_LABEL, UNGROUPED, VIEWS, TABLE_COLS, TABLE_COL_LABEL, applyChanges, changedIds, cleanProject, flattenGroups, groupByTurn, groupNested, parseCol, parseDims, parseMode, sortRows, stageOf, type Layout, type Mode, type NestedGroup, type Priority, type TableCol, type Turn, type View } from "@/lib/task-tree";
import { listLayoutBackups, restoreLayout } from "@/lib/workbench.functions";
import { layoutOf, stateOf, useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/tasks/")({
  // by：依次按哪些条件分组（逗号分隔，有先后）；desc：其中哪些层倒序。旧的 view 参数当作只按那一个条件。
  // 没有 by：默认清单（现在轮到谁）。有 by：整理视图。p：只看某个项目。
  // mode：画册 / 表格（不写就是清单或任务树）；sort + dir：表格点列头排序。
  validateSearch: (search: Record<string, unknown>): { by?: string; desc?: string; p?: string; mode?: Mode; sort?: TableCol; dir?: "desc" } => {
    const raw = search["by"] ?? search["view"];
    const p = typeof search["p"] === "string" ? search["p"].slice(0, 40) : "";
    const mode = parseMode(search["mode"]);
    const sort = mode === "table" ? parseCol(search["sort"]) : undefined;
    const extra = { ...(mode ? { mode } : {}), ...(sort ? { sort, ...(search["dir"] === "desc" ? { dir: "desc" as const } : {}) } : {}) };
    if (!raw && !mode) return p ? { p } : {};
    const dims = parseDims(raw ?? "status");
    const desc = parseDims(search["desc"] ?? "").filter((d) => dims.includes(d) && String(search["desc"] ?? "").includes(d));
    return { by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}), ...extra };
  },
  head: () => ({
    meta: [
      { title: "任务清单 · 线索 AI" },
      { name: "description", content: "先看等你处理的事，其余 AI 在做；做完的成果也从这里取。" },
      { property: "og:title", content: "任务清单 · 线索 AI" },
      { property: "og:description", content: "先看等你处理的事，其余 AI 在做；做完的成果也从这里取。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: TasksPage,
});

const VIEW_LABEL: Record<View, string> = { project: "按项目", status: "按状态", priority: "按优先级", horizon: "按长短期" };
const PRIORITY_TONE: Record<Priority, string> = { high: "bg-attention-soft text-attention-foreground", medium: "bg-primary-soft text-accent-foreground", low: "bg-muted text-muted-foreground" };
type Node = Layout & { sop: string; stage: ReturnType<typeof stageOf>; updatedAt: string; title: string; was: Layout; changed: boolean; sample: boolean; todo: string; done: number; total: number; doing: string; steps: { id: string; title: string; status: string }[] };

// 多选删除：进入“选择”后每行出现勾选框；平时每行末尾有一个删除按钮。
const Picking = createContext<{ on: boolean; picked: Set<string>; toggle: (id: string) => void; ask: (ids: string[]) => void }>({ on: false, picked: new Set(), toggle: () => undefined, ask: () => undefined });

function TasksPage() {
  const wb = useWorkbench();
  const search = Route.useSearch();
  const dims = parseDims(search.by);
  const desc = search.desc ? parseDims(search.desc) : [];
  const view: View = dims[0] ?? "project";
  const proposal = wb.layoutProposal;
  // 画册 / 表格：只是换个看法，分组和正倒序照旧；AI 提了整理方案时先回到任务树看清楚改了哪几件。
  const mode = proposal ? undefined : search.mode;
  const keep = { ...(mode ? { mode } : {}), ...(mode === "table" && search.sort ? { sort: search.sort, ...(search.dir ? { dir: search.dir } : {}) } : {}) };
  const searchFor = (nextDims: View[], nextDesc: View[]) => { const d = nextDesc.filter((x) => nextDims.includes(x)); return { by: nextDims.join(","), ...(d.length ? { desc: d.join(",") } : {}), ...keep }; };
  // 平时是清单；点“任务树”或 AI 提了整理方案时，才换成可以分组、拖动、改标签的整理视图。
  const organize = (!!search.by && !mode) || !!proposal;
  const grouped = organize || !!mode;
  const [chatOpen, setChatOpen] = useState(false);
  const [chatSheet, setChatSheet] = useState(false);
  const canChat = !!wb.userId;
  const side = canChat && chatOpen;
  const plan = wb.taskPlan;
  const [creating, setCreating] = useState("");
  const base = wb.tasks.map(layoutOf);
  const shown = proposal ? applyChanges(base, proposal) : base;
  const changed = new Set(proposal ? changedIds(base, shown) : []);
  const byId = new Map(shown.map((l) => [l.id, l]));
  const nodes: Node[] = wb.tasks.map((t) => {
    const st = stateOf(t); const was = layoutOf(t);
    return { ...(byId.get(t.id) ?? was), sop: st.sample ? "" : st.playbookTitle, was, changed: changed.has(t.id), stage: stageOf(st), updatedAt: t.updated_at, title: t.title, sample: st.sample, todo: todoOf(st), done: st.steps.filter((s) => s.status === "done").length, total: st.steps.length, doing: st.steps.find((s) => s.status === "doing")?.title ?? "", steps: st.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })) };
  });
  const groups = groupNested(nodes, dims, desc);
  const projects = [...new Set(nodes.map((n) => n.project).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh"));
  const locked = !!proposal || wb.assistant.busy;
  // 找不到对应任务的成果（例如示例成果）单独放在最后，保证每份成果都能打开。
  const orphans = wb.hasMore ? [] : wb.results.filter((r) => !wb.tasks.some((t) => t.id === r.taskId));
  const waiting = nodes.filter((n) => n.stage === "confirm" || n.stage === "decide").length;
  const finished = nodes.filter((n) => n.stage === "done").length;
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [doomed, setDoomed] = useState<string[] | null>(null);
  const [withFiles, setWithFiles] = useState(false);
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const doomedTasks = (doomed ?? []).map((id) => nodes.find((n) => n.id === id)).filter((n): n is Node => !!n);
  const doomedResults = wb.results.filter((r) => doomed?.includes(r.taskId)).length;
  const doomedFiles = wb.materials.filter((m) => m.task_id && doomed?.includes(m.task_id)).length;
  const move = (change: { id: string; project?: string; priority?: Priority; horizon?: Layout["horizon"] }) => { if (!locked) void wb.changeLayout([change]); };
  const adopt = async () => { if (!proposal) return; const n = proposal.length; if (await wb.changeLayout(proposal, "AI 整理之前")) { wb.setLayoutProposal(null); toast.success(`已调整 ${n} 件。改动前的结构已备份，可在“还原”里找回`); } };

  return (
    <div className={side ? "mx-auto max-w-4xl px-5 md:px-8 xl:grid xl:max-w-[84rem] xl:grid-cols-[minmax(0,1fr)_340px] xl:gap-6" : ""}>
    <div className={`mx-auto w-full pb-16 pt-6 ${side ? "min-w-0 max-w-none" : `px-5 md:px-8 ${mode === "table" ? "max-w-6xl" : "max-w-4xl"}`}`}>
      <TaskListTools tasks={wb.tasks} /><ResultTools results={wb.results} />
      <ConfirmDelete open={!!doomed} onOpenChange={(o) => { if (!o) setDoomed(null); }} title={doomedTasks.length === 1 ? `删除「${wb.mask(doomedTasks[0]?.title ?? "")}」？` : `删除这 ${doomedTasks.length} 件任务？`}
        onConfirm={async () => { const n = doomedTasks.length; const ok = await wb.removeTasks(doomedTasks.map((t) => t.id), withFiles); if (ok) { setPicked(new Set()); setPicking(false); if (plan) wb.setTaskPlan({ create: plan.create, remove: [] }); toast.success(`已删除 ${n} 件任务`); } return ok; }}>
        <p>会一起删掉：这{doomedTasks.length > 1 ? "些" : "件"}任务的步骤进度和过程记录{doomedResults ? `、名下的 ${doomedResults} 份成果` : ""}。删除后不能恢复。</p>
        <p>会保留：所用的 SOP、知识库里的资料。</p>
        {doomedFiles > 0 && <label className="flex items-start gap-2 text-foreground"><input type="checkbox" className="mt-1" checked={withFiles} onChange={(e) => setWithFiles(e.target.checked)} /><span>同时删除它归档到知识库的 {doomedFiles} 份产出文件（不勾就留在知识库里）</span></label>}
        {doomedTasks.some((t) => t.stage === "running") && <p className="text-attention-foreground">其中有 AI 正在做的任务，没做完的那份结果会作废。</p>}
      </ConfirmDelete>
      <Picking.Provider value={{ on: picking, picked, toggle, ask: (ids) => { setWithFiles(false); setDoomed(ids); } }}>
      <PageHeader icon={ListTree} title="任务清单" hint={organize ? "任务树：按项目、优先级、长短期归类。只改归在哪，不动任务和成果。" : mode ? "换个看法：分组和排序照旧，点任何一件直接去处理。" : "先处理等你的事，其余 AI 在做。"}>
        {canChat && <Button variant="outline" size="sm" data-testid="tasks-chat-open" className={chatOpen ? "xl:hidden" : ""} onClick={() => { if (window.matchMedia("(min-width: 1280px)").matches) setChatOpen(true); else setChatSheet(true); }}><Sparkles className="size-4" />和 AI 说</Button>}
        {nodes.length > 0 && (picking
          ? <><Button size="sm" variant="destructive" disabled={!picked.size || locked} onClick={() => { setWithFiles(false); setDoomed([...picked]); }}><Trash2 className="size-4" />删除所选（{picked.size}）</Button><Button size="sm" variant="ghost" onClick={() => { setPicking(false); setPicked(new Set()); }}>取消</Button></>
          : <Button size="sm" variant="ghost" onClick={() => setPicking(true)}>选择</Button>)}
        {organize && wb.userId && <Backups disabled={locked} />}
      </PageHeader>

      {nodes.length > 0 && !proposal && (
        <div role="group" aria-label="换个看法" data-testid="view-switch" className="mt-5 inline-flex rounded-xl border border-border bg-card p-0.5 text-sm">
          {([["list", "清单", List, {}], ["tree", "任务树", FolderInput, { by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}) }], ["gallery", "画册", LayoutGrid, { by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}), mode: "gallery" as const }], ["table", "表格", Table2, { by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}), mode: "table" as const }]] as const).map(([k, label, Icon, to]) => {
            const on = k === "list" ? !grouped : k === "tree" ? organize : mode === k;
            return <Link key={k} to="/tasks" search={to} aria-pressed={on} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition-colors ${on ? "bg-primary-soft font-medium text-primary" : "text-muted-foreground hover:text-foreground"}`}><Icon className="size-3.5" />{label}</Link>;
          })}
        </div>
      )}

      {plan && (
        <section aria-label="AI 提的新建和删除" data-testid="task-plan" className="mt-4 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm">
          <div className="flex items-start justify-between gap-3">
            <p className="text-attention-foreground"><span className="font-medium">这是 AI 列的方案，还没有做。</span>逐项点了才生效。</p>
            <button type="button" aria-label="收起这份方案" onClick={() => wb.setTaskPlan(null)} className="rounded-md p-1 text-attention-foreground hover:bg-card"><X className="size-4" /></button>
          </div>
          {plan.create.length > 0 && (
            <ul className="mt-3 space-y-2" aria-label="建议新建">
              {plan.create.map((text) => (
                <li key={text} className="flex items-start gap-3 rounded-xl border border-border bg-card px-3 py-2">
                  <Plus className="mt-0.5 size-4 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1 whitespace-pre-wrap leading-relaxed">{wb.mask(text)}<span className="mt-0.5 block text-xs text-muted-foreground">新建后先等你确认 AI 的理解，不会自己开跑。</span></span>
                  <Button size="sm" disabled={!!creating || wb.busy} data-testid="plan-create" onClick={async () => { setCreating(text); const id = await wb.submit(text); setCreating(""); if (id) { wb.setTaskPlan({ create: plan.create.filter((x) => x !== text), remove: plan.remove }); toast.success("已新建，在「等我处理」里"); } }}>{creating === text ? <Loader2 className="size-3.5 animate-spin" /> : null}新建这件事</Button>
                </li>
              ))}
            </ul>
          )}
          {plan.remove.some((id) => nodes.some((n) => n.id === id)) && (
            <div className="mt-3 rounded-xl border border-destructive/30 bg-card px-3 py-2" aria-label="建议删除">
              <p className="font-medium">AI 认为你想删掉这 {plan.remove.filter((id) => nodes.some((n) => n.id === id)).length} 件：</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">{plan.remove.flatMap((id) => { const n = nodes.find((x) => x.id === id); return n ? [<li key={id}>{wb.mask(n.title)}</li>] : []; })}</ul>
              <div className="mt-2 flex justify-end"><Button size="sm" variant="outline" className="border-destructive/40 text-destructive hover:bg-destructive/10" data-testid="plan-delete" onClick={() => { setWithFiles(false); setDoomed(plan.remove.filter((id) => nodes.some((n) => n.id === id))); }}><Trash2 className="size-3.5" />核对后删除…</Button></div>
            </div>
          )}
          {!plan.create.length && !plan.remove.some((id) => nodes.some((n) => n.id === id)) && <p className="mt-2 text-muted-foreground">这份方案里的事都处理完了。</p>}
        </section>
      )}

      {!grouped && nodes.length > 0 && <TurnList nodes={nodes} projects={projects} project={search.p ?? ""} />}
      {grouped && nodes.length > 0 && (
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
          <p className="flex items-center gap-3 text-xs text-muted-foreground" data-testid="task-counts"><span className="flex items-center gap-1"><StageIcon stage="decide" className="size-3.5" />等我 {waiting}</span><span className="flex items-center gap-1"><StageIcon stage="running" className="size-3.5" />在做 {nodes.length - waiting - finished}</span><span className="flex items-center gap-1"><StageIcon stage="done" className="size-3.5" />做完 {finished}</span></p>
        </div>
      )}

      {(proposal || (wb.assistant.busy && wb.assistant.pending)) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm text-attention-foreground" role="status">
          {proposal
            ? <><span><span className="font-medium">这是 AI 提的方案，还没有生效。</span> {changed.size} 件任务会调整，已用边框标出；任务和成果一件都不会少。</span><span className="flex gap-2"><Button size="sm" onClick={() => void adopt()}><Check className="size-3.5" />就这么定</Button><Button size="sm" variant="outline" className="bg-card" onClick={() => wb.setLayoutProposal(null)}><X className="size-3.5" />不采用</Button></span></>
            : <span className="flex items-center gap-2"><Loader2 className="size-4 animate-spin" />{wb.assistant.status || "AI 正在想…"}</span>}
        </div>
      )}

      <div className={organize ? "mt-4 space-y-3" : "hidden"}>
        {organize && groups.map((g) => <GroupCard key={`${dims.join()}-${g.key}`} group={g} view={view} projects={projects} locked={locked} onMove={move} />)}
      </div>
      {mode === "gallery" && nodes.length > 0 && <Gallery groups={flattenGroups(groups)} />}
      {mode === "table" && nodes.length > 0 && <TaskTable groups={flattenGroups(groups)} sort={search.sort} desc={search.dir === "desc"} base={{ by: dims.join(","), ...(desc.length ? { desc: desc.join(",") } : {}) }} />}
      {orphans.length > 0 && (
        <section aria-label="其他成果" className="mt-3 rounded-2xl border border-border bg-card p-3">
          <p className="px-2 text-sm font-semibold">其他成果<span className="ml-2 rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground">{orphans.length}</span></p>
          <ul className="mt-1">{orphans.map((r) => <li key={r.id}><Link to="/results/$id" params={{ id: r.id }} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted"><FileText className="size-4 shrink-0 text-primary" /><span className="min-w-0 flex-1 truncate">{wb.mask(r.title)}</span><span className="shrink-0 text-xs text-muted-foreground">{r.kind}{r.sample ? " · 示例" : ""}</span></Link></li>)}</ul>
        </section>
      )}
      {wb.hasMore && <button className="mt-4 text-sm text-primary" onClick={() => void wb.loadMore()}>加载更多</button>}
      {nodes.length === 0 && orphans.length === 0 && (
        <div className="mt-10 flex flex-col items-center rounded-3xl border border-dashed border-border px-6 py-14 text-center">
          <span className="flex size-14 items-center justify-center rounded-2xl bg-primary-soft text-primary"><Inbox className="size-6" /></span>
          <p className="mt-4 font-medium">还没有交给 AI 的事</p>
          <Button asChild className="mt-4"><Link to="/">去首页说一件事</Link></Button>
        </div>
      )}
      </Picking.Provider>
    </div>
      {side && <aside className="hidden xl:block"><div className="sticky top-4 mt-6 h-[calc(100dvh-6rem)] overflow-hidden rounded-2xl border border-border bg-card"><TaskListChat onClose={() => setChatOpen(false)} /></div></aside>}
      {canChat && (
        <Sheet open={chatSheet} onOpenChange={setChatSheet}>
          <SheetContent side="right" className="w-full p-0 sm:max-w-md">
            <SheetHeader className="sr-only"><SheetTitle>和 AI 说任务</SheetTitle><SheetDescription>AI 只提方案，你点了才生效</SheetDescription></SheetHeader>
            {chatSheet && <TaskListChat />}
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}

const leafLabel = (path: string[]) => path.join(" · ");
// 画册：一件事一张卡，看得到在等谁、做到第几步、最近成果的开头。点卡片直接去处理。
function Gallery({ groups }: { groups: { key: string; path: string[]; tasks: Node[] }[] }) {
  const wb = useWorkbench();
  const pick = useContext(Picking);
  return (
    <div className="mt-4 space-y-6" data-testid="task-gallery">
      {groups.map((g) => (
        <section key={g.key} aria-label={leafLabel(g.path)}>
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">{leafLabel(g.path)}<span className="rounded-full bg-muted px-2 text-xs font-normal text-muted-foreground">{g.tasks.length}</span></h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {g.tasks.map((t) => {
              const latest = wb.results.find((r) => r.taskId === t.id);
              return (
                <li key={t.id} data-testid="task-card" className={`relative flex flex-col rounded-2xl border bg-card transition-colors hover:border-primary ${t.stage === "confirm" || t.stage === "decide" ? "border-attention/50" : "border-border"}`}>
                  {pick.on && <input type="checkbox" aria-label={`选中「${t.title}」`} checked={pick.picked.has(t.id)} onChange={() => pick.toggle(t.id)} className="absolute right-3 top-3 z-10 size-4" />}
                  <Link to="/tasks/$id" params={{ id: t.id }} className="flex min-h-36 flex-1 flex-col p-4">
                    <span className="flex items-center gap-2 text-xs text-muted-foreground"><StageBadge stage={t.stage} />{t.priority === "high" && t.stage !== "done" && <span className="inline-flex items-center gap-1 text-attention-foreground"><Flag className="size-3" />高</span>}</span>
                    <span className="mt-2 line-clamp-2 text-sm font-medium leading-snug">{wb.mask(t.title)}{t.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}</span>
                    {t.todo ? <span className="mt-1.5 line-clamp-2 text-xs font-medium text-attention-foreground">{wb.mask(t.todo)}</span>
                      : latest ? <span className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{wb.mask(latest.summary || latest.title)}</span>
                      : t.doing ? <span className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">正在：{t.doing}</span> : null}
                    <span className="mt-auto flex items-center gap-2 pt-3 text-xs text-muted-foreground">{t.total > 0 && <><StepBar done={t.done} total={t.total} /><span className="tabular-nums">{t.done}/{t.total}</span></>}{t.project && <span className="ml-auto inline-flex min-w-0 items-center gap-1"><Folder className="size-3 shrink-0" /><span className="truncate">{t.project}</span></span>}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

// 表格：一行一件事；点列头在各组内部排序，再点一次反过来。
function TaskTable({ groups, sort, desc, base }: { groups: { key: string; path: string[]; tasks: Node[] }[]; sort: TableCol | undefined; desc: boolean; base: { by: string; desc?: string } }) {
  const wb = useWorkbench();
  const pick = useContext(Picking);
  return (
    <div className="mt-4 overflow-x-auto rounded-2xl border border-border bg-card" data-testid="task-table">
      <table className="w-full min-w-[720px] text-left text-sm">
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
            {(sort ? sortRows(g.tasks, sort, desc) : g.tasks).map((t) => (
              <tr key={t.id} data-testid="task-table-row" className="border-t border-border/60 hover:bg-muted/40">
                {pick.on && <td className="px-3 py-2"><input type="checkbox" aria-label={`选中「${t.title}」`} checked={pick.picked.has(t.id)} onChange={() => pick.toggle(t.id)} className="size-4" /></td>}
                <td className="max-w-80 px-3 py-2"><Link to="/tasks/$id" params={{ id: t.id }} className="block truncate font-medium hover:text-primary">{wb.mask(t.title)}</Link>{t.todo && <span className="block truncate text-xs text-attention-foreground">{wb.mask(t.todo)}</span>}</td>
                <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{t.project || UNGROUPED}</td>
                <td className="whitespace-nowrap px-3 py-2"><StageBadge stage={t.stage} /></td>
                <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{PRIORITY_LABEL[t.priority]}</td>
                <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{HORIZON_LABEL[t.horizon]}</td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted-foreground">{t.updatedAt.slice(0, 10)}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

// 这件事现在要机主做什么：一句话，直接写在清单那一行上。
function todoOf(st: ReturnType<typeof stateOf>): string {
  if (st.status === "done") return "";
  if (st.status === "confirming" || st.status === "draft") return "确认 AI 的理解";
  if (st.status === "waiting") return st.decisions.find((d) => !d.resolved)?.title ?? "等你看一眼再继续";
  if (st.error) return "这一步没做成，等你决定要不要重做";
  if (st.paused) return "已暂停，等你点继续";
  return "";
}

const TURN_EMPTY: Record<Turn, string> = { mine: "没有等你的事", ai: "现在没有 AI 在做的事", done: "还没有做完的事" };
// 默认清单：等我处理 / AI 在做 / 已完成。一行一件，点进去直接到该处理的地方；项目、优先级只当小标签。
function TurnList({ nodes, projects, project }: { nodes: Node[]; projects: string[]; project: string }) {
  const wb = useWorkbench();
  const pick = useContext(Picking);
  const [allDone, setAllDone] = useState(false);
  const shown = project ? nodes.filter((n) => n.project === project) : nodes;
  const g = groupByTurn(shown);
  const chip = (on: boolean) => `rounded-full border px-3 py-1 text-xs transition-colors ${on ? "border-primary bg-primary-soft text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`;
  return (
    <div className="mt-6 space-y-6" data-testid="turn-list">
      {projects.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="只看某个项目">
          <Link to="/tasks" aria-pressed={!project} className={chip(!project)}>全部</Link>
          {projects.map((p) => <Link key={p} to="/tasks" search={{ p }} aria-pressed={project === p} className={chip(project === p)}>{p}</Link>)}
        </div>
      )}
      {TURNS.map((turn) => {
        const all = g[turn];
        const rows = turn === "done" && !allDone ? all.slice(0, 5) : all;
        return (
          <section key={turn} aria-label={TURN_LABEL[turn]} data-testid={`turn-${turn}`}>
            <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <StageIcon stage={turn === "mine" ? "decide" : turn === "ai" ? "running" : "done"} />{TURN_LABEL[turn]}
              <span className={`rounded-full px-2 text-xs font-normal ${turn === "mine" && all.length ? "bg-attention text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{all.length}</span>
            </h2>
            {!all.length && <p className="rounded-2xl border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">{TURN_EMPTY[turn]}</p>}
            {all.length > 0 && (
              <ul className={`divide-y overflow-hidden rounded-2xl border bg-card ${turn === "mine" ? "divide-attention/20 border-attention/40" : "divide-border border-border"}`}>
                {rows.map((t) => {
                  const results = turn === "done" ? wb.results.filter((r) => r.taskId === t.id) : [];
                  return (
                    <li key={t.id} data-testid="task-row">
                      <div className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted">
                        {pick.on && <input type="checkbox" aria-label={`选中「${t.title}」`} checked={pick.picked.has(t.id)} onChange={() => pick.toggle(t.id)} className="size-4 shrink-0" />}
                        <Link to="/tasks/$id" params={{ id: t.id }} className="flex min-w-0 flex-1 items-center gap-3">
                          <StageIcon stage={t.stage} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{wb.mask(t.title)}{t.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}</span>
                            <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                              {turn === "mine" && <span className="truncate font-medium text-attention-foreground">{wb.mask(t.todo)}</span>}
                              {turn === "ai" && <><StepBar done={t.done} total={t.total} /><span className="truncate">{t.doing || "准备下一步"}</span></>}
                              {turn === "done" && <span>{results.length ? `${results.length} 份成果` : "已完成"}</span>}
                              {t.project && <span className="hidden shrink-0 items-center gap-1 sm:inline-flex"><Folder className="size-3" />{t.project}</span>}
                              {t.priority === "high" && turn !== "done" && <span className="inline-flex shrink-0 items-center gap-1 text-attention-foreground"><Flag className="size-3" />高</span>}
                            </span>
                          </span>
                          {turn === "mine" ? <span className="shrink-0 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground">去处理</span> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
                        </Link>
                      </div>
                      {results.length > 0 && (
                        <ul className="pb-2 pl-11 pr-4" aria-label="成果">
                          {results.slice(0, 3).map((r) => <li key={r.id}><Link to="/results/$id" params={{ id: r.id }} className="flex items-center gap-2 rounded-lg px-2 py-1 text-sm hover:bg-muted"><FileText className="size-3.5 shrink-0 text-primary" /><span className="min-w-0 flex-1 truncate">{wb.mask(r.title)}</span><span className="shrink-0 text-xs text-muted-foreground">{r.kind}</span></Link></li>)}
                          {results.length > 3 && <li className="px-2 py-1 text-xs text-muted-foreground">还有 {results.length - 3} 份，点进这件事看全部</li>}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {turn === "done" && all.length > 5 && <button type="button" onClick={() => setAllDone(!allDone)} className="mt-2 text-xs text-primary hover:underline">{allDone ? "只看最近 5 件" : `显示全部 ${all.length} 件`}</button>}
          </section>
        );
      })}
    </div>
  );
}

// 组里再按下一个条件分：小标题 + 这一层的任务，可以一直往下套。
function Rows({ tasks, children, view, projects, locked, onMove }: { tasks: Node[]; children: NestedGroup<Node>[]; view: View; projects: string[]; locked: boolean; onMove: (c: { id: string; project?: string; priority?: Priority; horizon?: Layout["horizon"] }) => void }) {
  if (!children.length) return <>{tasks.map((t) => <TaskRow key={t.id} t={t} view={view} projects={projects} locked={locked} onMove={onMove} />)}</>;
  const keep = new Set(tasks.map((t) => t.id));
  return <>{children.map((c) => { const mine = c.tasks.filter((t) => keep.has(t.id)); return mine.length ? (
    <li key={`${c.dim}-${c.key}`} className="mb-1">
      <p className="flex items-center gap-2 px-2 pb-0.5 pt-2 text-xs font-medium text-muted-foreground"><span className="h-px w-3 bg-border" />{c.label}<span className="rounded-full bg-muted px-1.5 font-normal">{mine.length}</span></p>
      <ul className="ml-3 border-l border-border pl-1"><Rows tasks={mine} children={c.children} view={view} projects={projects} locked={locked} onMove={onMove} /></ul>
    </li>
  ) : null; })}</>;
}

function GroupCard({ group, view, projects, locked, onMove }: { group: NestedGroup<Node>; view: View; projects: string[]; locked: boolean; onMove: (c: { id: string; project?: string; priority?: Priority; horizon?: Layout["horizon"] }) => void }) {
  const wb = useWorkbench();
  const byProject = view === "project";
  const [open, setOpen] = useState(!(view === "status" && group.key === "done"));
  const [showDone, setShowDone] = useState(false);
  const [over, setOver] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const active = group.tasks.filter((t) => t.stage !== "done");
  const done = group.tasks.filter((t) => t.stage === "done");
  const allDone = view === "status" && group.key === "done";
  const rename = () => { const name = cleanProject(renaming ?? ""); setRenaming(null); if (name && name !== group.key) void wb.changeLayout(group.tasks.map((t) => ({ id: t.id, project: name }))); };
  return (
    <section aria-label={group.label}
      onDragOver={byProject && !locked ? (e) => { e.preventDefault(); setOver(true); } : undefined} onDragLeave={() => setOver(false)}
      onDrop={byProject && !locked ? (e) => { e.preventDefault(); setOver(false); const id = e.dataTransfer.getData("text/task-id"); if (id && !group.tasks.some((t) => t.id === id)) onMove({ id, project: group.key }); } : undefined}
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
        {byProject && !group.key && wb.userId && <Button size="sm" variant="outline" disabled={locked} onClick={() => void wb.ask("tasks", "请把未归类的任务归到合适的项目里，并判断它们的优先级和长期短期。")}><Sparkles className="size-3.5" />让 AI 分一下</Button>}
      </div>
      {open && (
        <ul className="border-t border-border px-2 py-1.5">
          <Rows tasks={allDone ? done : active} children={group.children} view={view} projects={projects} locked={locked} onMove={onMove} />
          {!allDone && done.length > 0 && (
            <li>
              <button type="button" aria-expanded={showDone} onClick={() => setShowDone(!showDone)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted">
                <ChevronRight className={`size-3.5 transition-transform ${showDone ? "rotate-90" : ""}`} /><StageIcon stage="done" className="size-3.5" />已完成 {done.length} 件
              </button>
              {showDone && <ul><Rows tasks={done} children={group.children} view={view} projects={projects} locked={locked} onMove={onMove} /></ul>}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function TaskRow({ t, view, projects, locked, onMove }: { t: Node; view: View; projects: string[]; locked: boolean; onMove: (c: { id: string; project?: string; priority?: Priority; horizon?: Layout["horizon"] }) => void }) {
  const wb = useWorkbench();
  const pick = useContext(Picking);
  const [open, setOpen] = useState(false);
  const [moving, setMoving] = useState(false);
  const [name, setName] = useState("");
  const results = wb.results.filter((r) => r.taskId === t.id);
  const nextPriority = PRIORITIES[(PRIORITIES.indexOf(t.priority) + 1) % PRIORITIES.length] ?? "medium";
  const to = (project: string) => { setMoving(false); setName(""); if (cleanProject(project) !== t.project) onMove({ id: t.id, project }); };
  return (
    <li draggable={view === "project" && !locked} onDragStart={(e) => { e.dataTransfer.setData("text/task-id", t.id); e.dataTransfer.effectAllowed = "move"; }}
      className={`rounded-xl ${t.changed ? "my-1 ring-2 ring-attention/60" : ""}`} data-testid="task-row">
      <div className="flex items-center gap-2 rounded-xl px-2 py-2 hover:bg-muted">
        {pick.on && <input type="checkbox" aria-label={`选中「${t.title}」`} checked={pick.picked.has(t.id)} onChange={() => pick.toggle(t.id)} className="size-4 shrink-0" />}
        <button type="button" aria-expanded={open} aria-label={`${open ? "收起" : "展开"}「${t.title}」的步骤和成果`} onClick={() => setOpen(!open)} className="rounded-md p-0.5 text-muted-foreground hover:text-foreground"><ChevronRight className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} /></button>
        <StageIcon stage={t.stage} />
        <Link to="/tasks/$id" params={{ id: t.id }} className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{wb.mask(t.title)}{t.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}</span>
          <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground"><StepBar done={t.done} total={t.total} />{t.doing ? <span className="truncate">{t.doing}</span> : null}{t.sop && <span className="truncate" title="这件事用的 SOP">SOP：{t.sop}</span>}{view !== "project" && <span className="truncate">{t.project || UNGROUPED}</span>}{t.changed && t.was.project !== t.project && <span className="truncate text-attention-foreground">原：{t.was.project || UNGROUPED}</span>}</span>
        </Link>
        {view !== "status" && <span className="hidden xl:block"><StageBadge stage={t.stage} /></span>}
        <button type="button" disabled={locked} title="点一下换优先级" aria-label={`优先级 ${PRIORITY_LABEL[t.priority]}，点一下改成${PRIORITY_LABEL[nextPriority]}`} onClick={() => onMove({ id: t.id, priority: nextPriority })} className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ${PRIORITY_TONE[t.priority]}`}><Flag className="size-3" />{PRIORITY_LABEL[t.priority]}</button>
        <button type="button" disabled={locked} title="点一下切换长期 / 短期" aria-label={`${HORIZON_LABEL[t.horizon]}，点一下改成${HORIZON_LABEL[t.horizon === "short" ? "long" : "short"]}`} onClick={() => onMove({ id: t.id, horizon: t.horizon === "short" ? "long" : "short" })} className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{t.horizon === "long" ? <CalendarRange className="size-3" /> : <Timer className="size-3" />}{HORIZON_LABEL[t.horizon]}</button>
        <Popover open={moving} onOpenChange={setMoving}>
          <PopoverTrigger asChild><button type="button" disabled={locked} title="移到别的项目" aria-label={`把「${t.title}」移到别的项目`} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-card hover:text-foreground"><FolderInput className="size-4" /></button></PopoverTrigger>
          <PopoverContent align="end" className="w-60 p-2">
            <p className="px-2 pb-1 text-xs text-muted-foreground">移到项目</p>
            <div className="max-h-52 overflow-auto">
              {projects.filter((p) => p !== t.project).map((p) => <button key={p} type="button" onClick={() => to(p)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"><Folder className="size-3.5 text-primary" /><span className="truncate">{p}</span></button>)}
              {t.project && <button type="button" onClick={() => to("")} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-muted"><Folder className="size-3.5" />{UNGROUPED}</button>}
            </div>
            <form className="mt-1 flex gap-1.5 border-t border-border pt-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) to(name); }}>
              <input aria-label="新项目名称" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="新项目…" className="min-w-0 flex-1 rounded-lg border border-input bg-background px-2 py-1 text-sm" />
              <Button type="submit" size="sm" disabled={!name.trim()}>移入</Button>
            </form>
          </PopoverContent>
        </Popover>
        {!pick.on && <button type="button" disabled={locked} title="删除这件任务" aria-label={`删除「${t.title}」`} onClick={() => pick.ask([t.id])} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-card hover:text-destructive disabled:opacity-50"><Trash2 className="size-4" /></button>}
      </div>
      {open && (
        <div className="ml-9 border-l border-border pb-2 pl-4">
          <ol className="space-y-1 text-sm">
            {t.steps.map((s) => <li key={s.id} className="flex items-center gap-2"><span className={`size-2 shrink-0 rounded-full ${s.status === "done" ? "bg-success" : s.status === "doing" ? "bg-primary" : "bg-border"}`} aria-hidden /><span className={s.status === "todo" ? "text-muted-foreground" : ""}>{s.title}</span></li>)}
            {!t.steps.length && <li className="text-xs text-muted-foreground">步骤要等你确认 AI 的理解后才定。</li>}
          </ol>
          {results.length > 0 && <ul className="mt-2 space-y-1" aria-label="成果">
            {results.map((r) => <li key={r.id}><Link to="/results/$id" params={{ id: r.id }} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted"><FileText className="size-4 shrink-0 text-primary" /><span className="min-w-0 flex-1 truncate">{wb.mask(r.title)}</span><span className="shrink-0 text-xs text-muted-foreground">{r.kind}{r.sample ? " · 示例" : ""}</span></Link></li>)}
          </ul>}
        </div>
      )}
    </li>
  );
}

function Backups({ disabled }: { disabled: boolean }) {
  const wb = useWorkbench();
  const list = useServerFn(listLayoutBackups); const restore = useServerFn(restoreLayout);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Awaited<ReturnType<typeof listLayoutBackups>> | null>(null);
  const [busy, setBusy] = useState("");
  const load = async (next: boolean) => { setOpen(next); if (!next) return; setItems(null); try { setItems(await list()); } catch (e) { toast.error(e instanceof Error ? e.message : "读取备份失败"); setOpen(false); } };
  const back = async (id: string) => {
    setBusy(id);
    try { const r = await restore({ data: { id } }); await wb.refresh(); setOpen(false); toast.success(r.changed ? `已还原，${r.changed} 件任务回到当时的位置` : "现在的结构和那一份一样，不需要还原"); }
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
