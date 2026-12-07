import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, BookOpen, Check, FileOutput, FolderPlus, Hand, HelpCircle, Loader2, Pencil, ShieldAlert, UserCheck, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CategoryPicker } from "@/components/workbench/CategoryPicker";
import { MaterialPicker } from "@/components/workbench/MaterialPicker";
import { SopFlow } from "@/components/workbench/SopFlow";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import type { ImageRef, TaskState } from "@/lib/workbench-engine";
import { materialName, materialPath, useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/tasks/$id/confirm")({
  head: () => ({
    meta: [
      { title: "确认 AI 的理解 · 线索 AI" },
      { name: "description", content: "看看 AI 理解得对不对，确认后开始执行。" },
      { property: "og:title", content: "确认 AI 的理解 · 线索 AI" },
      { property: "og:description", content: "看看 AI 理解得对不对，确认后开始执行。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ConfirmPage,
});

function ConfirmPage() {
  const { id } = Route.useParams();
  const wb = useWorkbench();
  const navigate = useNavigate();
  const t = wb.task;
  const [extra, setExtra] = useState("");
  const [extraMats, setExtraMats] = useState<string[]>([]);
  const [extraImgs, setExtraImgs] = useState<ImageRef[]>([]);

  if (!wb.hasTask) {
    return (
      <div className="mx-auto max-w-xl px-8 py-24 text-center">
        <p className="text-muted-foreground">没找到这件事。</p>
        <Button asChild className="mt-4"><Link to="/">回首页说一件事</Link></Button>
      </div>
    );
  }
  const u = t.understanding;
  const locked = t.status !== "confirming";
  const selectedMaterials = wb.materials.filter((m) => t.materialIds.includes(m.id));
  const editable = !locked && !t.sample && !wb.demoMode;
  const sopReady = t.sample || (!!t.playbookId && !t.sopDirty);
  const usedIn = (mid: string) => t.steps.flatMap((s, i) => ((t.stepMaterials[s.id] ?? []).includes(mid) ? [i + 1] : []));
  const supplement = async () => {
    if (await wb.act({
      type: "supplement", value: extra.trim(),
      ...(extraMats.length ? { materialIds: extraMats } : {}),
      ...(extraImgs.length ? { images: extraImgs } : {}),
    })) { setExtra(""); setExtraMats([]); setExtraImgs([]); }
  };

  return (
    <div className="mx-auto max-w-3xl px-5 pb-24 pt-6 md:px-8">
      <Link to="/tasks" className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-primary hover:text-primary"><ArrowLeft className="size-4" />任务清单</Link>
      <p className="text-sm text-muted-foreground">第 1 步 · 先对齐，再动手{t.sample && " · 示例演示，不调用 AI"}</p>
      <h1 className="mt-1 text-3xl font-semibold tracking-tight">我是这样理解的，你看对不对</h1>

      <div className="mt-6 rounded-xl bg-muted p-4 text-sm">
        <p className="text-xs text-muted-foreground">你说的</p>
        <p className="mt-1 whitespace-pre-wrap leading-relaxed">{wb.mask(t.input)}</p>
        {t.answer && <p className="mt-3 border-t border-border pt-3"><span className="text-xs text-muted-foreground">你的补充：</span>{wb.mask(t.answer)}</p>}
      </div>

      {!u.ready ? (
        <div className="mt-8 rounded-2xl border border-border bg-card p-6" role="status">
          {t.error ? (
            <>
              <p className="font-medium">AI 这次没有理解成功</p>
              <p className="mt-1 text-sm text-muted-foreground">{t.error}</p>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button disabled={wb.busy} onClick={() => void wb.act({ type: "reunderstand" })}>再试一次</Button>
                {t.error.includes("设置 → 模型") && <Button asChild variant="outline"><Link to="/settings">去设置 → 模型</Link></Button>}
              </div>
            </>
          ) : wb.ai.active || t.sample ? (
            <p className="flex items-center gap-2"><Loader2 className="size-4 animate-spin text-primary" />{wb.ai.status || "正在理解你说的话…"}</p>
          ) : !wb.userId ? (
            <p className="text-sm text-muted-foreground"><button type="button" onClick={() => wb.askLogin("登录后 AI 才能理解并处理这件事")} className="text-primary hover:underline">登录</button>后 AI 才能理解并处理这件事。</p>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">AI 还没有给出理解。如果你在别的页面已经开始，稍等后刷新；否则可以让它重新开始。</p>
              <Button className="mt-4" variant="outline" disabled={wb.busy} onClick={() => void wb.act({ type: "reunderstand" })}>让 AI 开始理解</Button>
            </>
          )}
        </div>
      ) : (
        <>
          {u.question && !locked && (
            <div id="confirm-question" className="mt-6 scroll-mt-16 rounded-2xl border-2 border-attention/50 bg-attention-soft p-5">
              <div className="flex items-start gap-3">
                <HelpCircle className="mt-0.5 size-5 shrink-0 text-attention-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">还差一件事要问你：{wb.mask(u.question)}</p>
                  {u.questionWhy && <p className="mt-1 text-sm text-attention-foreground">{wb.mask(u.questionWhy)}</p>}
                  <div className="mt-3 flex flex-wrap gap-2">
                    {u.options.map((o) => (
                      <button key={o} disabled={wb.busy} onClick={() => void wb.act({ type: "answer", value: o })}
                        className={`rounded-full border px-3.5 py-1.5 text-sm transition-colors ${t.answer === o ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:border-primary"}`}>
                        {t.answer === o && <Check className="mr-1 inline size-3.5" />}{wb.mask(o)}
                      </button>
                    ))}
                  </div>
                  {!t.sample && <p className="mt-3 text-xs text-attention-foreground">都不合适？在页面下方“还有要补充或纠正的”里用自己的话回答。</p>}
                </div>
              </div>
            </div>
          )}

          <div className="mt-6 space-y-6">
            <div className="space-y-4 rounded-2xl border border-border bg-card/60 p-4 md:p-5">
              <EditableBlock label="我理解你想" edited={t.edited.includes("goal")} value={wb.mask(u.goal)} locked={locked || wb.demoMode} onSave={(v) => void wb.act({ type: "understanding", patch: { goal: v } })} />
              <div className="grid gap-4 border-t border-border/70 pt-4 sm:grid-cols-2">
                <EditableList label="我已经掌握的资料" edited={t.edited.includes("materials")} items={u.materials.map(wb.mask)} locked={locked || wb.demoMode} onSave={(v) => void wb.act({ type: "understanding", patch: { materials: v } })} />
                <EditableList label="最后准备交给你" edited={t.edited.includes("deliverables")} items={u.deliverables.map(wb.mask)} locked={locked || wb.demoMode} onSave={(v) => void wb.act({ type: "understanding", patch: { deliverables: v } })} />
              </div>
            </div>
            <section id="confirm-sop" aria-label="这件事的 SOP" className="scroll-mt-16">
              <h2 className="mb-2 flex items-center gap-1.5 text-sm font-medium text-primary"><BookOpen className="size-4" />先定 SOP：这件事按哪套流程做</h2>
              {t.sample ? <p className="mb-3 text-xs text-muted-foreground">{u.basis}</p> : <SopCard t={t} id={id} locked={locked} />}
              {editable
                ? <ol className="space-y-2" aria-label="SOP 步骤">{t.steps.map((s, i) => <StepCard key={s.id} t={t} index={i} stepId={s.id} id={id} />)}</ol>
                : <SopFlow steps={t.steps} />}
            </section>
            {!t.sample && (
              <section>
                <h2 className="mb-1 text-sm font-medium text-primary">要用的资料（汇总）</h2>
                {wb.materials.length === 0 && locked ? (
                  <p className="text-sm text-muted-foreground">知识库里还没有内容，AI 只能依据你上面说的话来做。<Link to="/materials" className="text-primary">去补充知识库</Link></p>
                ) : (
                  <>
                    <p className="mb-2 text-xs text-muted-foreground">上面各步选的资料都汇总在这里；标着“每一步”的是整件事通用的。</p>
                    <ul className="mb-2 divide-y divide-border rounded-xl border border-border bg-card text-sm">
                      {selectedMaterials.map((m) => { const steps = usedIn(m.id); return (
                        <li key={m.id} className="flex items-center gap-2 px-3 py-2">
                          <span className="min-w-0 flex-1"><span className="block truncate">{materialName(m, wb.demoMode)}</span><span className="block truncate text-xs text-muted-foreground">知识库 / {materialPath(m)}</span></span>
                          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{steps.length ? `第 ${steps.join("、")} 步` : "每一步"}</span>
                          {!locked && <button type="button" aria-label={`移除 ${materialName(m, wb.demoMode)}`} disabled={wb.busy} onClick={() => void wb.act({ type: "materials", ids: t.materialIds.filter((x) => x !== m.id) })} className="shrink-0 rounded-md p-1 text-muted-foreground hover:text-destructive"><X className="size-3.5" /></button>}
                        </li>
                      ); })}
                      {!selectedMaterials.length && <li className="px-3 py-2 text-muted-foreground">还没有选资料，AI 只会依据你说的话来做。</li>}
                    </ul>
                    {!locked && <MaterialPicker hideChosen label="再加一份通用资料" selected={t.materialIds} disabled={wb.busy} onAdd={(ids) => wb.act({ type: "materials", ids: [...new Set([...t.materialIds, ...ids])] })} />}
                  </>
                )}
              </section>
            )}
            {!locked && !t.sample && (
              <section>
                <h2 className="mb-2 text-sm font-medium text-primary">还有要补充或纠正的吗</h2>
                <SupplementComposer
                  label="补充或纠正"
                  placeholder="例如：重点放在抖音，不用写小红书；也可以直接引用知识库或附图片。"
                  value={extra} onChange={setExtra}
                  materialIds={extraMats} onMaterialIds={setExtraMats}
                  images={extraImgs} onImages={setExtraImgs}
                  disabled={wb.busy} maxLength={5000}
                />
                <Button className="mt-2" size="sm" variant="outline" disabled={(!extra.trim() && !extraMats.length && !extraImgs.length) || wb.busy} onClick={() => void supplement()}>按我的补充重新理解</Button>
              </section>
            )}
          </div>
        </>
      )}

      <div className="sticky bottom-0 mt-10 flex flex-col items-stretch justify-between gap-3 border-t border-border bg-background/95 py-4 backdrop-blur sm:flex-row sm:items-center">
        <p className="text-sm text-muted-foreground">
          {locked ? "已确认，AI 正在按这个理解工作。" : !u.ready ? "AI 讲清理解后，你确认了才会开始。" : u.question && !t.answer ? "先回答上面的问题，再开始。" : !sopReady ? "先在上面把步骤定成你的 SOP，再开始产出。" : "都没问题就可以开始了。对外发布、联系客户、花钱之前一定会再问你。"}
        </p>
        <div className="flex shrink-0 items-center justify-end gap-2">
          {!locked && u.ready && u.question && !t.answer && (
            <Button type="button" variant="outline" size="sm" onClick={() => document.getElementById("confirm-question")?.scrollIntoView({ behavior: "smooth", block: "center" })} data-testid="jump-to-blocker">去回答问题</Button>
          )}
          {!locked && u.ready && (!u.question || !!t.answer) && !sopReady && (
            <Button type="button" variant="outline" size="sm" onClick={() => document.getElementById("confirm-sop")?.scrollIntoView({ behavior: "smooth", block: "start" })} data-testid="jump-to-blocker">去定 SOP</Button>
          )}
          {locked ? (
            <Button asChild><Link to="/tasks/$id" params={{ id }} onClick={() => wb.showPanel("process")}>去看进展</Link></Button>
          ) : (
            <Button disabled={!u.ready || (!!u.question && !t.answer) || !sopReady || wb.busy} onClick={async () => { if (await wb.act({ type: "start" })) await navigate({ to: "/tasks/$id", params: { id } }); }}>确认，开始做</Button>
          )}
        </div>
      </div>
    </div>
  );
}

const Mine = () => <span className="rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">你改的</span>;
function Header({ label, locked, editing, edited, onEdit }: { label: string; locked: boolean; editing: boolean; edited?: boolean; onEdit: () => void }) {
  return (
    <div className="mb-2 flex items-center justify-between">
      <h2 className="flex items-center gap-2 text-sm font-medium text-primary">{label}{edited && <Mine />}</h2>
      {!locked && !editing && <button onClick={onEdit} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-primary"><Pencil className="size-3" />修改</button>}
    </div>
  );
}

function EditableBlock({ label, value, locked, edited = false, onSave }: { label: string; value: string; locked: boolean; edited?: boolean; onSave: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  return (
    <section>
      <Header label={label} locked={locked} editing={editing} edited={edited} onEdit={() => { setDraft(value); setEditing(true); }} />
      {editing ? (
        <div>
          <Textarea aria-label={label} value={draft} onChange={(e) => setDraft(e.target.value)} className="min-h-20" />
          <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => { onSave(draft); setEditing(false); }}>保存</Button><Button size="sm" variant="ghost" onClick={() => setEditing(false)}>取消</Button></div>
        </div>
      ) : <p className="text-lg leading-relaxed">{value}</p>}
    </section>
  );
}

function EditableList({ label, items, locked, edited = false, onSave }: { label: string; items: string[]; locked: boolean; edited?: boolean; onSave: (v: string[]) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(items.join("\n"));
  return (
    <section>
      <Header label={label} locked={locked} editing={editing} edited={edited} onEdit={() => { setDraft(items.join("\n")); setEditing(true); }} />
      {editing ? (
        <div>
          <Textarea aria-label={label} value={draft} onChange={(e) => setDraft(e.target.value)} className="min-h-28" />
          <p className="mt-1 text-xs text-muted-foreground">每行一条</p>
          <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => { onSave(draft.split("\n").map((x) => x.trim()).filter(Boolean)); setEditing(false); }}>保存</Button><Button size="sm" variant="ghost" onClick={() => setEditing(false)}>取消</Button></div>
        </div>
      ) : items.length ? (
        <ul className="space-y-1.5">{items.map((it, i) => <li key={`${i}-${it}`} className="flex gap-3"><span className="w-5 shrink-0 text-muted-foreground">·</span><span>{it}</span></li>)}</ul>
      ) : <p className="text-sm text-muted-foreground">暂无。</p>}
    </section>
  );
}

const NEED: Record<string, string> = { business: "我的业务", client: "客户资料", knowledge: "知识库文件" };
const RISK: Record<string, string> = { publish: "对外发布", contact: "联系客户", spend: "花钱" };

// 引用的是哪套 SOP；没有就在这里把新拟的步骤定成一套，定好才能开始产出。
function SopCard({ t, id, locked }: { t: TaskState; id: string; locked: boolean }) {
  const wb = useWorkbench();
  const own = wb.playbooks.find((p) => p.id === t.playbookId);
  const [name, setName] = useState(t.playbookTitle || wb.tasks.find((x) => x.id === id)?.title || "");
  const [similar, setSimilar] = useState<{ id: string; title: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const run = async (o: Parameters<typeof wb.adoptSop>[0]) => { setSaving(true); const r = await wb.adoptSop(o); setSaving(false); setSimilar(r.similar); return r.ok; };
  const off = saving || wb.busy || wb.demoMode;

  if (t.playbookId && !t.sopDirty) return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-success/40 bg-success-soft px-4 py-3 text-sm" data-testid="sop-card">
      <Check className="size-4 shrink-0 text-success" />
      <span className="min-w-0 flex-1"><span className="font-medium">引用你的 SOP「{t.playbookTitle}」</span> · 第 {t.playbookVersion} 版 · {own?.status === "fixed" ? "已固化" : "试跑中"}{t.sopWhy && <span className="block text-xs text-muted-foreground">{wb.mask(t.sopWhy)}</span>}</span>
      <Link to="/playbooks" onClick={() => wb.setReturnTo({ taskId: id, label: wb.tasks.find((x) => x.id === id)?.title ?? "这件事", confirm: !locked })} className="shrink-0 text-xs text-primary">去业务 SOP 里微调</Link>
    </div>
  );
  if (locked) return <p className="mb-3 text-xs text-muted-foreground">{t.understanding.basis}</p>;
  if (t.playbookId) return (
    <div className="mb-3 rounded-xl border-2 border-attention/50 bg-attention-soft p-4 text-sm" data-testid="sop-card">
      <p className="font-medium">在你的 SOP「{t.playbookTitle}」上有改动，还没存</p>
      <p className="mt-1 text-xs text-attention-foreground">{wb.mask(t.sopWhy) || "你调整了下面的步骤。"} 不另建一套，存成它的新一版；存好后这套 SOP 回到“试跑中”。</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" disabled={off} onClick={() => void run({ mode: "version" })}>{saving ? "正在保存…" : `存为「${t.playbookTitle}」的新一版`}</Button>
        <Button size="sm" variant="outline" className="bg-card" disabled={off} onClick={() => void run({ mode: "original" })}>还是按原来的步骤</Button>
      </div>
    </div>
  );
  return (
    <div className="mb-3 rounded-xl border-2 border-attention/50 bg-attention-soft p-4 text-sm" data-testid="sop-card">
      <p className="font-medium">{t.sopSource === "reference" ? `这是参考草稿「${t.playbookTitle}」，还没经你审定` : "这件事还没有 SOP，先一起定一套"}</p>
      <p className="mt-1 text-xs text-attention-foreground">{wb.mask(t.sopWhy)}{t.sopWhy ? " " : ""}下面是 AI 拟的初步方案：逐步核对、微调，没问题就存成你自己的 SOP，然后才开始产出。这件事会是它的第一次试跑。</p>
      {similar.length > 0 ? (
        <div className="mt-3 rounded-lg bg-card p-3 text-foreground">
          <p className="font-medium">你已经有差不多的一套了，要并进去吗？</p>
          <p className="mt-0.5 text-xs text-muted-foreground">同一类事只留一套 SOP，以后改起来才不会乱。</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {similar.map((x) => <Button key={x.id} size="sm" disabled={off} onClick={() => void run({ mode: "version", targetId: x.id })}>并入「{x.title}」，存成它的新一版</Button>)}
            <Button size="sm" variant="outline" disabled={off} onClick={() => void run({ mode: "new", title: name.trim(), force: true })}>确实是另一类事，新建</Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input aria-label="SOP 名称" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="给这套 SOP 起个名字" className="h-9 min-w-0 flex-1 bg-card" />
          <Button size="sm" disabled={off || !name.trim()} onClick={() => void run({ mode: "new", title: name.trim() })}>{saving ? "正在保存…" : "核对无误，存为我的 SOP"}</Button>
        </div>
      )}
    </div>
  );
}

// 一步一张卡：用什么资料、开始前要你补什么、AI 做什么、交出什么、存到哪。每一处都能直接改。
function StepCard({ t, index, stepId, id }: { t: TaskState; index: number; stepId: string; id: string }) {
  const wb = useWorkbench();
  const s = t.steps.find((x) => x.id === stepId);
  const [editing, setEditing] = useState(false);
  const [d, setD] = useState({ title: "", detail: "", ask: "", outputName: "" });
  if (!s) return null;
  const risky = s.kind !== "work";
  const picked = t.stepMaterials[s.id] ?? [];
  const missing = !!s.outputPath && !wb.kbPaths.includes(s.outputPath);
  const patch = (p: { title?: string; detail?: string; ask?: string; requiresConfirmation?: boolean; pauseOnQuestion?: boolean; outputName?: string; outputPath?: string }) => wb.act({ type: "step", stepId: s.id, patch: p });
  const goBuild = () => wb.setReturnTo({ taskId: id, label: `${wb.tasks.find((x) => x.id === id)?.title ?? "这件事"} · 第 ${index + 1} 步`, confirm: true });
  return (
    <li className="rounded-2xl border border-border bg-card p-4 text-sm" data-testid={`step-${index + 1}`}>
      <div className="flex items-start gap-3">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary">{index + 1}</span>
        <div className="min-w-0 flex-1">
          {editing ? (
            <div className="space-y-2">
              <Input aria-label="步骤名称" value={d.title} maxLength={120} onChange={(e) => setD({ ...d, title: e.target.value })} />
              <Textarea aria-label="这一步具体做什么" value={d.detail} maxLength={2000} onChange={(e) => setD({ ...d, detail: e.target.value })} className="min-h-24" />
              {!risky && <Input aria-label="开始前要你补充什么" value={d.ask} maxLength={500} onChange={(e) => setD({ ...d, ask: e.target.value })} placeholder="开始这一步前要你补充什么（不需要就留空）" />}
              {!risky && <Input aria-label="产出物名称" value={d.outputName} maxLength={120} onChange={(e) => setD({ ...d, outputName: e.target.value })} placeholder="交出的东西叫什么，例如：获客卡点分析" />}
              <div className="flex gap-2"><Button size="sm" disabled={!d.title.trim() || wb.busy} onClick={async () => { if (await patch({ title: d.title.trim(), detail: d.detail, ask: d.ask.trim(), outputName: d.outputName.trim() })) setEditing(false); }}>保存这一步</Button><Button size="sm" variant="ghost" onClick={() => setEditing(false)}>取消</Button></div>
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2">
                <p className="font-medium">{s.title} {t.edited.includes(`step:${s.id}`) && <Mine />}</p>
                <button type="button" onClick={() => { setD({ title: s.title, detail: s.detail, ask: s.ask, outputName: s.outputName }); setEditing(true); }} className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-primary"><Pencil className="size-3" />微调</button>
              </div>
              {risky && <p className="mt-0.5 flex items-center gap-1.5 text-xs text-attention-foreground"><ShieldAlert className="size-3.5" />{RISK[s.kind] ?? s.kind}，只能你本人确认</p>}
              {s.detail && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{s.detail}</p>}
            </>
          )}
          {!editing && !risky && (
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <div className="rounded-xl bg-muted p-3">
                <p className="mb-1.5 text-xs text-muted-foreground">用到的资料{s.needs.length > 0 && `（这类步骤需要：${s.needs.map((n) => NEED[n] ?? n).join("、")}）`}</p>
                <MaterialPicker label={picked.length ? "换一换" : "选知识库里的文件"} upload={false} selected={picked} disabled={wb.busy} onAdd={(ids) => wb.act({ type: "stepMaterials", stepId: s.id, ids: [...new Set([...picked, ...ids])] })} onRemove={(mid) => wb.act({ type: "stepMaterials", stepId: s.id, ids: picked.filter((x) => x !== mid) })} />
                {s.ask.trim() && <p className="mt-2 flex gap-1.5 rounded-md bg-attention-soft p-1.5 text-xs text-attention-foreground"><Hand className="mt-0.5 size-3.5 shrink-0" /><span>开始前你要补充：{s.ask}</span></p>}
              </div>
              <div className="rounded-xl bg-muted p-3">
                <p className="mb-1.5 text-xs text-muted-foreground">交出什么、存到哪</p>
                <p className="mb-1.5 flex items-center gap-1.5"><FileOutput className="size-3.5 shrink-0 text-muted-foreground" /><span className="truncate">{s.outputName || <span className="text-attention-foreground">还没起名字，点“微调”填一个</span>}</span><span className="shrink-0 text-xs text-muted-foreground">· {s.output}</span></p>
                <CategoryPicker value={s.outputPath} disabled={wb.busy} onPick={(path) => patch({ outputPath: path })} />
                {missing && (
                  <div className="mt-2 rounded-md bg-attention-soft p-2 text-xs text-attention-foreground">
                    <p>知识库里还没有「{s.outputPath}」这个位置。</p>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      <button type="button" disabled={wb.busy} onClick={() => void wb.addFolder(s.outputPath)} className="inline-flex items-center gap-1 rounded-full bg-card px-2 py-1 font-medium text-foreground hover:text-primary"><FolderPlus className="size-3" />就建在这里</button>
                      <Link to="/materials" onClick={goBuild} className="inline-flex items-center gap-1 rounded-full bg-card px-2 py-1 font-medium text-foreground hover:text-primary">去知识库让 AI 来建</Link>
                    </div>
                  </div>
                )}
                {!s.outputPath && <p className="mt-2 text-xs text-attention-foreground">还没定存到哪，选一个位置。</p>}
              </div>
            </div>
          )}
          {!editing && !risky && (
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground"><input type="checkbox" checked={s.requiresConfirmation} disabled={wb.busy} onChange={(e) => void patch({ requiresConfirmation: e.target.checked })} className="size-3.5 accent-primary" /><UserCheck className="size-3.5" />做完停下来，等我确认或微调后再往下</label>
              {!s.requiresConfirmation && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground"><input type="checkbox" checked={s.pauseOnQuestion} disabled={wb.busy} onChange={(e) => void patch({ pauseOnQuestion: e.target.checked })} className="size-3.5 accent-primary" /><HelpCircle className="size-3.5" />这一步有疑问必须当场停</label>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}
