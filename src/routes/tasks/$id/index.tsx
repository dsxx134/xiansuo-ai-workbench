import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { DocArea, PlaceholderText } from "@/components/workbench/DocArea";
import { plainText } from "@/lib/doc-text";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { Activity, AlertCircle, ArrowLeft, BookOpen, Check, CheckCircle2, ChevronDown, Circle, Loader2, Pause, Pencil, Play, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MaterialPicker } from "@/components/workbench/MaterialPicker";
import { ReviewPanel } from "@/components/workbench/ReviewPanel";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import { changePlaybook } from "@/lib/workbench.functions";
import { aiStream } from "@/lib/ai-stream";
import { placeholders, type ImageRef, type OutputItem, type StepOutput } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/tasks/$id/")({
  head: () => ({
    meta: [
      { title: "业务执行空间 · 线索 AI" },
      { name: "description", content: "看清 AI 正在做什么、做好了什么、什么需要你决定。" },
      { property: "og:title", content: "业务执行空间 · 线索 AI" },
      { property: "og:description", content: "看清 AI 正在做什么、做好了什么、什么需要你决定。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: TaskPage,
});

function TaskPage() {
  const { id } = Route.useParams();
  const wb = useWorkbench();
  const navigate = useNavigate();
  const t = wb.task;
  const savePlaybook = useServerFn(changePlaybook);
  const [saved, setSaved] = useState(false);

  if (!wb.hasTask || t.status === "confirming") {
    return (
      <div className="mx-auto max-w-xl px-8 py-24 text-center">
        <p className="text-muted-foreground">{wb.hasTask ? "这件事还在等你确认 AI 的理解。" : "没找到这件事。"}</p>
        <Button asChild className="mt-4">{wb.hasTask ? <Link to="/tasks/$id/confirm" params={{ id }}>去确认</Link> : <Link to="/">回首页</Link>}</Button>
      </div>
    );
  }

  const doing = t.steps.find((s) => s.status === "doing");
  const next = t.steps.find((s) => s.status === "todo");
  const pending = t.decisions.filter((d) => !d.resolved);
  const generating = wb.ai.active && !!doing && !t.outputs.some((o) => o.stepId === doing.id);
  const headline = t.status === "done" ? "全部完成，成果已挂在任务清单里这件事下面"
    : t.status === "waiting" ? "AI 停下来了，等你做一个决定"
    : t.error ? "这一步没有完成，已停住"
    : t.paused ? "已暂停" : `正在${doing?.title ?? "准备下一步"}`;
  const title = wb.tasks.find((x) => x.id === id)?.title ?? "";
  const keepAsPlaybook = async () => {
    try {
      await savePlaybook({ data: { title: (t.playbookTitle || wb.tasks.find((x) => x.id === id)?.title || "新的SOP").slice(0, 120), steps: t.steps.map(({ status: _status, ...s }) => s), note: "从一件做完的事存下来，待审定" } });
      await wb.refresh(); setSaved(true); toast.success("已存为业务 SOP，下次遇到类似的事会自动用它");
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有保存成功"); }
  };

  return (
    <div className="grid min-h-[calc(100vh-3rem)] grid-cols-1 content-start xl:grid-cols-[230px_minmax(0,1fr)] min-[1700px]:grid-cols-[230px_minmax(0,1fr)_300px]">
      {/* 窄的时候“需要你决定”排在成果上面：每屏最显眼的永远是下一步。 */}
      <aside className="order-1 border-border px-6 py-6 xl:row-span-2 xl:border-r xl:py-8 min-[1700px]:row-span-1">
        <Link to="/tasks" className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary"><ArrowLeft className="size-3.5" />任务清单</Link>
        <ConfirmDelete title={`删除「${wb.mask(title)}」？`} trigger={<button type="button" title="删除这件任务" aria-label="删除这件任务" className="mb-4 ml-2 inline-flex items-center rounded-full border border-border bg-card p-1.5 text-muted-foreground transition-colors hover:border-destructive hover:text-destructive"><Trash2 className="size-3.5" /></button>}
          onConfirm={async () => { const ok = await wb.removeTasks([id], false); if (ok) { toast.success("已删除这件任务"); void navigate({ to: "/tasks" }); } return ok; }}>
          <p>会一起删掉：这件任务的步骤进度、过程记录和名下的 {wb.results.filter((r) => r.taskId === id).length} 份成果。删除后不能恢复。</p>
          <p>会保留：所用的 SOP、知识库里的资料和已归档的产出文件（要一起删请到任务清单里删）。</p>
          {wb.ai.active && <p className="text-attention-foreground">AI 正在做，没做完的那份结果会作废。</p>}
        </ConfirmDelete>
        <h1 className="text-lg font-semibold leading-snug">{wb.mask(title)}</h1>
        {t.sample ? <p className="mt-2 text-xs text-muted-foreground">示例演示 · 不调用 AI</p> : (
          <div className="mt-3 rounded-xl border border-border bg-card p-3 text-xs" data-testid="task-sop">
            <p className="flex items-center gap-1.5 text-muted-foreground"><BookOpen className="size-3.5 text-primary" />按这套 SOP 在做</p>
            <p className="mt-1 text-sm font-medium text-foreground">{t.playbookTitle || "还没有定成 SOP"}</p>
            {t.playbookId && <p className="mt-0.5 text-muted-foreground">第 {t.playbookVersion} 版 · {!wb.playbooks.some((p) => p.id === t.playbookId) ? "这套 SOP 已删除" : wb.playbooks.find((p) => p.id === t.playbookId)?.status === "fixed" ? "已固化" : "试跑中"}</p>}
            {t.playbookId && wb.playbooks.some((p) => p.id === t.playbookId) && <Link to="/playbooks" onClick={() => wb.setReturnTo({ taskId: id, label: title || "这件事", confirm: false })} className="mt-2 inline-flex items-center gap-1 font-medium text-primary"><Pencil className="size-3" />调整这套 SOP</Link>}
          </div>
        )}
        <ol className="mt-8 space-y-5">
          {t.steps.map((s) => (
            <li key={s.id} className="flex gap-3">
              {s.status === "done" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                : s.status === "doing" ? (t.status === "waiting" || t.error ? <AlertCircle className="mt-0.5 size-4 shrink-0 text-attention" /> : <Loader2 className={`mt-0.5 size-4 shrink-0 text-primary ${t.paused ? "" : "animate-spin"}`} />)
                : <Circle className="mt-0.5 size-4 shrink-0 text-border" />}
              <div className="min-w-0">
                <p className={`text-sm ${s.status === "todo" ? "text-muted-foreground" : "font-medium"}`}>{s.title}</p>
                <p className="text-xs text-muted-foreground">{s.status === "done" ? (t.outputs.some((o) => o.stepId === s.id && o.held) ? "已做，有待补充" : "已完成") : s.status === "doing" ? (t.status === "waiting" ? "等你确认" : "正在做") : "接下来"}</p>
              </div>
            </li>
          ))}
        </ol>
        <div className="mt-8 border-t border-border pt-4">
          <button type="button" onClick={() => wb.showPanel("process")} className="flex w-full items-start gap-2 rounded-xl p-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted">
            <Activity className="mt-0.5 size-3.5 shrink-0 text-primary" />
            <span className="min-w-0"><span className="block font-medium text-foreground">看 AI 的工作过程</span><span className="line-clamp-2">{t.activity[0]?.text ?? "还没有开始"}</span></span>
          </button>
        </div>
      </aside>

      <section className="order-3 min-w-0 px-6 py-6 md:px-10 min-[1700px]:order-2 min-[1700px]:py-8">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">现在</p>
            <h2 className="truncate text-2xl font-semibold tracking-tight" aria-live="polite">{headline}</h2>
            {next && t.status !== "done" && <p className="mt-1 text-sm text-muted-foreground">下一步：{next.title}</p>}
          </div>
          {t.status === "running" && !wb.ai.active && (
            <Button variant="outline" size="sm" disabled={wb.busy} onClick={() => void wb.act({ type: t.paused ? "resume" : "pause" })}>{t.paused ? <><Play className="size-4" />继续</> : <><Pause className="size-4" />暂停</>}</Button>
          )}
          {t.status === "done" && <Button asChild><Link to="/tasks">回任务清单看成果</Link></Button>}
        </div>

        {t.error && (
          <div className="mt-6 rounded-xl border border-attention/50 bg-attention-soft p-4 text-sm">
            <p className="font-medium">AI 这一步没有完成</p>
            <p className="mt-1 text-attention-foreground">{t.error}</p>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-attention-foreground">点右上角“继续”会重新做这一步；不会自动重试。</p>
              {t.error.includes("设置 → 模型") && <Button asChild size="sm" variant="outline"><Link to="/settings">去设置 → 模型</Link></Button>}
            </div>
          </div>
        )}
        {t.paused && !t.error && t.status === "running" && <p className="mt-6 rounded-xl bg-muted p-4 text-sm text-muted-foreground">这件事现在停着。点“继续”后 AI 才会接着做下一步。</p>}
        {t.status === "done" && !t.sample && wb.userId && <ReviewPanel taskId={id} />}
        {t.status === "done" && !t.sample && !t.playbookId && wb.userId && (
          <div className="mt-4 rounded-xl border border-border bg-card p-4 text-sm">
            <p>这件事用的步骤还没有经你审定。如果以后还会做类似的事，可以把它存成一套“试跑中”的业务 SOP：到“业务 SOP”里逐步审定，再跑顺一次后固化。</p>
            <Button className="mt-3" size="sm" variant="outline" disabled={saved} onClick={() => void keepAsPlaybook()}>{saved ? "已存为试跑版 SOP" : "存为试跑版 SOP"}</Button>
          </div>
        )}

        <div className="mt-8 space-y-6">
          {t.steps.map((s) => {
            const o = t.outputs.find((x) => x.stepId === s.id);
            if (o) return <OutputCard key={s.id} output={o} stepTitle={s.title} kind={s.output} path={s.outputPath} done={s.status === "done" && !o.held} sample={t.sample} />;
            if (generating && doing?.id === s.id) return (
              <div key={s.id} className="rounded-xl border border-primary/40 bg-card p-5" role="status">
                <p className="flex items-center gap-2 text-sm font-medium text-primary"><Loader2 className="size-4 animate-spin" />{wb.ai.status || `正在${s.title}…`}</p>
                {wb.ai.text && <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">{wb.mask(wb.ai.text)}</p>}
              </div>
            );
            return null;
          })}
          {!t.outputs.length && !generating && t.status !== "done" && <p className="text-sm text-muted-foreground">每一步做完，成果会出现在这里。</p>}
        </div>
      </section>

      <aside className="order-2 border-border bg-sidebar px-6 py-6 min-[1700px]:order-3 min-[1700px]:border-l min-[1700px]:py-8">
        <h2 className="flex items-center gap-2 text-sm font-medium">需要你决定
          {pending.length > 0 && <span className="rounded-full bg-attention px-1.5 text-xs text-primary-foreground">{pending.length}</span>}
        </h2>
        {pending.length === 0 && <p className="mt-3 text-sm text-muted-foreground">{t.status === "done" ? "都处理完了。" : "暂时没有。需要你拍板时，这里会提醒你，AI 会先停下来等。"}</p>}
        <div className={pending.length > 1 ? "mt-4 grid items-start gap-4 lg:grid-cols-2 min-[1700px]:grid-cols-1" : "mt-4 space-y-4"}>
          {pending.map((d) => {
            const step = t.steps.find((s) => `confirm-${s.id}` === d.id);
            const out = step ? t.outputs.find((o) => o.stepId === step.id) : undefined;
            const gapCount = (out ? placeholders(out.content) : 0) + t.outputs.filter((o) => o.held && o.stepId !== step?.id).reduce((n, o) => n + placeholders(o.content), 0);
            const hasGaps = gapCount > 0 || (!!out && out.questions.length > 0);
            return (
              <div key={d.id} className="rounded-xl border-2 border-attention/50 bg-attention-soft p-4" data-testid="decision-card">
                <p className="font-medium">{d.title}</p>
                <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-attention-foreground">{wb.mask(d.context)}</p>
                {d.kind === "input" ? <InputBox decisionId={d.id} /> : <DecideBox decisionId={d.id} label={d.options[0]?.label ?? "确认"} option={d.options[0]?.id ?? "confirm"} redoStep={step && !t.sample && out ? step.id : null} hasGaps={hasGaps} gapCount={gapCount} />}
              </div>
            );
          })}
        </div>
        {!t.sample && wb.userId && (
          <div className="mt-8 border-t border-border pt-5">
            <h2 className="text-sm font-medium">这件事用到的资料</h2>
            <p className="mb-3 mt-1 text-xs text-muted-foreground">{t.status === "done" ? "这件事已经做完。" : "已挂载到整件事的资料都在这里；上面补充意见时也可以直接引用知识库或附图片。"}</p>
            <MaterialPicker selected={t.materialIds} disabled={wb.busy || t.status === "done"} onAdd={(ids) => wb.act({ type: "attach", ids, note: "" })} />
          </div>
        )}
        {t.decisions.some((d) => d.resolved) && (
          <div className="mt-8">
            <p className="mb-2 text-xs font-medium text-muted-foreground">你已决定</p>
            <ul className="space-y-1 text-xs text-muted-foreground">
              {t.decisions.filter((d) => d.resolved).map((d) => <li key={d.id} className="flex gap-1.5"><Check className="size-3.5 shrink-0 text-success" />{d.title}</li>)}
            </ul>
          </div>
        )}
      </aside>
    </div>
  );
}

// SOP 里写明“开始前要你补充”的步骤：可直接写说明、引用知识库文件或附图片/文件，再让 AI 开始。
function InputBox({ decisionId }: { decisionId: string }) {
  const wb = useWorkbench();
  const [note, setNote] = useState("");
  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const go = async () => {
    const ok = await wb.act({
      type: "resolve", id: decisionId, option: "provided",
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(materialIds.length ? { materialIds } : {}),
      ...(images.length ? { images } : {}),
    });
    if (ok) { setNote(""); setMaterialIds([]); setImages([]); }
  };
  return (
    <div className="mt-3">
      <SupplementComposer label="你的补充" placeholder="写下补充说明，或直接引用知识库文件、附文件/截图…" value={note} onChange={setNote} materialIds={materialIds} onMaterialIds={setMaterialIds} images={images} onImages={setImages} disabled={wb.busy} />
      <Button className="mt-2.5 w-full" size="sm" disabled={wb.busy} onClick={() => void go()}>补充好了，开始做</Button>
    </div>
  );
}

// 每个要你表态的地方：支持写意见、引用知识库、附文件/图片；有待补充且已填内容时，优先引导重做避免误跳过。
const NOTE_CHIPS = ["语气再口语一点", "缩短一半", "多举一个具体例子"];
function DecideBox({ decisionId, label, option, redoStep, hasGaps, gapCount }: { decisionId: string; label: string; option: string; redoStep: string | null; hasGaps: boolean; gapCount: number }) {
  const wb = useWorkbench();
  const [note, setNote] = useState("");
  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const text = note.trim();
  const hasExtra = Boolean(text || materialIds.length || images.length);
  const preferRedo = Boolean(redoStep && hasGaps && hasExtra);
  const clear = () => { setNote(""); setMaterialIds([]); setImages([]); };
  const doResolve = async () => {
    if (await wb.act({
      type: "resolve", id: decisionId, option,
      ...(text ? { note: text } : {}),
      ...(materialIds.length ? { materialIds } : {}),
      ...(images.length ? { images } : {}),
    })) clear();
  };
  const doRedo = async () => {
    if (!redoStep) return;
    if (await wb.act({
      type: "redo", stepId: redoStep, note: text,
      ...(materialIds.length ? { materialIds } : {}),
      ...(images.length ? { images } : {}),
    })) clear();
  };
  return (
    <div className="mt-3">
      {gapCount > 0 && <p className="mb-2 rounded-lg border border-attention/40 bg-card/80 px-2.5 py-1.5 text-xs text-attention-foreground" data-testid="gap-warning">正文里还有 {gapCount} 处【待补充】未填，建议在下方补充后重做或点卡片上的“补上”；直接确认不会自动补齐。</p>}
      <SupplementComposer
        label="补充意见"
        placeholder={hasGaps ? "直接回答上面的疑问，或引用知识库 / 附图片后重做这一步…" : "补充意见（可不填），也可引用知识库或附图片…"}
        value={note} onChange={setNote}
        materialIds={materialIds} onMaterialIds={setMaterialIds}
        images={images} onImages={setImages}
        {...(redoStep ? { chips: NOTE_CHIPS } : {})}
        disabled={wb.busy}
      />
      <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
        {preferRedo ? (
          <>
            <Button className="flex-1" size="sm" disabled={wb.busy || !hasExtra} onClick={() => void doRedo()}>按补充重做这一步</Button>
            <Button className="flex-1 bg-card" size="sm" variant="outline" disabled={wb.busy} onClick={() => void doResolve()}><Check className="size-3.5" />{label}（不重做）</Button>
          </>
        ) : (
          <>
            <Button className="flex-1" size="sm" disabled={wb.busy} onClick={() => void doResolve()}><Check className="size-3.5" />{label}{hasExtra ? "，带上补充" : ""}</Button>
            {redoStep && <Button className="flex-1 bg-card" size="sm" variant="outline" disabled={wb.busy || !hasExtra} onClick={() => void doRedo()}>按补充重做这一步</Button>}
          </>
        )}
      </div>
      {redoStep && <p className="mt-1.5 text-xs text-attention-foreground">重做会再用一次 AI 额度；只改某一张卡可直接点卡片上的“补上”或铅笔图标。</p>}
    </div>
  );
}

// 一份成果：里面有几个对象就是几张卡，每张可以单独改、单独让 AI 改、单独确认。
function OutputCard({ output, stepTitle, kind, path, done, sample }: { output: StepOutput; stepTitle: string; kind: string; path: string; done: boolean; sample: boolean }) {
  const wb = useWorkbench();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(output.content);
  const canEdit = !done && !wb.demoMode;
  const many = output.items.length > 1;
  const checked = output.items.filter((it) => it.ok).length;
  return (
    <article className={`rounded-2xl border bg-card p-5 ${done ? "border-border" : "border-attention/50"}`} aria-label={output.title}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{stepTitle} · {kind}{sample ? " · 示例内容" : ""}{path ? ` · 存到 知识库 / ${path}` : ""}</p>
          <h3 className="mt-0.5 font-semibold">{wb.mask(output.title)}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{wb.mask(output.summary)}</p>
        </div>
        {done ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-success"><Check className="size-3.5" />已确认</span>
          : output.held ? <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-xs text-attention-foreground" data-testid="held-badge">{placeholders(output.content) ? `有 ${placeholders(output.content)} 处待补充` : "先占位做的"} · 等你一起看</span>
          : many ? <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{output.items.length} 张卡{checked ? ` · 已看过 ${checked}` : ""}</span>
          : canEdit && !editing && !output.items.length && <Button size="sm" variant="outline" className="shrink-0" onClick={() => { setDraft(output.content); setEditing(true); }}>修改</Button>}
      </div>
      {output.items.length ? (
        <ul className={`mt-4 grid gap-3 ${kind === "内容" && many ? "lg:grid-cols-2" : ""}`} aria-label="成果卡片">
          {output.items.map((it, i) => <ItemCard key={it.id} item={it} index={i} stepId={output.stepId} canEdit={canEdit} done={done} single={!many} />)}
        </ul>
      ) : editing ? (
        <div className="mt-4">
          <Textarea aria-label={`${stepTitle}的成果`} value={draft} onChange={(e) => setDraft(e.target.value)} className="min-h-72 leading-relaxed" />
          <div className="mt-2 flex gap-2">
            <Button size="sm" disabled={wb.busy} onClick={async () => { if (await wb.act({ type: "edit", stepId: output.stepId, content: draft })) setEditing(false); }}>保存修改</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>取消</Button>
          </div>
        </div>
      ) : <div className="mt-4 whitespace-pre-wrap text-sm leading-relaxed"><PlaceholderText text={wb.mask(output.content)} />{output.edited && <span className="ml-2 rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] text-attention-foreground">你改的</span>}</div>}
    </article>
  );
}

const ITEM_CHIPS = ["语气再口语一点", "缩短一半", "开头更抓人"];
function ItemCard({ item, index, stepId, canEdit, done, single }: { item: OutputItem; index: number; stepId: string; canEdit: boolean; done: boolean; single: boolean }) {
  const wb = useWorkbench();
  const [mode, setMode] = useState<"view" | "edit" | "ai">("view");
  const [open, setOpen] = useState(single);
  const [d, setD] = useState({ title: item.title, body: item.body });
  const [ask, setAsk] = useState("");
  const [refIds, setRefIds] = useState<string[]>([]);
  const [refImages, setRefImages] = useState<ImageRef[]>([]);
  const [fill, setFill] = useState(false);
  const gaps = placeholders(item.body);
  const [ai, setAi] = useState<{ busy: boolean; status: string; proposal: string | null }>({ busy: false, status: "", proposal: null });
  const long = item.body.length > 160 || item.body.split("\n").length > 4;
  const dot = done || item.ok ? "bg-success" : item.edited ? "bg-attention" : "bg-border";
  const rewrite = async (said: string, mids = refIds, imgs = refImages) => {
    if ((!said.trim() && !mids.length && !imgs.length) || ai.busy) return;
    // 补上待补充：只填占位的地方，其余不动；你没提到的占位保留。
    const instruction = fill ? `用下面的信息（含附带的参考资料与图片）把正文里【待补充：……】的地方补上；资料里没有提到的【待补充】原样保留，不要猜；其他地方一个字都不改。信息：${said.trim() || "见附带的参考资料或图片"}` : said.trim();
    setAi({ busy: true, status: "AI 正在改这一张…", proposal: null });
    try {
      const out = (await aiStream("/api/revise", {
        content: item.body, instruction,
        ...(mids.length ? { materialIds: mids } : {}),
        ...(imgs.length ? { images: imgs } : {}),
      }, { status: (status) => setAi((a) => ({ ...a, status })), delta: () => undefined })) as { content: string };
      setAi({ busy: false, status: "", proposal: out.content });
    } catch (e) { toast.error(e instanceof Error ? e.message : "AI 这次没有改成"); setAi({ busy: false, status: "", proposal: null }); }
  };
  const save = async (body: string, title?: string) => { if (await wb.act({ type: "editItem", stepId, itemId: item.id, body, ...(title ? { title } : {}) })) { setMode("view"); setAi({ busy: false, status: "", proposal: null }); setAsk(""); setRefIds([]); setRefImages([]); } };
  return (
    <li className="rounded-xl border border-border bg-background p-4 text-sm" data-testid="item-card">
      <div className="flex items-start gap-2">
        <span className={`mt-1.5 size-2 shrink-0 rounded-full ${dot}`} aria-hidden />
        <p className="min-w-0 flex-1 font-medium">{!single && <span className="mr-1.5 text-xs font-normal text-muted-foreground">{index + 1}</span>}{wb.mask(item.title)}{item.edited && <span className="ml-2 inline-block whitespace-nowrap rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">你改的</span>}{gaps > 0 && <span className="ml-2 inline-block whitespace-nowrap rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">{gaps} 处待补充</span>}</p>
        {canEdit && mode === "view" && (
          <span className="flex shrink-0 items-center gap-1">
            {gaps > 0 && wb.userId && <button type="button" aria-label={`补上 ${item.title} 的待补充`} onClick={() => { setFill(true); setMode("ai"); }} className="rounded-full border border-attention/40 bg-card px-2 py-0.5 text-xs hover:border-primary hover:text-primary">补上</button>}
            <button type="button" aria-label={`修改 ${item.title}`} title="修改" onClick={() => { setD({ title: item.title, body: item.body }); setMode("edit"); }} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><Pencil className="size-3.5" /></button>
            {wb.userId && <button type="button" aria-label={`让 AI 改 ${item.title}`} title="让 AI 改这一张" onClick={() => { setFill(false); setMode("ai"); }} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><Sparkles className="size-3.5" /></button>}
            {!single && <button type="button" aria-label={`${item.ok ? "取消确认" : "确认"} ${item.title}`} aria-pressed={item.ok} title={item.ok ? "已看过，点一下取消" : "这一张没问题"} disabled={wb.busy} onClick={() => void wb.act({ type: "checkItem", stepId, itemId: item.id, ok: !item.ok })} className={`rounded-md p-1 hover:bg-muted ${item.ok ? "text-success" : "text-muted-foreground hover:text-success"}`}><Check className="size-3.5" /></button>}
          </span>
        )}
      </div>
      {mode === "edit" ? (
        <div className="mt-3 space-y-2">
          <input aria-label="这张卡的标题" value={d.title} maxLength={300} onChange={(e) => setD({ ...d, title: e.target.value })} className="w-full rounded-lg border border-input bg-card px-3 py-1.5 text-sm outline-hidden focus:border-primary" />
          <DocArea compact editable value={item.body} onChange={(body) => setD((x) => ({ ...x, body }))} label="这张卡的正文" />
          <div className="flex gap-2"><Button size="sm" disabled={wb.busy || !d.title.trim()} onClick={() => void save(d.body, d.title.trim())}>保存这一张</Button><Button size="sm" variant="ghost" onClick={() => setMode("view")}>取消</Button></div>
        </div>
      ) : (
        <>
          {open || !long || single ? <DocArea compact value={wb.mask(item.body)} className="mt-1 pl-1" label={item.title} /> : <p className="mt-2 line-clamp-4 whitespace-pre-wrap pl-4 leading-relaxed"><PlaceholderText text={plainText(wb.mask(item.body))} /></p>}
          {long && !single && <button type="button" onClick={() => setOpen(!open)} className="ml-4 mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-primary"><ChevronDown className={`size-3 transition-transform ${open ? "rotate-180" : ""}`} />{open ? "收起" : "展开全文"}</button>}
        </>
      )}
      {mode === "ai" && (
        <div className="mt-3 rounded-lg bg-primary-soft p-3">
          {ai.proposal !== null ? (
            <>
              <p className="text-xs font-medium text-primary">AI 改好的这一张，你看过再采用</p>
              <Textarea aria-label="AI 改好的内容" value={ai.proposal} onChange={(e) => setAi({ ...ai, proposal: e.target.value })} className="mt-2 min-h-40 bg-card leading-relaxed" />
              <div className="mt-2 flex gap-2"><Button size="sm" disabled={wb.busy} onClick={() => void save(ai.proposal ?? "")}>采用</Button><Button size="sm" variant="ghost" onClick={() => { setAi({ busy: false, status: "", proposal: null }); setMode("view"); }}>不采用</Button></div>
            </>
          ) : ai.busy ? <p className="flex items-center gap-2 text-xs text-primary" role="status"><Loader2 className="size-3.5 animate-spin" />{ai.status}</p> : (
            <>
              {fill && <p className="mb-2 text-xs text-primary">把答案写在下面，或直接引用知识库 / 附图片；AI 只补【待补充】的地方，你看过再采用。</p>}
              <SupplementComposer
                compact
                label={fill ? "待补充的答案" : "想怎么改这一张"}
                placeholder={fill ? "例如：客单价 399，活动到月底；也可以直接引用知识库或附截图" : "说清楚想怎么改这一张，也可引用知识库或附截图"}
                value={ask} onChange={setAsk}
                materialIds={refIds} onMaterialIds={setRefIds}
                images={refImages} onImages={setRefImages}
                {...(fill ? {} : { chips: ITEM_CHIPS })}
                maxLength={1800}
              />
              <div className="mt-2 flex gap-2">
                <Button type="button" size="sm" disabled={!ask.trim() && !refIds.length && !refImages.length} onClick={() => void rewrite(ask)}>{fill ? "补上" : "改"}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setMode("view")}>取消</Button>
              </div>
            </>
          )}
        </div>
      )}
    </li>
  );
}
