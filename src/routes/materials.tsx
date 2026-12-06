import { createFileRoute, Link } from "@tanstack/react-router";
import { FolderOpen, Library } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { KnowledgeTree } from "@/components/workbench/KnowledgeBase";
import { PageHeader } from "@/components/workbench/bits";
import { MaterialTools } from "@/components/workbench/PageTools";
import { useWorkbench, type Material, type MaterialDraft } from "@/lib/workbench-store";

export const Route = createFileRoute("/materials")({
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
  const wb = useWorkbench();
  const [draft, setDraft] = useState<MaterialDraft | null>(null);
  const edit = (m: Material) => { setDraft({ id: m.id, kind: m.kind === "client" ? "client" : "business", category: m.category, title: m.title, content: m.content, alias: m.alias, real_name: m.real_name }); window.scrollTo({ top: 0 }); };

  return (
    <div className="mx-auto max-w-4xl px-5 pb-16 pt-6 md:px-8">
      <MaterialTools materials={wb.materials} />
      <PageHeader icon={Library} title="知识库" hint="AI 做事只依据这里有的资料，没有的不会替你编。">
        {wb.userId && <Button asChild variant="outline" size="sm"><Link to="/settings"><FolderOpen className="size-4" />{wb.kb.roots.length ? `本地：${wb.kb.roots.slice(0, 2).join("、")}${wb.kb.roots.length > 2 ? ` 等 ${wb.kb.roots.length} 个` : ""}` : "连接本地文件夹"}</Link></Button>}
      </PageHeader>
      {!wb.userId
        ? <p className="mt-8 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground"><Link to="/auth" className="text-primary">登录</Link>后可以连接本地文件夹、保存你的业务介绍和客户资料。</p>
        : <>
          {draft && <Editor key={draft.id ?? `new-${draft.kind}`} draft={draft} onClose={() => setDraft(null)} />}
          <KnowledgeTree onEdit={edit} onAdd={(kind) => { setDraft(blank(kind)); window.scrollTo({ top: 0 }); }} />
        </>}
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
