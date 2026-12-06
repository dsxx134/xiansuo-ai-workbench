import { createFileRoute, Link } from "@tanstack/react-router";
import { BookOpen, ListChecks, Lock, PenLine, Play } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "@/components/workbench/bits";
import { useServerFn } from "@tanstack/react-start";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { aiStream } from "@/lib/ai-stream";
import { BUILTIN_PLAYBOOKS } from "@/lib/builtin-playbooks";
import { changePlaybook } from "@/lib/workbench.functions";
import { SopFlow } from "@/components/workbench/SopFlow";
import { OUTPUT_KINDS, cleanRuns, normalizeSteps, stepSchema, type WorkflowStep } from "@/lib/workbench-engine";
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

const RISKY = ["publish", "contact", "spend"];
const KIND_TEXT: Record<WorkflowStep["kind"], string> = { work: "AI 来做", publish: "对外发布（只能你确认）", contact: "联系客户（只能你确认）", spend: "花钱（只能你确认）" };
const NEEDS = [["business", "我的业务"], ["client", "客户资料"], ["knowledge", "知识库文件"]] as const;
const STAGES = [
  ["起草", "把你现在怎么做的贴进来让 AI 拆步骤，或从一件做完的事、一份参考草稿开始。", PenLine],
  ["逐步审定", "一步一步看：做什么、用什么资料、开始前要你补充什么、做完要不要你确认。你说了算。", ListChecks],
  ["试跑", "用真实的事跑一遍。哪一步总要重做，就回来改那一步，存成新的一版再跑。", Play],
  ["固化", "同一版完整跑顺过，再由你点“固化”。之后同类的事都照这一版做。", Lock],
] as const;
const newStep = (): WorkflowStep => ({ id: crypto.randomUUID(), title: "新的一步", detail: "", kind: "work", requiresConfirmation: true, needs: [], output: "文档", ask: "", outputName: "", outputPath: "" });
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
  const states = wb.tasks.map(stateOf);

  const openNew = (t: string, s: WorkflowStep[], n: string, why = "") => { setEditing("new"); setTitle(t); setPurpose(why); setSteps(s); setNote(n); window.scrollTo({ top: 0 }); };
  const stepsOf = (id: string, version: number) => stepSchema.array().safeParse(wb.versions.find((x) => x.playbook_id === id && x.version === version)?.steps);
  const openExisting = (id: string) => {
    const p = wb.playbooks.find((x) => x.id === id); const parsed = p ? stepsOf(id, p.current_version) : undefined;
    if (!p || !parsed?.success) { toast.error("这套 SOP 读取失败"); return; }
    setEditing(id); setTitle(p.title); setPurpose(p.purpose); setSteps(parsed.data); setNote(""); window.scrollTo({ top: 0 });
  };
  const patch = (id: string, change: Partial<WorkflowStep>) => setSteps((a) => a.map((x) => (x.id === id ? { ...x, ...change } : x)));
  const move = (i: number, by: number) => setSteps((a) => { const b = [...a]; const x = b[i]; const y = b[i + by]; if (!x || !y) return a; b[i] = y; b[i + by] = x; return b; });
  const save = async () => {
    try {
      const p = wb.playbooks.find((x) => x.id === editing);
      await mut.mutateAsync({ data: { ...(p ? { id: p.id, revision: p.revision } : {}), title: title.trim(), purpose: purpose.trim(), steps: normalizeSteps(steps), note: note.trim() || (p ? "调整了步骤" : "新建，待试跑") } });
      await wb.refresh(); setEditing(null);
      toast.success(p ? "已存为新的一版，状态回到“试跑中”；只用于以后的新任务" : "已保存为“试跑中”，用一件真实的事跑一遍吧");
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有保存成功，修改仍保留"); }
  };
  const fix = async (id: string) => {
    const p = wb.playbooks.find((x) => x.id === id); const parsed = p ? stepsOf(id, p.current_version) : undefined;
    if (!p || !parsed?.success) return;
    try { await mut.mutateAsync({ data: { id: p.id, revision: p.revision, title: p.title, steps: parsed.data, note: "", fix: true } }); await wb.refresh(); toast.success("已固化。以后同类的事都照这一版做"); }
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

  return (
    <div className="mx-auto max-w-4xl px-5 pb-16 pt-6 md:px-8">
      <PageHeader icon={BookOpen} title="业务 SOP" hint="一类事的标准做法：你审定、试跑顺了，再固化。" />
      <ol className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="一套 SOP 是怎么定下来的">
        {STAGES.map(([name, text, Icon], i) => (
          <li key={name} title={text} className="relative flex items-center gap-2.5 rounded-2xl border border-border bg-card p-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><Icon className="size-4" /></span>
            <span className="min-w-0"><span className="block text-[11px] text-muted-foreground">第 {i + 1} 步</span><span className="block text-sm font-medium">{name}</span></span>
          </li>
        ))}
      </ol>
      {!wb.userId && <p className="mt-6 text-sm"><Link to="/auth" className="text-primary">登录</Link>后可以保存自己的 SOP 和版本。</p>}

      {wb.userId && !editing && (
        <section className="mt-6 rounded-2xl border border-border bg-card p-5">
          <h2 className="font-semibold">起草一套新的 SOP</h2>
          <p className="mt-1 text-sm text-muted-foreground">粘贴你平时的做法，AI 只拆成草稿，由你逐步审定。</p>
          <Textarea aria-label="粘贴流程" className="mt-3 min-h-28" value={flow} maxLength={20000} disabled={!!drafting} onChange={(e) => setFlow(e.target.value)} placeholder="例如：1. 先找 3 个对标账号，看他们最近的爆款 2. 挑出和我产品相关的选题……" />
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button disabled={!!drafting || flow.trim().length < 10} onClick={() => void draftFromFlow()}>{drafting ? "正在拆步骤…" : "让 AI 拆成步骤草稿"}</Button>
            <Button variant="outline" disabled={!!drafting} onClick={() => openNew("", [newStep()], "")}>自己从头写</Button>
            <span className="text-xs text-muted-foreground" role="status">{drafting || "拆步骤会用一次 AI 额度。"}</span>
          </div>
        </section>
      )}

      {editing && (
        <section className="mt-8 rounded-2xl border-2 border-primary bg-card p-5">
          <h2 className="text-xl font-semibold">{editing === "new" ? "第 2 步 · 逐步审定这份草稿" : "调整步骤（存为新的一版，重新试跑）"}</h2>
          <p className="mt-1 text-sm text-muted-foreground">每一步都请你过一遍。拿不准的先按你的直觉填，试跑后再改。</p>
          <label className="mt-5 block text-sm">SOP 名称<Input className="mt-2" aria-label="SOP 名称" value={title} maxLength={120} disabled={editing !== "new"} onChange={(e) => setTitle(e.target.value)} placeholder="例如：客户访谈" /></label>
          <label className="mt-4 block text-sm">什么情况下用它<Textarea className="mt-2 min-h-16" aria-label="适用情况" value={purpose} maxLength={500} onChange={(e) => setPurpose(e.target.value)} placeholder="例如：约到一位潜在客户见面之前，要准备提问和提纲的时候。AI 靠这句话判断一件事该不该用这套 SOP。" /></label>
          <div className="mt-5 space-y-4">
            {steps.map((s, i) => { const risky = RISKY.includes(s.kind); return (
              <div key={s.id} className="rounded-lg border border-border p-4">
                <div className="flex items-center justify-between gap-3 text-sm"><span className="font-medium">第 {i + 1} 步</span>
                  <span className="flex gap-3 text-xs text-muted-foreground">
                    <button disabled={i === 0} onClick={() => move(i, -1)} className="hover:text-primary disabled:opacity-40">上移</button>
                    <button disabled={i === steps.length - 1} onClick={() => move(i, 1)} className="hover:text-primary disabled:opacity-40">下移</button>
                    <button onClick={() => setSteps((a) => a.filter((x) => x.id !== s.id))} disabled={steps.length <= 1} className="hover:text-destructive disabled:opacity-40">移除</button>
                  </span>
                </div>
                <Input className="mt-2" aria-label={`第 ${i + 1} 步名称`} value={s.title} maxLength={120} onChange={(e) => patch(s.id, { title: e.target.value })} />
                <label className="mt-3 block text-sm">这一步具体做什么、交出什么（固定要求）<Textarea className="mt-2 min-h-20" aria-label={`第 ${i + 1} 步要求`} value={s.detail} maxLength={2000} onChange={(e) => patch(s.id, { detail: e.target.value })} placeholder="写得越具体，AI 每次做得越一致。" /></label>
                <label className="mt-3 block text-sm">开始这一步之前，要你本人补充什么（留空 = AI 直接做）<Input className="mt-2" aria-label={`第 ${i + 1} 步开始前要补充`} value={s.ask} maxLength={500} disabled={risky} onChange={(e) => patch(s.id, { ask: e.target.value })} placeholder="例如：这位客户最近一次沟通的聊天记录；这次主推哪个产品。" /></label>
                <div className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
                  <label>谁来做<select aria-label={`第 ${i + 1} 步谁来做`} value={s.kind} onChange={(e) => patch(s.id, { kind: stepSchema.shape.kind.parse(e.target.value) })} className="mt-1 block w-full rounded border border-input bg-card p-1.5">{Object.entries(KIND_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
                  <label>交出的成果<select aria-label={`第 ${i + 1} 步成果类型`} value={s.output} disabled={risky} onChange={(e) => patch(s.id, { output: stepSchema.shape.output.parse(e.target.value) })} className="mt-1 block w-full rounded border border-input bg-card p-1.5">{OUTPUT_KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
                  <label>做完之后<select aria-label={`第 ${i + 1} 步做完之后`} value={s.requiresConfirmation || risky ? "confirm" : "go"} disabled={risky} onChange={(e) => patch(s.id, { requiresConfirmation: e.target.value === "confirm" })} className="mt-1 block w-full rounded border border-input bg-card p-1.5"><option value="confirm">停下来，等我确认或微调</option><option value="go">直接做下一步</option></select></label>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2 text-sm"><span className="text-muted-foreground">用到哪类资料</span>
                  {NEEDS.map(([k, label]) => { const on = s.needs.includes(k); return <button key={k} type="button" disabled={risky} aria-pressed={on} onClick={() => patch(s.id, { needs: on ? s.needs.filter((x) => x !== k) : [...s.needs, k] })} className={`rounded-full border px-3 py-1 text-xs ${on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground"}`}>{label}</button>; })}
                </div>
              </div>
            ); })}
          </div>
          <Button variant="outline" className="mt-4" disabled={steps.length >= 20} onClick={() => setSteps((a) => [...a, newStep()])}>增加一步</Button>
          <h3 className="mt-6 text-sm font-medium">流转关系预览</h3>
          <div className="mt-2 rounded-xl bg-muted p-3"><SopFlow steps={steps} /></div>
          {editing !== "new" && <label className="mt-5 block text-sm">这次改了什么（可选）<Textarea className="mt-2" aria-label="改动说明" value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} /></label>}
          <div className="mt-5 flex gap-3">
            <Button disabled={mut.isPending || !title.trim() || !steps.length || steps.some((s) => !s.title.trim())} onClick={() => void save()}>{mut.isPending ? "正在保存…" : editing === "new" ? "审定完了，保存并开始试跑" : "存为新的一版"}</Button>
            <Button variant="ghost" onClick={() => setEditing(null)}>取消</Button>
          </div>
        </section>
      )}

      {wb.playbooks.length > 0 && <h2 className="mt-12 text-lg font-semibold">我的 SOP</h2>}
      {wb.playbooks.map((p) => { const cur = stepsOf(p.id, p.current_version); const runs = cleanRuns(states, p.id, p.current_version); const fixed = p.status === "fixed"; return (
        <section key={p.id} className="mt-4 rounded-2xl border border-border bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <h3 className="flex flex-wrap items-center gap-2 font-semibold">{p.title}<span className={`rounded-full px-2 py-0.5 text-xs font-normal ${fixed ? "bg-success-soft text-success" : "bg-attention-soft text-attention-foreground"}`}>{fixed ? "已固化" : "试跑中"}</span></h3>
              {p.purpose && <p className="mt-1 text-sm text-muted-foreground">{p.purpose}</p>}
              <p className="mt-1 text-xs text-muted-foreground">第 {p.current_version} 版 · 这一版已完整跑完 {runs} 件事{fixed ? "" : runs ? "，跑顺了就可以固化" : "，先用一件真实的事试跑"}</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button variant="outline" size="sm" onClick={() => openExisting(p.id)}>调整步骤</Button>
              {!fixed && <Button size="sm" disabled={!runs || mut.isPending} onClick={() => void fix(p.id)}>固化这一版</Button>}
              {!fixed && <Button size="sm" variant="outline" onClick={() => { wb.setComposer(`用「${p.title}」这套 SOP：`); toast.info("回到首页，说一件具体的事来试跑"); }} asChild><Link to="/">去试跑</Link></Button>}
            </div>
          </div>
          {cur.success && <div className="mt-4"><SopFlow steps={cur.data} /></div>}
          <details className="mt-4 text-sm">
            <summary className="cursor-pointer text-muted-foreground">历史版本（{wb.versions.filter((v) => v.playbook_id === p.id).length}）</summary>
            <div className="mt-3 space-y-3">
              {wb.versions.filter((v) => v.playbook_id === p.id).map((v) => { const parsed = stepSchema.array().safeParse(v.steps); return (
                <div key={v.id} className="rounded-lg bg-muted p-3">
                  <div className="flex justify-between gap-4">
                    <div className="min-w-0"><p className="font-medium">第 {v.version} 版 {v.version === p.current_version ? "· 正在使用" : ""}</p>{v.change_note && <p className="mt-1 text-muted-foreground">{v.change_note}</p>}
                      {parsed.success && <p className="mt-1 text-muted-foreground">{parsed.data.map((s, i) => `${i + 1}. ${s.title}`).join("　")}</p>}</div>
                    {v.version !== p.current_version && parsed.success && <Button variant="outline" size="sm" className="shrink-0" disabled={mut.isPending} onClick={async () => { try { await mut.mutateAsync({ data: { id: p.id, revision: p.revision, title: p.title, steps: parsed.data, note: "退回旧版本", rollback: v.version } }); await wb.refresh(); toast.success("已退回这一版，状态回到“试跑中”"); } catch (e) { toast.error(e instanceof Error ? e.message : "退回失败"); } }}>改用这一版</Button>}
                  </div>
                </div>
              ); })}
            </div>
          </details>
        </section>
      ); })}

      <h2 className="mt-12 text-lg font-semibold">参考草稿</h2>
      <p className="mt-1 text-sm text-muted-foreground">预先拟好、还没经你审定。想长期用，复制来审定、跑顺后再固化。</p>
      {BUILTIN_PLAYBOOKS.map((p) => (
        <section key={p.key} className="mt-3 rounded-2xl border border-dashed border-border bg-card p-5">
          <div className="flex justify-between gap-4">
            <div><h3 className="font-semibold">{p.title}<span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">草稿 · 未审定</span></h3><p className="mt-1 text-sm text-muted-foreground">{p.when}</p></div>
            <Button variant="outline" className="shrink-0" disabled={!wb.userId} onClick={() => openNew(p.title, copySteps(p.steps), `从参考草稿「${p.title}」复制`, p.when)}>复制来审定</Button>
          </div>
          <div className="mt-4"><SopFlow steps={p.steps} /></div>
        </section>
      ))}
    </div>
  );
}
