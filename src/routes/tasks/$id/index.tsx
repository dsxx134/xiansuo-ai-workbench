import { SourceBadge } from "@/components/workbench/SourceBadge";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { DocArea, PlaceholderText } from "@/components/workbench/DocArea";
import { plainText } from "@/lib/doc-text";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { Activity, AlertCircle, ArrowLeft, BookOpen, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Circle, Laptop, LayoutGrid, Loader2, Pause, Pencil, Play, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MaterialPicker } from "@/components/workbench/MaterialPicker";
import { HumanStepView } from "@/components/workbench/HumanStepView";
import { ItemImages } from "@/components/workbench/ItemImages";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { HUMAN_TEXT, deliverableOf, isHumanKind } from "@/lib/human-step";
import { TaskConfirm } from "@/components/workbench/TaskConfirm";
import { FanOutDispatchCard, ParentChildrenStrip } from "@/components/workbench/FanOutPanel";
import { ReviewPanel } from "@/components/workbench/ReviewPanel";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import { AiProgressCard, ScrollToBottomButton, TaskChatPanel } from "@/components/workbench/TaskChatPanel";
import { RemoteStepCard } from "@/components/workbench/RemoteStepCard";
import { useBridgeState } from "@/components/workbench/DeviceBridgeCard";
import { useChatOpen, useWide } from "@/components/workbench/ChatPanel";
import { ATTACHED_ONLY, answerKey, answerRemarks, composeAnswers, prefill, questionCount, type QuestionGroup } from "@/lib/answers";
import type { RemarkInput } from "@/lib/remark-graph";
import { draftId } from "@/lib/drafts";
import { useDraft } from "@/hooks/use-draft";
import { cancelBridgeJobFn, dispatchTaskReviseFn } from "@/lib/bridge.functions";
import { activeJobForRevise, isPrimaryDeviceEngine, latestJobForRevise } from "@/lib/device-bridge";
import { changePlaybook } from "@/lib/workbench.functions";
import { aiStream } from "@/lib/ai-stream";
import { placeholders, type ImageRef, type OutputItem, type StepOutput } from "@/lib/workbench-engine";
import { WorkflowStatusPicker } from "@/components/workbench/bits";
import { parentRollupOf, stageOf, todayIso } from "@/lib/task-tree";
import { stepSkillsOf } from "@/lib/sop-skill";
import { layoutOf, stateOf, useWorkbench } from "@/lib/workbench-store";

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
  const [viewStep, setViewStep] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  const [chatOpen, setChatOpen] = useChatOpen(true);
  const [openCard, setOpenCard] = useState<string | null>(null);
  const [bubbleOpen, setBubbleOpen] = useState(true);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const { data: bridgeState } = useBridgeState(false);
  const wide = useWide();
  const [learned, setLearned] = useState<{ n: number; text: string } | null>(null);
  // 流里出现新东西（新产出、新的待决定、换了一步）时，滚到“现在”这一段的开头，不用自己往下找。
  const flowKey = `${t.status}|${t.steps.find((s) => s.status === "doing")?.id ?? ""}|${t.outputs.length}|${t.decisions.filter((d) => !d.resolved).length}`;
  // 记住上一次停在第几步，用来决定切换动画的方向。
  const nowAt = t.steps.findIndex((x) => x.status !== "done");
  const lastAt = useRef(nowAt); const stepDir = useRef(1);
  if (lastAt.current !== nowAt) { stepDir.current = nowAt >= 0 && lastAt.current >= 0 && nowAt < lastAt.current ? -1 : 1; lastAt.current = nowAt; }
  const firstKey = useRef(true);
  useEffect(() => {
    if (firstKey.current) { firstKey.current = false; return; }
    setBubbleOpen(true);
    document.getElementById("flow-now")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [flowKey]);

  if (!wb.hasTask) {
    return (
      <div className="mx-auto max-w-xl px-8 py-24 text-center">
        <p className="text-muted-foreground">没找到这件事。</p>
        <Button asChild className="mt-4"><Link to="/">回首页</Link></Button>
      </div>
    );
  }
  // 第 0 步：对齐理解。和后面每一步同一个页面、同一个长相。
  if (t.status === "confirming") return <TaskConfirm id={id} />;

  const doing = t.steps.find((s) => s.status === "doing");
  const next = t.steps.find((s) => s.status === "todo");
  const open = t.decisions.filter((d) => !d.resolved);
  // 轮到机主本人去做的步骤（发布、联系、花钱）：页面只给成品和一个说清楚的按钮。
  const humanDecision = t.status === "waiting" && doing && isHumanKind(doing.kind) ? open.find((d) => d.id === `confirm-${doing.id}`) : undefined;
  const human = humanDecision && doing && isHumanKind(doing.kind) ? { step: doing, kind: doing.kind, decision: humanDecision, deliverable: deliverableOf(t.steps, t.outputs, doing.id) } : null;
  const pending = human ? open.filter((d) => d.id !== human.decision.id) : open;
  const at = t.steps.findIndex((s) => s.status === "doing");
  const stepNo = at >= 0 ? at + 1 : Math.min(t.steps.length, t.steps.filter((s) => s.status === "done").length + 1);
  // 流里只摊开“现在要看的”产出（正在等你看的这一步、先占位还没确认的）；已经确认过的前面几步收成一行一行，点开在右边单独看。
  const withOutput = t.steps.flatMap((step) => { const output = t.outputs.find((o) => o.stepId === step.id); return output ? [{ step, output }] : []; });
  const past = withOutput.filter(({ step, output }) => !!human || (step.status === "done" && !output.held));
  const inline = new Set(withOutput.filter((x) => !past.includes(x)).map((x) => x.step.id));
  const viewAt = past.findIndex((x) => x.step.id === viewStep);
  const viewing = past[viewAt];
  const goToStep = (stepId: string) => { setOpenCard(null); if (inline.has(stepId)) document.getElementById(`out-${stepId}`)?.scrollIntoView({ behavior: "smooth", block: "start" }); else setViewStep(stepId); };
  const progress = t.status === "done" ? `${t.steps.length} 步都做完了` : `第 ${stepNo} 步，共 ${t.steps.length} 步${doing ? `：${doing.title}` : ""}`;
  const generating = wb.ai.active && !!doing && !t.outputs.some((o) => o.stepId === doing.id);
  const headline = t.status === "done" ? "全部完成，成果已挂在任务清单里这件事下面"
    : human ? `轮到你了：${human.step.title}`
    : t.status === "waiting" ? (pending[0]?.title ?? "等你看一眼再继续")
    : t.error ? "这一步没有完成，已停住"
    : t.paused ? "已暂停" : `正在${doing?.title ?? "准备下一步"}`;
  const title = wb.tasks.find((x) => x.id === id)?.title ?? "";
  const sopLive = !!t.playbookId && wb.playbooks.some((p) => p.id === t.playbookId);
  const keepAsPlaybook = async () => {
    try {
      await savePlaybook({ data: { title: (t.playbookTitle || wb.tasks.find((x) => x.id === id)?.title || "新的SOP").slice(0, 120), steps: t.steps.map(({ status: _status, ...s }) => s), note: "从一件做完的事存下来，待审定" } });
      await wb.refresh(); setSaved(true); toast.success("已存为业务 SOP，下次遇到类似的事会自动用它");
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有保存成功"); }
  };

  const stepOfDecision = (d: (typeof pending)[number]) => t.steps.find((s) => d.id === `confirm-${s.id}` || d.id === `input-${s.id}`)?.id;
  const canChat = !t.sample && !!wb.userId;
  // 每一步确认后，AI 主动过一遍你在这一步里说的话，看有没有值得沉淀的；有就多一行提示，不打断流程。失败不重试，原话照留。
  const afterConfirm = (stepId: string) => {
    void aiStream("/api/tune", { mode: "step", taskId: id, stepId }, {}).then(async (r) => {
      const n = (r as { created?: unknown[] }).created?.length ?? 0;
      if (n) { await wb.refresh(); setLearned({ n, text: (r as { reply?: string }).reply ?? "" }); }
    }).catch(() => undefined);
  };
  // 回答就在卡片上：AI 的问题分点列出（这一步的 + 前面几步先占位留下的），各有一个回答框。
  const decisionBox = (d: (typeof pending)[number]) => {
    const step = t.steps.find((s) => `confirm-${s.id}` === d.id);
    const out = step ? t.outputs.find((o) => o.stepId === step.id) : undefined;
    const gapCount = (out ? placeholders(out.content) : 0) + t.outputs.filter((o) => o.held && o.stepId !== step?.id).reduce((n, o) => n + placeholders(o.content), 0);
    const hasGaps = gapCount > 0 || (!!out && out.questions.length > 0);
    const groups: QuestionGroup[] = step ? [
      ...(out?.questions.length ? [{ from: "", questions: out.questions, settled: out.settled, stepId: step.id }] : []),
      ...t.outputs.filter((o) => o.held && o.stepId !== step.id && o.questions.length).map((o) => ({ from: t.steps.find((x) => x.id === o.stepId)?.title ?? o.title, questions: o.questions, settled: o.settled, stepId: o.stepId })),
    ] : [];
    const sid = stepOfDecision(d) ?? "";
    return { groups, box: d.kind === "input" ? <InputBox taskId={id} decisionId={d.id} stepId={sid} asked={d.context} /> : <DecideBox taskId={id} decisionId={d.id} stepId={sid} label={d.options[0]?.label ?? "确认"} option={d.options[0]?.id ?? "confirm"} redoStep={step && !t.sample && out ? step.id : null} hasGaps={hasGaps} gapCount={gapCount} groups={groups} {...(canChat ? { onConfirmed: afterConfirm } : {})} /> };
  };
  // 决定卡排在它对应的产出后面，输入和按钮都在卡片里。问题已经分点列出时，说明只留最后一句怎么做。
  const decisionCard = (d: (typeof pending)[number]) => {
    const { groups, box } = decisionBox(d);
    const context = groups.length ? (d.context.split("\n\n").at(-1) ?? "") : d.context;
    return (
      <div key={d.id} id={d.id === pending[0]?.id ? "decide-card" : undefined} className="scroll-mt-4 rounded-2xl border border-attention/50 bg-attention-soft p-4" data-testid="decision-card">
        <p className="text-xs font-medium text-attention-foreground">需要你决定</p>
        <p className="mt-1 font-medium">{d.title}</p>
        {context && <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-attention-foreground">{wb.mask(context)}</p>}
        {box}
      </div>
    );
  };

  // 宽屏且右侧对话栏打开时，要机主填写/确认的卡片作为与对话框同宽的气泡页弹在输入框上方（评论 #2）；收起或窄屏时留在正文流里，保证全局只有一份表单。
  const dockDecisions = Boolean(wide && chatOpen && pending.length > 0);
  const loose = pending.filter((d) => { const sid = stepOfDecision(d); return !sid || !(inline.has(sid) || d.id === `input-${sid}`); });

  const flowCards = (
        <div className="mt-5 space-y-5">
          {t.steps.map((s) => {
            const o = t.outputs.find((x) => x.stepId === s.id);
            const mine = dockDecisions ? [] : pending.filter((d) => !loose.includes(d) && stepOfDecision(d) === s.id);
            if (o && !inline.has(s.id)) return mine.length ? <div key={s.id} className="space-y-5">{mine.map(decisionCard)}</div> : null;
            if (o) return <div key={s.id} id={`out-${s.id}`} className="scroll-mt-16 space-y-5"><OutputCard output={o} stepTitle={s.title} kind={s.output} path={s.outputPath} done={s.status === "done" && !o.held} sample={t.sample} />{mine.map(decisionCard)}</div>;
            if (generating && doing?.id === s.id) return (
              <AiProgressCard key={s.id} status={wb.ai.status || `正在${s.title}…`} text={wb.ai.text} trace={wb.ai.trace} mask={wb.mask} />
            );
            return mine.length ? <div key={s.id} className="space-y-5">{mine.map(decisionCard)}</div> : null;
          })}
          {!dockDecisions && loose.map(decisionCard)}
          {!withOutput.length && !generating && !pending.length && t.status !== "done" && <p className="text-sm text-muted-foreground">每一步做完，成果会出现在这里。</p>}
        </div>
  );

  // 弹出在右侧对话框上方的同宽气泡页（轮到人工处理时出现，可收起成一行提示条）
  const decisionBubble = dockDecisions ? (
    <div className="overflow-hidden rounded-2xl border border-attention/60 bg-attention-soft shadow-md" data-testid="chat-bubble-action">
      <button type="button" aria-expanded={bubbleOpen} onClick={() => setBubbleOpen((v) => !v)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-attention-foreground hover:bg-attention/10">
        <span className="size-1.5 shrink-0 rounded-full bg-attention" />
        <span className="min-w-0 flex-1 truncate">轮到你处理：{pending[0]?.title}{pending.length > 1 ? `（共 ${pending.length} 项）` : ""}</span>
        <ChevronDown className={`size-3.5 shrink-0 transition-transform ${bubbleOpen ? "" : "rotate-180"}`} />
      </button>
      {bubbleOpen && (
        <div className="max-h-[46vh] space-y-3 overflow-y-auto border-t border-attention/30 p-3">
          {pending.map((d) => {
            const { groups, box } = decisionBox(d);
            const context = groups.length ? (d.context.split("\n\n").at(-1) ?? "") : d.context;
            return (
              <div key={d.id} id={d.id === pending[0]?.id ? "decide-card" : undefined} data-testid="decision-card" className="space-y-1.5">
                <p className="text-sm font-medium text-foreground">{d.title}</p>
                {context && <p className="whitespace-pre-wrap text-xs leading-relaxed text-attention-foreground">{wb.mask(context)}</p>}
                {box}
              </div>
            );
          })}
        </div>
      )}
    </div>
  ) : null;

  // 步骤清单贴在右侧对话栏输入框上沿：平时一行进度，点开向上展开。
  const stepsList = (
        <>
        {!t.sample && (
          <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-testid="task-sop">
            <BookOpen className="size-3.5 text-primary" />
            {t.sopSource === "skill" && !t.playbookId ? (
              <span>
                按 Skill 直接执行（不新建 SOP）
                {(() => {
                  const names = [...new Set(t.steps.flatMap((s) => stepSkillsOf(s).map((k) => k.name)))];
                  return names.length ? ` · ${names.join(" + ")}` : "";
                })()}
              </span>
            ) : (
              <span>按「{t.playbookTitle || "还没有定成 SOP"}」在做{t.playbookId ? ` · 第 ${t.playbookVersion} 版 · ${!sopLive ? "这套 SOP 已删除" : wb.playbooks.find((p) => p.id === t.playbookId)?.status === "fixed" ? "已固化" : "试跑中"}` : ""}</span>
            )}
            {sopLive && <Link to="/playbooks" onClick={() => wb.setReturnTo({ taskId: id, label: title || "这件事", confirm: false })} className="inline-flex items-center gap-1 font-medium text-primary"><Pencil className="size-3" />调整这套 SOP</Link>}
          </p>
        )}
        <ol className="space-y-3" aria-label={progress} data-testid="steps-list">
          <li className="flex gap-3">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
            <div className="min-w-0">
              <button type="button" title="点开看当时的理解" onClick={() => { setOpenCard(null); setReview(true); }} className="text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline">对齐理解</button>
              <p className="text-xs text-muted-foreground">已对齐</p>
            </div>
          </li>
          {t.steps.map((s) => (
            <li key={s.id} className="flex gap-3">
              {s.status === "done" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                : s.status === "doing" ? (t.status === "waiting" || t.error ? <AlertCircle className="mt-0.5 size-4 shrink-0 text-attention" /> : <Loader2 className={`mt-0.5 size-4 shrink-0 text-primary ${t.paused ? "" : "animate-spin"}`} />)
                : <Circle className="mt-0.5 size-4 shrink-0 text-border" />}
              <div className="min-w-0">
                {t.outputs.some((o) => o.stepId === s.id)
                  ? <button type="button" title="看这一步的产出" onClick={() => goToStep(s.id)} className="text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline">{s.title}</button>
                  : <p className={`text-sm ${s.status === "todo" ? "text-muted-foreground" : "font-medium"}`}>{s.title}</p>}
                <p className="text-xs text-muted-foreground">{s.status === "done" ? (t.outputs.some((o) => o.stepId === s.id && o.held) ? "已做，有待补充" : "已完成") : s.status === "doing" ? (t.status === "waiting" ? "等你确认" : "正在做") : "接下来"}</p>
              </div>
            </li>
          ))}
        </ol>
        </>
  );
  const resolvedDecisions = t.decisions.filter((d) => d.resolved);
  // 「这件事用到的资料和你已决定的事」从正文流移到右侧吸附层（评论 #4）
  const contextCard = (
    <div className="space-y-4" data-testid="step-notes">
      {human?.step.detail.trim() && (
        <div>
          <p className="text-xs font-medium text-foreground">这一步的说明</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{wb.mask(human.step.detail)}</p>
        </div>
      )}
      {!t.sample && wb.userId && (
        <div>
          <p className="text-xs font-medium text-foreground">这件事用到的资料（{t.materialIds.length} 份）</p>
          <p className="mb-2 mt-0.5 text-[11px] text-muted-foreground">{t.status === "done" ? "这件事已经做完。" : "已挂载到整件事的资料都在这里，也可以直接加资料。"}</p>
          <MaterialPicker selected={t.materialIds} disabled={wb.busy || t.status === "done"} onAdd={(ids) => wb.act({ type: "attach", ids, note: "" })} />
        </div>
      )}
      {resolvedDecisions.length > 0 && (
        <div className="border-t border-border/70 pt-3">
          <p className="mb-1.5 text-xs font-medium text-foreground">你已决定（{resolvedDecisions.length} 项）</p>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {resolvedDecisions.map((d) => <li key={d.id} className="flex gap-1.5"><Check className="mt-0.5 size-3.5 shrink-0 text-success" /><span>{d.title}</span></li>)}
          </ul>
        </div>
      )}
      {t.sample && !resolvedDecisions.length && !human?.step.detail.trim() && <p className="text-xs text-muted-foreground">示例演示暂不挂载外部资料。</p>}
    </div>
  );
  const contextSummary = `${t.materialIds.length} 份资料 · ${resolvedDecisions.length} 项已决定`;
  // 回到上一步：上一步有成果、AI 没在做时才行；现在这一步已经写了东西的话先问一句。
  const prevStep = t.steps[(at >= 0 ? at : t.steps.length) - 1];
  const canBack = !wb.ai.active && (t.status === "running" || t.status === "waiting") && !!prevStep && t.outputs.some((o) => o.stepId === prevStep.id);
  const lose = !!doing && t.outputs.some((o) => o.stepId === doing.id);
  const slide = stepDir.current < 0 ? "slide-in-from-left-10" : "slide-in-from-right-10";

  return (
    <div className="@container flex min-h-[calc(100vh-2.75rem)] flex-col">
    {/* 一件事：中间看产出与进度，右侧统一 AI 对话栏（含吸附层与人工处理气泡页）。全屏最多三列。 */}
      <section data-testid="task-flow" className="mx-auto w-full max-w-4xl flex-1 px-3.5 pb-24 pt-4 sm:px-4 sm:pt-6 md:px-8">
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/tasks" className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary"><ArrowLeft className="size-3.5" />任务清单</Link>
          <Link to="/tasks" search={{ card: id }} className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary" data-testid="task-to-card"><LayoutGrid className="size-3.5" />任务卡</Link>
          {(() => {
            const row = wb.tasks.find((x) => x.id === id);
            const curLayout = row ? layoutOf(row, wb.kb.taskMeta) : null;
            const today = todayIso();
            const treeNodes = wb.tasks.map((r) => ({ ...layoutOf(r, wb.kb.taskMeta), stage: stageOf(stateOf(r)), updatedAt: r.updated_at }));
            const rollup = parentRollupOf(treeNodes, id, today);
            return (
              <WorkflowStatusPicker
                compact
                status={curLayout?.workflowStatus}
                stage={stageOf(t)}
                schedule={curLayout ? { startAt: curLayout.startAt, dueDate: curLayout.dueDate } : null}
                today={today}
                derivedOverride={rollup.effectiveStatus}
                derivedHint={rollup.state === "active" ? "由子任务进度自动联动" : rollup.state === "ready_to_close" ? "全部子任务已完结，待确认收口" : undefined}
                disabled={wb.busy || !row}
                onChange={(ws) => { void wb.changeLayout([{ id, workflowStatus: ws }]); }}
              />
            );
          })()}
          <ConfirmDelete title={`删除「${wb.mask(title)}」？`} trigger={<button type="button" title="删除这件任务" aria-label="删除这件任务" className="inline-flex items-center rounded-full border border-border bg-card p-1.5 text-muted-foreground transition-colors hover:border-destructive hover:text-destructive"><Trash2 className="size-3.5" /></button>}
            onConfirm={async () => { const ok = await wb.removeTasks([id], false); if (ok) { toast.success("已删除这件任务"); void navigate({ to: "/tasks" }); } return ok; }}>
            <p>会一起删掉：这件任务的步骤进度、过程记录和名下的 {wb.results.filter((r) => r.taskId === id).length} 份成果。删除后不能恢复。</p>
            <p>会保留：所用的 SOP、知识库里的资料和已归档的产出文件（要一起删请到任务清单里删）。</p>
            {wb.ai.active && <p className="text-attention-foreground">AI 正在做，没做完的那份结果会作废。</p>}
          </ConfirmDelete>
          {!chatOpen && (
            <Button variant="outline" size="sm" className="ml-auto rounded-full" data-testid="task-chat-open" onClick={() => setChatOpen(true)}><Sparkles className="size-3.5" />步骤与 AI 对话</Button>
          )}
        </div>
        <h1 className="mt-3 text-lg font-semibold leading-snug">{wb.mask(title)}</h1>
        {t.sample && <p className="mt-1 text-xs text-muted-foreground">示例演示 · 不调用 AI</p>}
        {!t.sample && <ParentChildrenStrip taskId={id} />}
        {!t.sample && t.steps.flatMap((s) => {
          if (!s.fanOut?.enabled || s.status !== "done" || s.kind !== "work") return [];
          const out = t.outputs.find((o) => o.stepId === s.id);
          return out && !out.held && out.items.length > 0 ? [<FanOutDispatchCard key={`fanout-${id}-${s.id}`} taskId={id} step={s} output={out} />] : [];
        })}

        {/* 换步骤像切卡片：往前从右边滑进来，回到上一步从左边滑进来。 */}
        <div key={doing?.id ?? t.status} className={`animate-in fade-in duration-300 ${slide}`}>
        <div id="flow-now" className="mt-6 flex scroll-mt-4 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">现在</p>
            <h2 className="text-xl font-semibold tracking-tight" aria-live="polite">{headline}</h2>
            {human ? <p className="mt-1 text-sm text-muted-foreground">{HUMAN_TEXT[human.kind].lead}</p> : null}
            {next && t.status !== "done" && <p className="mt-1 text-sm text-muted-foreground">{human ? "之后" : "下一步"}：{next.title}</p>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {canBack && (lose
            ? <ConfirmDelete title={`回到上一步「${prevStep?.title ?? ""}」？`} action="回到上一步" trigger={<Button variant="outline" size="sm" disabled={wb.busy} data-testid="step-back"><ChevronLeft className="size-4" />回到上一步</Button>} onConfirm={async () => wb.act({ type: "back" })}>
                <p>会作废：现在这一步「{doing?.title}」已经写出来的内容，之后会重新做。</p>
                <p>会保留：上一步的成果（重新摆出来给你改、重做或再确认）、更前面的步骤、你补充过的意见和资料。</p>
              </ConfirmDelete>
            : <Button variant="outline" size="sm" disabled={wb.busy} data-testid="step-back" onClick={() => void wb.act({ type: "back" })}><ChevronLeft className="size-4" />回到上一步</Button>)}
          {t.status === "running" && !wb.ai.active && (
            <Button variant="outline" size="sm" disabled={wb.busy} onClick={() => void wb.act({ type: t.paused ? "resume" : "pause" })}>{t.paused ? <><Play className="size-4" />继续</> : <><Pause className="size-4" />暂停</>}</Button>
          )}
          {!t.sample && t.status === "running" && doing && !isHumanKind(doing.kind) && !t.outputs.some((o) => o.stepId === doing.id) && (bridgeState?.devices.length ?? 0) > 0 && !remoteOpen && (
            <Button variant="outline" size="sm" disabled={wb.busy} onClick={() => setRemoteOpen(true)} data-testid="task-remote-open">
              <Laptop className="size-4" />交给远程设备
            </Button>
          )}
          {t.status === "done" && <Button asChild><Link to="/tasks">回任务清单看成果</Link></Button>}
          </div>
        </div>

        {learned && (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary-soft px-3 py-2 text-sm" data-testid="learned-row" role="status">
            <Sparkles className="size-4 shrink-0 text-primary" />
            <p className="min-w-0 flex-1 truncate" title={learned.text}>上一步你说的话里，AI 建议记下 {learned.n} 条，等你确认{learned.text ? `：${learned.text}` : ""}</p>
            <button type="button" className="shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline" onClick={() => { setOpenCard("tuning"); setChatOpen(true); }}>看一下</button>
            <button type="button" aria-label="收起这条提示" className="shrink-0 text-xs text-muted-foreground hover:text-foreground" onClick={() => setLearned(null)}>知道了</button>
          </div>
        )}

        {/* AI 的处理细节收在这里：点开看它一步步做了什么。 */}
        {t.activity.length > 0 && t.status !== "done" && (
          <details className="mt-4 rounded-xl border border-border bg-card/60 px-4 py-2.5" data-testid="process-fold">
            <summary className="cursor-pointer text-sm text-muted-foreground"><Activity className="mr-1.5 inline size-3.5 text-primary" />AI 的处理细节 · {wb.mask(t.activity[0]?.text ?? "")}</summary>
            <ol className="mt-3 max-h-56 space-y-1.5 overflow-y-auto text-xs text-muted-foreground">
              {t.activity.slice(0, 30).map((a) => <li key={a.id} className="flex gap-2"><span className="mt-1.5 size-1 shrink-0 rounded-full bg-border" />{wb.mask(a.text)}</li>)}
            </ol>
          </details>
        )}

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
        {!t.sample && doing && !isHumanKind(doing.kind) && t.status === "running" && (
          <RemoteStepCard
            taskId={id}
            revision={wb.tasks.find((x) => x.id === id)?.revision ?? 0}
            step={doing}
            paused={t.paused}
            working={t.working}
            hasOutput={t.outputs.some((o) => o.stepId === doing.id)}
            forceShow={remoteOpen}
            onHide={() => setRemoteOpen(false)}
          />
        )}
        {t.status === "done" && !t.sample && wb.userId && <ReviewPanel taskId={id} />}
        {t.status === "done" && !t.sample && !t.playbookId && t.sopSource !== "skill" && wb.userId && (
          <div className="mt-4 rounded-xl border border-border bg-card p-4 text-sm">
            <p>这件事用的步骤还没有经你审定。如果以后还会做类似的事，可以把它存成一套“试跑中”的业务 SOP：到“业务 SOP”里逐步审定，再跑顺一次后固化。</p>
            <Button className="mt-3" size="sm" variant="outline" disabled={saved} onClick={() => void keepAsPlaybook()}>{saved ? "已存为试跑版 SOP" : "存为试跑版 SOP"}</Button>
          </div>
        )}

        {human && <HumanStepView kind={human.kind} decisionId={human.decision.id} option={human.decision.options[0]?.id ?? "confirm"} output={human.deliverable?.output ?? null} from={human.deliverable?.step.title ?? ""} />}
        {human ? (!dockDecisions && pending.length > 0 && <div className="mt-5 space-y-5">{pending.map(decisionCard)}</div>) : flowCards}
        </div>
      </section>

      <ScrollToBottomButton />

      <TaskChatPanel
        taskId={id}
        taskTitle={title}
        progress={progress}
        steps={stepsList}
        contextCard={contextCard}
        contextSummary={contextSummary}
        openCard={openCard}
        onOpenCard={setOpenCard}
        bubble={decisionBubble}
        open={chatOpen}
        onOpenChange={setChatOpen}
        attach={(text, ids, images) => wb.act({ type: "attach", ids, note: text, ...(images.length ? { images } : {}) })}
        follow={t.status !== "done"}
        canChat={canChat}
      />

      <Sheet open={review} onOpenChange={setReview}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl" data-testid="review-sheet">
          <SheetHeader><SheetTitle>对齐理解</SheetTitle><SheetDescription>开始之前你确认过的理解和步骤。看完关掉，就回到刚才的地方。</SheetDescription></SheetHeader>
          <div className="px-4 pb-6">{review && <TaskConfirm id={id} review />}</div>
        </SheetContent>
      </Sheet>
      <Sheet open={!!viewing} onOpenChange={(v) => { if (!v) setViewStep(null); }}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl" data-testid="step-sheet">
          {viewing && (
            <>
              <SheetHeader>
                <SheetTitle>{viewing.step.title}</SheetTitle>
                <SheetDescription>第 {t.steps.indexOf(viewing.step) + 1} 步的产出。看完关掉，就回到刚才的地方。</SheetDescription>
              </SheetHeader>
              <div className="mt-4"><OutputCard output={viewing.output} stepTitle={viewing.step.title} kind={viewing.step.output} path={viewing.step.outputPath} done={viewing.step.status === "done" && !viewing.output.held} sample={t.sample} narrow /></div>
              {past.length > 1 && (
                <div className="mt-4 flex items-center justify-between gap-2">
                  <Button variant="outline" size="sm" disabled={viewAt <= 0} onClick={() => setViewStep(past[viewAt - 1]?.step.id ?? null)}><ChevronLeft className="size-4" />上一步</Button>
                  <span className="text-xs text-muted-foreground">{viewAt + 1} / {past.length}</span>
                  <Button variant="outline" size="sm" disabled={viewAt >= past.length - 1} onClick={() => setViewStep(past[viewAt + 1]?.step.id ?? null)}>下一步<ChevronRight className="size-4" /></Button>
                </div>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

// SOP 里写明“开始前要你补充”的步骤：在这张卡上直接写说明、引用知识库文件或附图片/文件，再让 AI 开始。填到一半会自动存着。
function InputBox({ taskId, decisionId, stepId, asked }: { taskId: string; decisionId: string; stepId: string; asked: string }) {
  const wb = useWorkbench();
  const [d, setD, clear] = useDraft(draftId(taskId, decisionId), { note: "", materialIds: [] as string[], images: [] as ImageRef[] });
  const empty = !d.note.trim() && !d.materialIds.length && !d.images.length;
  const go = async () => {
    const note = d.note.trim();
    const ok = await wb.act({
      type: "resolve", id: decisionId, option: "provided",
      ...(note ? { note } : {}),
      ...(d.materialIds.length ? { materialIds: d.materialIds } : {}),
      ...(d.images.length ? { images: d.images } : {}),
    }, note || d.materialIds.length || d.images.length ? [{ kind: "input", said: note || ATTACHED_ONLY, asked: asked.slice(0, 600), stepId, about: { ...(d.materialIds.length ? { materialIds: d.materialIds } : {}), ...(d.images.length ? { images: d.images.length } : {}) } }] : []);
    if (ok) clear();
  };
  return (
    <div className="mt-3 space-y-2">
      <p className="text-xs text-muted-foreground">第 0 步说的话和已挂载资料已经带给 AI，不用重复粘贴；没新补充可直接点下面开始。</p>
      <SupplementComposer inline label="你的补充" placeholder="写下补充说明…" value={d.note} onChange={(note) => setD({ note })} materialIds={d.materialIds} onMaterialIds={(materialIds) => setD({ materialIds })} images={d.images} onImages={(images) => setD({ images })} disabled={wb.busy}
        actions={<Button size="sm" disabled={wb.busy} onClick={() => void go()}>{empty ? "信息已够，直接开始" : "补充好了，开始做"}</Button>} />
    </div>
  );
}

// 每个要你表态的地方都在卡片上回答：AI 的问题分点列出、逐条可答（每条都能引用知识库、附文件）；资料里已有答案的先填好等你看一眼；
// 另有一行补充；填到一半自动存着；有待补充且写了内容时，优先引导重做避免误跳过。
function DecideBox({ taskId, decisionId, stepId, label, option, redoStep, hasGaps, gapCount, groups, onConfirmed }: { taskId: string; decisionId: string; stepId: string; label: string; option: string; redoStep: string | null; hasGaps: boolean; gapCount: number; groups: QuestionGroup[]; onConfirmed?: (stepId: string) => void }) {
  const wb = useWorkbench();
  const [d, setD, clearDraft] = useDraft(draftId(taskId, decisionId), { note: "", answers: {} as Record<string, string>, materialIds: [] as string[], images: [] as ImageRef[], qMats: {} as Record<string, string[]>, qImgs: {} as Record<string, ImageRef[]> });
  // 回答框里的内容：你写的优先；没动过的，用提问关卡按资料或你上次的回答填好的。
  const answers = { ...prefill(groups), ...d.answers };
  const attached = Object.fromEntries([...Object.keys(d.qMats), ...Object.keys(d.qImgs)].map((k) => [k, (d.qMats[k]?.length ?? 0) + (d.qImgs[k]?.length ?? 0) > 0]));
  const text = composeAnswers(groups, answers, d.note, undefined, attached);
  const total = questionCount(groups);
  const filled = groups.reduce((n, g) => n + Object.keys(g.settled ?? {}).length, 0);
  const materialIds = [...new Set([...d.materialIds, ...Object.values(d.qMats).flat()])].slice(0, 20);
  const images = [...d.images, ...Object.values(d.qImgs).flat()].slice(0, 3);
  const hasExtra = Boolean(text || materialIds.length || images.length);
  const preferRedo = Boolean(redoStep && hasGaps && hasExtra);
  const remarks = (extraKind: "redo" | "supplement") => answerRemarks(groups, answers, d.note, { stepId, extraKind, mats: d.qMats, imgs: Object.fromEntries(Object.entries(d.qImgs).map(([k, v]) => [k, v.length])) });
  const doResolve = async () => {
    if (await wb.act({
      type: "resolve", id: decisionId, option,
      ...(text ? { note: text } : {}),
      ...(materialIds.length ? { materialIds } : {}),
      ...(images.length ? { images } : {}),
    }, remarks("supplement"))) { clearDraft(); onConfirmed?.(stepId); }
  };
  const doRedo = async () => {
    if (!redoStep) return;
    if (await wb.act({
      type: "redo", stepId: redoStep, note: text,
      ...(materialIds.length ? { materialIds } : {}),
      ...(images.length ? { images } : {}),
    }, remarks("redo"))) clearDraft();
  };
  const redoTip = "重做会再用一次 AI 额度；只改某一张卡可以直接点卡片上的“补上”或铅笔。";
  let n = 0;
  return (
    <div className="mt-3 space-y-2.5">
      {total > 0 && (
        <div data-testid="question-list">
          <p className="text-xs font-medium text-attention-foreground">AI 想问你 {total} 件事，答几条带几条{filled > 0 ? ` · 其中 ${filled} 件已按资料或你上次的回答填好，你看一眼` : ""}</p>
          {groups.map((g, gi) => g.questions.length > 0 && (
            <div key={gi} className="mt-1.5">
              {g.from && <p className="mb-1 text-xs text-attention-foreground">前面「{g.from}」留下的</p>}
              <ol className="divide-y divide-attention/20 rounded-xl border border-attention/30 bg-card/70">
                {g.questions.map((q, qi) => { n += 1; const k = answerKey(gi, qi); const st = g.settled?.[String(qi)]; return (
                  <li key={k} className="grid gap-1.5 px-3 py-2 sm:grid-cols-2 sm:items-start sm:gap-3" data-testid="question-row">
                    <div className="min-w-0">
                      <p className="flex min-w-0 gap-2 text-sm leading-snug"><span className="mt-px shrink-0 text-xs tabular-nums text-attention-foreground">{n}</span><span className="min-w-0">{wb.mask(q)}</span></p>
                      {st && (answers[k] ?? "") === st.answer && (
                        <p className="mt-1 pl-4 text-xs text-muted-foreground" title={wb.mask(st.quote)} data-testid="settled-note">
                          {st.from === "material" ? <>已按资料{st.materialId ? <Link to="/materials" search={{ tab: "files" }} className="mx-0.5 text-primary underline-offset-4 hover:underline">《{st.title}》</Link> : null}填好：“{wb.mask(st.quote.slice(0, 60))}{st.quote.length > 60 ? "…" : ""}”</> : <>沿用你上次的回答（当时问的是：“{wb.mask(st.quote.slice(0, 40))}{st.quote.length > 40 ? "…" : ""}”）</>}
                        </p>
                      )}
                    </div>
                    <SupplementComposer inline label={`回答第 ${n} 个问题`} placeholder="你的回答…" maxLength={300} disabled={wb.busy}
                      value={answers[k] ?? ""} onChange={(v) => setD({ answers: { ...d.answers, [k]: v } })}
                      materialIds={d.qMats[k] ?? []} onMaterialIds={(ids) => setD({ qMats: { ...d.qMats, [k]: ids } })}
                      images={d.qImgs[k] ?? []} onImages={(imgs) => setD({ qImgs: { ...d.qImgs, [k]: imgs } })} />
                  </li>
                ); })}
              </ol>
            </div>
          ))}
        </div>
      )}
      <SupplementComposer
        inline
        label="补充意见"
        placeholder={total ? "还想补充的…（可不填）" : hasGaps ? "直接回答疑问，或补充要求…" : "补充意见（可不填）…"}
        value={d.note} onChange={(note) => setD({ note })}
        materialIds={d.materialIds} onMaterialIds={(ids) => setD({ materialIds: ids })}
        images={d.images} onImages={(imgs) => setD({ images: imgs })}
        disabled={wb.busy}
        actions={preferRedo ? (
          <>
            <Button size="sm" variant="outline" className="bg-card" disabled={wb.busy} onClick={() => void doResolve()}>{label}（不重做）</Button>
            <Button size="sm" title={redoTip} disabled={wb.busy || !hasExtra} onClick={() => void doRedo()}>按回答重做</Button>
          </>
        ) : (
          <>
            {redoStep && <Button size="sm" variant="outline" className="bg-card" title={redoTip} disabled={wb.busy || !hasExtra} onClick={() => void doRedo()}>按补充重做</Button>}
            <Button size="sm" disabled={wb.busy} onClick={() => void doResolve()}><Check className="size-3.5" />{label}</Button>
          </>
        )}
      />
      {gapCount > 0 && <p className="text-xs text-attention-foreground" title="在上面回答后重做，或点卡片上的“补上”；直接确认不会自动补齐。" data-testid="gap-warning">正文里还有 {gapCount} 处【待补充】，直接确认不会自动补齐</p>}
    </div>
  );
}

// 一份成果：里面有几个对象就是几张卡，每张可以单独改、单独让 AI 改、单独确认。
function OutputCard({ output, stepTitle, kind, path, done, sample, narrow = false }: { output: StepOutput; stepTitle: string; kind: string; path: string; done: boolean; sample: boolean; narrow?: boolean }) {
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
          {output.calls?.length ? (
            <details className="mt-2 text-xs text-muted-foreground" data-testid="external-calls">
              <summary className="cursor-pointer">外部调用记录 · {output.calls.length} 次</summary>
              <ul className="mt-1 space-y-0.5">{output.calls.map((c, i) => <li key={i}>{c.kind === "agent" ? `外部 Agent「${c.name}」产出` : c.kind === "connector" ? `外部工具「${c.name}」` : `读取 Skill「${c.name}」`} · {c.ok ? "成功" : "失败"} · {c.chars} 字 · {new Date(c.at).toLocaleString()}</li>)}</ul>
            </details>
          ) : null}
        </div>
        {done ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-success"><Check className="size-3.5" />已确认</span>
          : output.held ? <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-xs text-attention-foreground" data-testid="held-badge">{placeholders(output.content) ? `有 ${placeholders(output.content)} 处待补充` : "先占位做的"} · 等你一起看</span>
          : many ? <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{output.items.length} 张卡{checked ? ` · 已看过 ${checked}` : ""}</span>
          : canEdit && !editing && !output.items.length && <Button size="sm" variant="outline" className="shrink-0" onClick={() => { setDraft(output.content); setEditing(true); }}>修改</Button>}
      </div>
      {output.items.length ? (
        <ul className={`mt-4 grid gap-3 ${kind === "内容" && many && !narrow ? "lg:grid-cols-2" : ""}`} aria-label="成果卡片">
          {output.items.map((it, i) => <ItemCard key={it.id} item={it} index={i} stepId={output.stepId} canEdit={canEdit} done={done} single={!many} pics={kind === "内容"} />)}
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
function extractReviseInstruction(prompt: string): string {
  const m = prompt.match(/机主的修改要求：([\s\S]*?)(?:\n\n引用资料：|$)/);
  return (m?.[1] ?? prompt).trim();
}
function ItemCard({ item, index, stepId, canEdit, done, single, pics }: { item: OutputItem; index: number; stepId: string; canEdit: boolean; done: boolean; single: boolean; pics: boolean }) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const primaryTakeover = isPrimaryDeviceEngine(wb.primaryEngine) && !wb.task.sample;
  const { data: bridgeData } = useBridgeState(primaryTakeover);
  const dispatchReviseFn = useServerFn(dispatchTaskReviseFn);
  const cancelReviseFn = useServerFn(cancelBridgeJobFn);
  const jobs = bridgeData?.jobs ?? [];
  const activeReviseJob = activeJobForRevise(jobs, wb.currentId, stepId, index);
  const latestReviseJob = latestJobForRevise(jobs, wb.currentId, stepId, index);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);
  const prevReviseIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevReviseIdRef.current;
    if (prev && !activeReviseJob) {
      const settled = jobs.find((j) => j.id === prev);
      if (settled?.status === "failed") {
        setDismissedJobId(null);
        toast.error(settled.error ? `改卡失败：${settled.error.slice(0, 90)}` : "Antigravity 改卡未成功，已保留你的修改要求");
      } else {
        void wb.refresh().then(() => {
          setMode("view");
          setAsk("");
          setRefIds([]);
          setRefImages([]);
          void qc.invalidateQueries({ queryKey: ["task-chat", wb.currentId] });
        });
      }
    }
    prevReviseIdRef.current = activeReviseJob?.id ?? null;
  }, [activeReviseJob?.id, jobs]);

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
  const rewrite = async (said: string, mids = refIds, imgs = refImages, forceBuiltin = false) => {
    if ((!said.trim() && !mids.length && !imgs.length) || ai.busy) return;
    // 补上待补充：只填占位的地方，其余不动；你没提到的占位保留。
    const instruction = fill ? `用下面的信息（含附带的参考资料与图片）把正文里【待补充：……】的地方补上；资料里没有提到的【待补充】原样保留，不要猜；其他地方一个字都不改。信息：${said.trim() || "见附带的参考资料或图片"}` : said.trim();
    if (primaryTakeover && !forceBuiltin) {
      setAi({ busy: true, status: "正在转交 Antigravity 改卡…", proposal: null });
      try {
        await dispatchReviseFn({
          data: {
            taskId: wb.currentId,
            stepId,
            itemIndex: index,
            instruction,
            ...(mids.length ? { materialIds: mids } : {}),
            ...(imgs.length ? { images: imgs } : {}),
          },
        });
        await qc.invalidateQueries({ queryKey: ["bridge-state"] });
        void qc.invalidateQueries({ queryKey: ["task-chat", wb.currentId] });
        setDismissedJobId(null);
        toast.success("已交给 Antigravity 修改卡片（同时记入右侧任务对话）");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "派发改卡失败");
      } finally {
        setAi({ busy: false, status: "", proposal: null });
      }
      return;
    }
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
  // 让 AI 改 / 补上时写的那句话，采用时一起原样记下：针对哪张卡、当时的原文开头、附了什么。
  const said = (): RemarkInput[] => (mode === "ai" && (ask.trim() || refIds.length || refImages.length)
    ? [{ kind: fill ? "supplement" : "edit", said: (ask.trim() || ATTACHED_ONLY).slice(0, 2000), asked: fill ? "正文里的【待补充】" : "", stepId, about: { itemId: item.id, excerpt: `${item.title}：${plainText(item.body)}`.slice(0, 400), ...(refIds.length ? { materialIds: refIds.slice(0, 20) } : {}), ...(refImages.length ? { images: Math.min(refImages.length, 9) } : {}) } }]
    : []);
  const save = async (body: string, title?: string) => { if (await wb.act({ type: "editItem", stepId, itemId: item.id, body, ...(title ? { title } : {}) }, said())) { setMode("view"); setAi({ busy: false, status: "", proposal: null }); setAsk(""); setRefIds([]); setRefImages([]); } };
  return (
    <li className="rounded-xl border border-border bg-background p-4 text-sm" data-testid="item-card">
      <div className="flex items-start gap-2">
        <span className={`mt-1.5 size-2 shrink-0 rounded-full ${dot}`} aria-hidden />
        <p className="min-w-0 flex-1 font-medium">{!single && <span className="mr-1.5 text-xs font-normal text-muted-foreground">{index + 1}</span>}{wb.mask(item.title)}{item.edited && <span className="ml-2 inline-block whitespace-nowrap rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">你改的</span>}{gaps > 0 && <span className="ml-2 inline-block whitespace-nowrap rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">{gaps} 处待补充</span>}{item.refs && <SourceBadge subject="这一条" none={{ label: "未引用资料", text: "这一条没有引用知识库里的资料：依据的是你说的话、前面确认过的成果，或者 AI 自己的推断，请你核对。" }} basis={{ from: item.refs.length ? "material" : "guess", sources: item.refs }} />}</p>
        {mode === "view" && (
          <span className="flex shrink-0 items-center gap-1">
            {canEdit && gaps > 0 && wb.userId && <button type="button" aria-label={`补上 ${item.title} 的待补充`} onClick={() => { setFill(true); setMode("ai"); }} className="rounded-full border border-attention/40 bg-card px-2 py-0.5 text-xs hover:border-primary hover:text-primary">补上</button>}
            {canEdit && <button type="button" aria-label={`修改 ${item.title}`} title="修改" onClick={() => { setD({ title: item.title, body: item.body }); setMode("edit"); }} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><Pencil className="size-3.5" /></button>}
            {canEdit && wb.userId && <button type="button" aria-label={`让 AI 改 ${item.title}`} title="让 AI 改这一张" onClick={() => { setFill(false); setMode("ai"); }} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><Sparkles className="size-3.5" /></button>}
            {!wb.task.sample && wb.userId && item.body.trim().length > 0 && (
              <button
                type="button"
                data-testid="item-save-exemplar"
                disabled={wb.busy}
                title="作为标杆样张记进待确认调优"
                onClick={async () => {
                  const stTitle = wb.task.steps.find((x) => x.id === stepId)?.title ?? "";
                  const saved = await wb.saveMemory({
                    rule: `保留「${item.title}」的写法与结构节奏`,
                    rationale: "机主标记为标杆样张，待编辑微调后生效",
                    category: "表达语气",
                    signal: "positive",
                    exemplarRef: `task:${wb.currentId}:${stepId}:${item.id}`,
                    exemplarSnippet: plainText(item.body).slice(0, 800),
                    taskId: wb.currentId,
                    target: "preference",
                    status: "pending",
                    playbookId: wb.task.playbookId,
                    playbookTitle: wb.task.playbookTitle,
                    stepId,
                    stepTitle: stTitle,
                  });
                  if (saved) toast.success("已提交为待确认标杆样张，可在下方调优卡编辑确认");
                }}
                className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground hover:border-success/50 hover:text-success"
              >
                留作样张
              </button>
            )}
            {canEdit && !single && <button type="button" aria-label={`${item.ok ? "取消确认" : "确认"} ${item.title}`} aria-pressed={item.ok} title={item.ok ? "已看过，点一下取消" : "这一张没问题"} disabled={wb.busy} onClick={() => void wb.act({ type: "checkItem", stepId, itemId: item.id, ok: !item.ok })} className={`rounded-md p-1 hover:bg-muted ${item.ok ? "text-success" : "text-muted-foreground hover:text-success"}`}><Check className="size-3.5" /></button>}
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
      {(pics || !!item.images?.length) && mode !== "edit" && (wb.task.status === "running" || wb.task.status === "waiting" || !!item.images?.length) && (
        <div className="pl-4"><ItemImages stepId={stepId} itemId={item.id} title={wb.mask(item.title)} images={item.images ?? []} ask={!!item.imagesAsk} small locked={wb.task.status !== "running" && wb.task.status !== "waiting"} /></div>
      )}
      {(mode === "ai" || activeReviseJob) && (
        <div className="mt-3 rounded-lg bg-primary-soft p-3">
          {activeReviseJob ? (
            <div className="space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-primary" role="status">
                  <Loader2 className="size-3.5 shrink-0 animate-spin" />
                  <span>
                    {activeReviseJob.status === "queued"
                      ? activeReviseJob.queueReason || "Antigravity 排队改卡中…"
                      : activeReviseJob.progress || "Antigravity 正在修改这张卡片…"}
                    {activeReviseJob.conversationId && activeReviseJob.conversationId !== wb.currentId && (
                      <span className="ml-1.5 rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        会话 {activeReviseJob.conversationId.slice(0, 8)}
                      </span>
                    )}
                  </span>
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() =>
                      void cancelReviseFn({ data: { id: activeReviseJob.id } }).then(() =>
                        qc.invalidateQueries({ queryKey: ["bridge-state"] }),
                      )
                    }
                  >
                    中止
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2 text-xs"
                    onClick={async () => {
                      const savedReq = extractReviseInstruction(activeReviseJob.prompt || ask);
                      await cancelReviseFn({ data: { id: activeReviseJob.id } }).catch(() => undefined);
                      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
                      setMode("ai");
                      setAsk(savedReq);
                      void rewrite(savedReq, refIds, refImages, true);
                    }}
                  >
                    改用内置 DeepSeek
                  </Button>
                </div>
              </div>
              {activeReviseJob.prompt && (
                <p className="line-clamp-2 rounded bg-background/60 px-2 py-1 text-[11px] text-muted-foreground">
                  你的要求：{extractReviseInstruction(activeReviseJob.prompt)}
                </p>
              )}
            </div>
          ) : ai.proposal !== null ? (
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
      {!activeReviseJob && mode === "view" && latestReviseJob && latestReviseJob.id !== dismissedJobId && latestReviseJob.status === "failed" && (
        <div className="mt-3 space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs" role="alert">
          <div className="flex items-start justify-between gap-2">
            <span className="font-medium text-amber-800 dark:text-amber-200">
              上次 Antigravity 改卡未成功：{latestReviseJob.error || "外部会话执行失败"}
            </span>
            <button
              type="button"
              onClick={() => setDismissedJobId(latestReviseJob.id)}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label="收起改卡失败提示"
            >
              收起
            </button>
          </div>
          {latestReviseJob.prompt && (
            <p className="rounded bg-background/70 px-2 py-1 text-[11px] text-foreground/80">
              已保留你的要求：{extractReviseInstruction(latestReviseJob.prompt)}
            </p>
          )}
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                const req = extractReviseInstruction(latestReviseJob.prompt || "");
                setAsk(req);
                setMode("ai");
                void rewrite(req, [], [], false);
              }}
            >
              重新发给 Antigravity
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                const req = extractReviseInstruction(latestReviseJob.prompt || "");
                setAsk(req);
                setMode("ai");
                void rewrite(req, [], [], true);
              }}
            >
              改用内置 DeepSeek 重试
            </Button>
          </div>
        </div>
      )}
      {!activeReviseJob && mode === "view" && latestReviseJob && latestReviseJob.status === "done" && latestReviseJob.conversationId && latestReviseJob.conversationId !== wb.currentId && (
        <div className="mt-2 flex flex-wrap items-center gap-2 pl-4 text-[11px] text-muted-foreground">
          <span>上次由 Antigravity 会话</span>
          <button
            type="button"
            title={`点击复制完整 Antigravity 会话 ID：${latestReviseJob.conversationId}`}
            onClick={() => {
              void navigator.clipboard?.writeText(latestReviseJob.conversationId);
              toast.success(`已复制 Antigravity 会话 ID（${latestReviseJob.conversationId.slice(0, 8)}）`);
            }}
            className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:border-primary"
          >
            {latestReviseJob.conversationId.slice(0, 8)}
          </button>
          <span>完成改写（改稿记录已同步到右侧「步骤与 AI 对话」）</span>
        </div>
      )}
    </li>
  );
}
