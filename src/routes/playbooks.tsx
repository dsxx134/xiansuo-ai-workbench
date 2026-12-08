import { TuningCard } from "@/components/workbench/TuningCard";
import { SopChat } from "@/components/workbench/SopChat";
import { ChatSide, useChatOpen } from "@/components/workbench/ChatPanel";
import { createFileRoute } from "@tanstack/react-router";
import { ArrowDownUp, BookOpen, ChevronDown, ChevronRight, LayoutGrid, ListChecks, Lock, PenLine, Play, Plus, Sparkles, Table2 } from "lucide-react";
import { useEffect, useState } from "react";
import { PageHeader } from "@/components/workbench/bits";
import { useServerFn } from "@tanstack/react-start";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { aiStream } from "@/lib/ai-stream";
import { BUILTIN_PLAYBOOKS, type BuiltinPlaybook } from "@/lib/builtin-playbooks";
import { changePlaybook } from "@/lib/workbench.functions";
import { SopEditor } from "@/components/workbench/SopEditor";
import { ReferenceDraftGrid, SopGalleryGrid, SopTableView } from "@/components/workbench/SopGallery";
import { cleanRuns, normalizeSteps, stepSchema, type WorkflowStep } from "@/lib/workbench-engine";
import { stateOf, useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/playbooks")({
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
  const wb = useWorkbench();
  const fn = useServerFn(changePlaybook);
  const mut = useMutation({ mutationFn: fn });
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [purpose, setPurpose] = useState("");
  const [steps, setSteps] = useState<WorkflowStep[]>([]);
  const [note, setNote] = useState("");
  const [flow, setFlow] = useState("");
  const [drafting, setDrafting] = useState("");
  const [view, setView] = useState<"gallery" | "table">("gallery");
  const [filter, setFilter] = useState<"all" | "fixed" | "trial">("all");
  const [sortBy, setSortBy] = useState<"recent" | "title">("recent");
  const [showCreateBox, setShowCreateBox] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState<boolean | null>(null);
  const [chatOpen, setChatOpen] = useChatOpen(true);
  const states = wb.tasks.map(stateOf);

  const openNew = (t: string, s: WorkflowStep[], n: string, why = "") => { setShowCreateBox(false); setEditing("new"); setTitle(t); setPurpose(why); setSteps(s); setNote(n); window.scrollTo({ top: 0 }); };
  const stepsOf = (id: string, version: number) => {
    const parsed = stepSchema.array().safeParse(wb.versions.find((x) => x.playbook_id === id && x.version === version)?.steps);
    return parsed.success ? parsed.data : [];
  };
  useEffect(() => {
    if (!wb.sopDraft) return;
    openNew(wb.sopDraft.title, wb.sopDraft.steps, wb.sopDraft.note, wb.sopDraft.purpose);
    wb.setSopDraft(null);
  }, [wb.sopDraft]);

  const openExisting = (id: string) => {
    const p = wb.playbooks.find((x) => x.id === id); const list = p ? stepsOf(id, p.current_version) : [];
    if (!p || !list.length) { toast.error("这套 SOP 读取失败"); return; }
    setShowCreateBox(false); setEditing(id); setTitle(p.title); setPurpose(p.purpose); setSteps(list); setNote(""); window.scrollTo({ top: 0 });
  };
  const patch = (id: string, change: Partial<WorkflowStep>) => setSteps((a) => a.map((x) => (x.id === id ? { ...x, ...change } : x)));
  const move = (i: number, by: number) => setSteps((a) => { const b = [...a]; const x = b[i]; const y = b[i + by]; if (!x || !y) return a; b[i] = y; b[i + by] = x; return b; });
  const save = async () => {
    try {
      const p = wb.playbooks.find((x) => x.id === editing);
      await mut.mutateAsync({ data: { ...(p ? { id: p.id, revision: p.revision } : {}), title: title.trim(), purpose: purpose.trim(), steps: normalizeSteps(steps), note: note.trim() || (p ? "调整了步骤" : "新建，待试跑") } });
      await wb.refresh(); setEditing(null);
      toast.success(p ? "已存为新的一版，状态回到“试跑中”；只用于以后的新任务" : "已保存为“试跑中”，用一件真实的事跑一遍吧");
      return true;
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有保存成功，修改仍保留"); return false; }
  };
  const fix = async (id: string) => {
    const p = wb.playbooks.find((x) => x.id === id); const list = p ? stepsOf(id, p.current_version) : [];
    if (!p || !list.length) return;
    try { await mut.mutateAsync({ data: { id: p.id, revision: p.revision, title: p.title, steps: list, note: "", fix: true } }); await wb.refresh(); toast.success("已固化。以后同类的事都照这一版做"); }
    catch (e) { toast.error(e instanceof Error ? e.message : "没有固化成功"); }
  };
  const draftFromFlow = async () => {
    if (drafting) return;
    setDrafting("AI 正在准备…");
    try {
      const data = (await aiStream("/api/draft-playbook", { text: flow.trim() }, { status: setDrafting })) as { title: string; steps: unknown };
      openNew(data.title, stepSchema.array().parse(data.steps), "从我粘贴的流程整理而来");
      toast.success("已拆成步骤。这只是草稿，请逐步审定后再保存");
    } catch (e) { toast.error(e instanceof Error ? e.message : "AI 这次没有拆成功"); }
    finally { setDrafting(""); }
  };
  const copyDraft = (p: BuiltinPlaybook) => (wb.userId ? openNew(p.title, copySteps(p.steps), `从参考草稿「${p.title}」复制`, p.when) : wb.askLogin("登录后才能保存自己的 SOP"));
  const removeSop = async (id: string) => {
    const ok = await wb.removePlaybook(id);
    if (ok) { if (editing === id) setEditing(null); toast.success("已删除这套 SOP"); }
    return ok;
  };
  const activePlaybook = editing && editing !== "new" ? (wb.playbooks.find((x) => x.id === editing) ?? null) : null;
  const activeRuns = activePlaybook ? cleanRuns(states, activePlaybook.id, activePlaybook.current_version) : 0;
  const activeVersions = activePlaybook ? wb.versions.filter((v) => v.playbook_id === activePlaybook.id) : [];
  const visiblePlaybooks = wb.playbooks
    .filter((p) => filter === "all" || (filter === "fixed" ? p.status === "fixed" : p.status !== "fixed"))
    .slice()
    .sort((a, b) => sortBy === "title" ? a.title.localeCompare(b.title, "zh") : b.created_at.localeCompare(a.created_at));
  const showDrafts = draftsOpen ?? wb.playbooks.length === 0;

  const rollbackVersion = async (version: number, oldSteps: WorkflowStep[]) => {
    if (!activePlaybook) return;
    try {
      await mut.mutateAsync({ data: { id: activePlaybook.id, revision: activePlaybook.revision, title: activePlaybook.title, steps: oldSteps, note: "退回旧版本", rollback: version } });
      await wb.refresh(); setEditing(null);
      toast.success("已退回这一版，状态回到“试跑中”");
    } catch (e) { toast.error(e instanceof Error ? e.message : "退回失败"); }
  };

  if (editing) {
    return (
      <div className="mx-auto max-w-6xl px-4 pb-4 pt-1 md:px-6">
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
        />
        {wb.userId && (
          <ChatSide open={chatOpen} onOpenChange={setChatOpen} title="和 AI 商量 SOP">
            <SopChat onClose={() => setChatOpen(false)} onOpen={() => setChatOpen(true)} initialPlaybookId={activePlaybook?.id ?? null} />
          </ChatSide>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl px-5 pb-12 pt-5 md:px-8">
      <PageHeader icon={BookOpen} title="业务 SOP" hint="一册一套标准做法：点开画册卡片逐步审定、试跑顺了再固化。">
        {wb.userId && !chatOpen && <Button variant="outline" size="sm" data-testid="sop-chat-open" onClick={() => setChatOpen(true)}><Sparkles className="size-4" />和 AI 商量 SOP</Button>}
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
      {wb.userId && <TuningCard target="sop" />}
      {!wb.userId && <p className="mt-4 text-sm"><button type="button" onClick={() => wb.askLogin("登录后可以保存自己的 SOP 和版本")} className="text-primary hover:underline">登录</button>后可以保存自己的 SOP 和版本。</p>}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5 border-b border-border pb-3">
        <div className="flex items-center gap-1 rounded-xl border border-border bg-muted/50 p-1 text-xs" role="tablist" aria-label="视图切换">
          <button type="button" role="tab" aria-selected={view === "gallery"} onClick={() => setView("gallery")} className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition-colors ${view === "gallery" ? "bg-card text-primary shadow-xs" : "text-muted-foreground hover:text-foreground"}`}><LayoutGrid className="size-3.5" />画册</button>
          <button type="button" role="tab" aria-selected={view === "table"} onClick={() => setView("table")} className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition-colors ${view === "table" ? "bg-card text-primary shadow-xs" : "text-muted-foreground hover:text-foreground"}`}><Table2 className="size-3.5" />表格</button>
        </div>
        {wb.playbooks.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="inline-flex rounded-lg border border-border bg-card p-0.5" role="group" aria-label="按状态筛选">
              {([["all", "全部"], ["fixed", "已固化"], ["trial", "试跑中"]] as const).map(([k, label]) => (
                <button key={k} type="button" onClick={() => setFilter(k)} className={`rounded-md px-2.5 py-1 transition-colors ${filter === k ? "bg-primary-soft font-medium text-primary" : "text-muted-foreground hover:text-foreground"}`}>{label}</button>
              ))}
            </div>
            <button type="button" onClick={() => setSortBy((s) => s === "recent" ? "title" : "recent")} className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5 text-muted-foreground hover:text-foreground">
              <ArrowDownUp className="size-3.5" />{sortBy === "recent" ? "最近更新" : "按名称"}
            </button>
          </div>
        )}
        {wb.userId && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm"><Plus className="size-4" />新建 SOP<ChevronDown className="size-3.5 opacity-75" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setShowCreateBox(true)}><Sparkles className="size-4 text-primary" />粘贴做法，AI 拆步骤</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openNew("", [newStep()], "")}><PenLine className="size-4" />自己从头写</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {wb.userId && showCreateBox && (
        <section className="mt-3 rounded-2xl border border-primary/40 bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">粘贴做法，让 AI 拆成步骤草稿</h2>
            <span className="text-xs text-muted-foreground">也可以直接在上面的对话框让 AI 起草</span>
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
        <h2 className="text-base font-semibold">我的 SOP{wb.playbooks.length > 0 ? `（${visiblePlaybooks.length}）` : ""}</h2>
        {wb.playbooks.length > 0 && <span className="text-xs text-muted-foreground">点击任意画册卡片展开编辑</span>}
      </div>
      {visiblePlaybooks.length === 0 ? (
        <div className="mt-3 rounded-2xl border border-dashed border-border bg-card/60 p-5 text-sm text-muted-foreground">
          {wb.playbooks.length === 0
            ? "你还没有保存过自己的 SOP。可以在上面的对话框让 AI 帮你起草一套，或者点下方任意参考草稿卡片复制来审定。"
            : "当前筛选条件下没有 SOP。"}
        </div>
      ) : view === "gallery" ? (
        <SopGalleryGrid playbooks={visiblePlaybooks} states={states} stepsOf={stepsOf} onOpen={openExisting} onFix={(id) => void fix(id)} onDelete={removeSop} fixing={mut.isPending} />
      ) : (
        <SopTableView playbooks={visiblePlaybooks} states={states} stepsOf={stepsOf} onOpen={openExisting} onFix={(id) => void fix(id)} onDelete={removeSop} fixing={mut.isPending} />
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
      {wb.userId && (
        <ChatSide open={chatOpen} onOpenChange={setChatOpen} title="和 AI 商量 SOP">
          <SopChat onClose={() => setChatOpen(false)} onOpen={() => setChatOpen(true)} />
        </ChatSide>
      )}
    </div>
  );
}
