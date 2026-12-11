import { TuningCard } from "@/components/workbench/TuningCard";
import { KnowledgeChat } from "@/components/workbench/KnowledgeChat";
import { ChatBubbleTrigger, ChatSide, useChatOpen } from "@/components/workbench/ChatPanel";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Brain, FolderOpen, FolderTree, History, Library, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { KnowledgeTree, WorkspaceCard } from "@/components/workbench/KnowledgeBase";
import { KnowledgeBackupCard } from "@/components/workbench/KnowledgeBackupCard";
import { MemoryVault } from "@/components/workbench/MemoryVault";
import { WorkbenchAuditBanner } from "@/components/workbench/WorkbenchAuditCard";
import { PageHeader } from "@/components/workbench/bits";
import { MaterialTools } from "@/components/workbench/PageTools";
import { PREVIEW_MEMORIES } from "@/lib/mock/memory-preview";
import { memoriesForVault } from "@/lib/tuning";
import { useIsReplayReadOnly } from "@/components/workbench/ReplayWorkbenchProvider";
import { useWorkbench, type Material, type MaterialDraft } from "@/lib/workbench-store";

export const Route = createFileRoute("/materials")({
  validateSearch: (search: Record<string, unknown>): { tab?: "memory" | "files"; sop?: string; panel?: "folders" | "backup" } => {
    const out: { tab?: "memory" | "files"; sop?: string; panel?: "folders" | "backup" } = {};
    if (search["tab"] === "memory" || search["tab"] === "files") out.tab = search["tab"];
    if (typeof search["sop"] === "string" && search["sop"]) out.sop = search["sop"];
    if (search["panel"] === "folders" || search["panel"] === "backup") out.panel = search["panel"];
    return out;
  },
  head: () => ({
    meta: [
      { title: "知识库 · 线索 AI" },
      { name: "description", content: "你的业务介绍、客户资料和本地工作区里的文件。整理一次，以后每件事 AI 都会自己取用。" },
      { property: "og:title", content: "知识库 · 线索 AI" },
      { property: "og:description", content: "你的业务介绍、客户资料和本地工作区里的文件。整理一次，以后每件事 AI 都会自己取用。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: MaterialsPage,
});

const CATEGORIES = ["产品", "客户常见顾虑", "案例", "其他"];
const blank = (kind: "business" | "client"): MaterialDraft => ({ kind, category: kind === "business" ? "产品" : "", title: "", content: "", alias: "", real_name: "" });

function MaterialsPage() {
  const search = Route.useSearch();
  return <MaterialsPageContent searchOverride={search} />;
}

export function MaterialsPageContent({ searchOverride }: { searchOverride?: ReturnType<typeof Route.useSearch> } = {}) {
  const isReplayReadOnly = useIsReplayReadOnly();
  const wb = useWorkbench();
  const routeSearch = searchOverride ?? {};
  const navigate = useNavigate();
  const [localSearch, setLocalSearch] = useState<{ tab?: "memory" | "files"; sop?: string; panel?: "folders" | "backup" }>(() => routeSearch);
  const search = isReplayReadOnly ? localSearch : routeSearch;
  const [draft, setDraft] = useState<MaterialDraft | null>(null);
  const activeTab: "files" | "memory" = search.tab ?? (wb.userId ? "files" : "memory");
  const [livePending, setLivePending] = useState<number | null>(null);
  const [chatOpen, setChatOpen] = useChatOpen(true);
  const pendingCount = wb.userId
    ? memoriesForVault(wb.memories).filter((m) => m.status === "pending").length
    : (livePending ?? memoriesForVault(PREVIEW_MEMORIES).filter((m) => m.status === "pending").length);
  const openConflicts = wb.userId ? wb.kb.conflicts.filter((c) => c.status === "open").length : 0;
  const setTab = (tab: "files" | "memory") => {
    const next: { tab: "memory" | "files"; sop?: string; panel?: "folders" | "backup" } = { tab };
    if (tab === "memory" && search.sop) next.sop = search.sop;
    if (search.panel) next.panel = search.panel;
    if (isReplayReadOnly) { setLocalSearch(next); return; }
    void navigate({ to: "/materials", search: next, replace: true });
  };
  const togglePanel = (target: "folders" | "backup") => {
    const next: { tab?: "memory" | "files"; sop?: string; panel?: "folders" | "backup" } = {};
    if (search.tab) next.tab = search.tab;
    if (search.sop) next.sop = search.sop;
    if (search.panel !== target) next.panel = target;
    if (isReplayReadOnly) { setLocalSearch(next); return; }
    void navigate({ to: "/materials", search: next, replace: true });
  };
  const edit = (m: Material) => { setDraft({ id: m.id, kind: m.kind === "client" ? "client" : "business", category: m.category, title: m.title, content: m.content, alias: m.alias, real_name: m.real_name, expectedUpdatedAt: m.updated_at }); window.scrollTo({ top: 0 }); };

  // 右侧对话栏：宽屏贴顶到底挂进 AppShell 第三列（可收起），窄屏从右边滑出。导航 + 内容 + 对话，最多三列。
  const canChat = !!wb.userId && !wb.demoMode && activeTab === "files";
  return (
    <div className="mx-auto max-w-4xl min-w-0 px-3.5 pb-24 pt-4 sm:px-5 sm:pt-6 md:px-8">
      <MaterialTools materials={wb.materials} />
      <PageHeader icon={Library} title="知识库" hint="资料与偏好记忆统一沉淀在这里，AI 只依据你确认过的内容做事。">
        {wb.userId && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant={search.panel === "folders" ? "secondary" : "outline"}
              size="sm"
              onClick={() => togglePanel("folders")}
              aria-expanded={search.panel === "folders"}
            >
              <FolderOpen className="size-4" />
              {wb.kb.roots.length ? `本地文件夹（${wb.kb.roots.length}）` : "本地文件夹"}
            </Button>
            <Button
              type="button"
              variant={search.panel === "backup" ? "secondary" : "outline"}
              size="sm"
              onClick={() => togglePanel("backup")}
              aria-expanded={search.panel === "backup"}
            >
              <ShieldCheck className="size-4" />
              备份与同步
            </Button>
            {!isReplayReadOnly && (
              <Button asChild variant="outline" size="sm" data-testid="materials-replay-link">
                <Link to="/replay" search={{ board: "materials" }}>
                  <History className="size-4" />
                  历史快照
                </Link>
              </Button>
            )}
          </div>
        )}
      </PageHeader>
      {wb.userId && search.panel === "folders" && <div className="mt-4"><WorkspaceCard /></div>}
      {wb.userId && search.panel === "backup" && <div className="mt-4"><KnowledgeBackupCard /></div>}
      {wb.userId && !isReplayReadOnly && <WorkbenchAuditBanner board="knowledge" />}
      <TuningCard target="knowledge" />

      <div className="mt-5 inline-flex max-w-full flex-wrap rounded-2xl border border-border bg-muted/60 p-1 text-sm" role="tablist" aria-label="知识库板块">
        <button type="button" role="tab" aria-selected={activeTab === "memory"} onClick={() => setTab("memory")} className={`inline-flex items-center gap-2 rounded-xl px-3 py-1.5 font-medium transition-colors sm:px-4 sm:py-2 ${activeTab === "memory" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}>
          <Brain className="size-4 text-primary" />
          <span>记忆与偏好</span>
          {pendingCount > 0 && <span className="rounded-full bg-attention-soft px-2 py-0.5 text-xs font-medium text-attention-foreground">{pendingCount} 待确认</span>}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === "files"} onClick={() => setTab("files")} className={`inline-flex items-center gap-2 rounded-xl px-3 py-1.5 font-medium transition-colors sm:px-4 sm:py-2 ${activeTab === "files" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}>
          <FolderTree className="size-4" />
          <span>资料与目录</span>
          {openConflicts > 0 && <span className="rounded-full bg-attention-soft px-2 py-0.5 text-xs font-medium text-attention-foreground">{openConflicts} 处冲突</span>}
        </button>
      </div>

      {activeTab === "memory" ? (
        <MemoryVault initialSopId={search.sop ?? ""} onPendingChange={setLivePending} conflicts={wb.userId ? wb.kb.conflicts.filter((c) => c.status === "open").length : 0} onConflicts={() => void navigate({ to: "/materials", search: { tab: "files" }, hash: "conflicts" })} />
      ) : !wb.userId ? (
        <p className="mt-6 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground"><button type="button" onClick={() => wb.askLogin("登录后可以连接本地文件夹并保存资料")} className="text-primary hover:underline">登录</button>后可以连接本地文件夹、保存你的业务介绍和客户资料；当前可先在左侧「记忆与偏好」体验交互预览。</p>
      ) : (
        <>
          {wb.materials.length === 0 && search.panel !== "folders" && search.panel !== "backup" && (
            <div className="mt-4" data-testid="empty-kb-import">
              <WorkspaceCard />
            </div>
          )}
          {draft && <Editor key={draft.id ?? `new-${draft.kind}`} draft={draft} onClose={() => setDraft(null)} />}
          <KnowledgeTree onEdit={edit} onAdd={(kind) => { setDraft(blank(kind)); window.scrollTo({ top: 0 }); }} />
        </>
      )}
      {canChat && (
        <ChatSide open={chatOpen} onOpenChange={setChatOpen} title="和 AI 说知识库">
          <KnowledgeChat onClose={() => setChatOpen(false)} onOpen={() => setChatOpen(true)} />
        </ChatSide>
      )}
      {canChat && !chatOpen && (
        <ChatBubbleTrigger testId="kb-chat-open" label="和线索 AI 说知识库" busy={wb.assistant.busy} onClick={() => setChatOpen(true)} />
      )}
    </div>
  );
}

function Editor({ draft, onClose }: { draft: MaterialDraft; onClose: () => void }) {
  const wb = useWorkbench();
  const [d, setD] = useState(draft);
  const [saving, setSaving] = useState(false);
  const client = d.kind === "client";
  const save = async () => { setSaving(true); const ok = await wb.saveMaterial({ ...d, title: d.title.trim(), alias: d.alias.trim(), real_name: d.real_name.trim() }); setSaving(false); if (ok) { toast.success("已保存"); onClose(); } };
  return (
    <section className="mt-6 rounded-2xl border-2 border-primary bg-card p-5">
      <h2 className="text-lg font-semibold">{d.id ? "修改资料" : client ? "添加一位客户" : "添加我的业务资料"}</h2>
      {!client && <label className="mt-4 block text-sm">类别<select aria-label="类别" className="mt-2 block w-full rounded-lg border border-input bg-card p-2" value={d.category} onChange={(e) => setD({ ...d, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>}
      <label className="mt-4 block text-sm">{client ? "怎么称呼这位客户" : "标题"}<Input className="mt-2" aria-label={client ? "客户称呼" : "标题"} value={d.title} maxLength={120} onChange={(e) => setD({ ...d, title: e.target.value })} placeholder={client ? "例如：王总，做社区团购" : "例如：我的主推产品"} /></label>
      {client && (
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">真实称呼（演示时要隐藏的名字）<Input className="mt-2" aria-label="真实称呼" value={d.real_name} maxLength={40} onChange={(e) => setD({ ...d, real_name: e.target.value })} placeholder="例如：王建国" /></label>
          <label className="block text-sm">演示代称<Input className="mt-2" aria-label="演示代称" value={d.alias} maxLength={40} onChange={(e) => setD({ ...d, alias: e.target.value })} placeholder="例如：客户 A" /></label>
        </div>
      )}
      <label className="mt-4 block text-sm">内容<Textarea className="mt-2 min-h-40" aria-label="资料内容" value={d.content} maxLength={40000} onChange={(e) => setD({ ...d, content: e.target.value })} placeholder={client ? "把他填的表、聊天记录或你的备注粘贴进来。" : "用自己的话写清楚就行。只写真实的情况。"} /></label>
      <div className="mt-4 flex gap-2">
        <Button disabled={saving || !d.title.trim() || !d.content.trim()} onClick={() => void save()}>{saving ? "正在保存…" : "保存"}</Button>
        <Button variant="ghost" onClick={onClose}>取消</Button>
      </div>
    </section>
  );
}
