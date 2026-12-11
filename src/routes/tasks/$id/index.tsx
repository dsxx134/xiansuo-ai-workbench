import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { PlaceholderText } from "@/components/workbench/DocArea";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { Activity, AlertCircle, ArrowLeft, BookOpen, Calendar, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Circle, History, Laptop, LayoutGrid, List, Loader2, Pause, Pencil, Play, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MaterialPicker } from "@/components/workbench/MaterialPicker";
import { HumanStepView } from "@/components/workbench/HumanStepView";
import { ItemCard } from "@/components/workbench/ItemCard";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { HUMAN_TEXT, deliverableOf, isHumanKind } from "@/lib/human-step";
import { TaskConfirm } from "@/components/workbench/TaskConfirm";
import { FanOutDispatchCard, ParentChildrenStrip, ParentTaskBreadcrumb } from "@/components/workbench/FanOutPanel";
import { AuditRepairLoopStrip } from "@/components/workbench/WorkbenchAuditCard";
import { ReviewPanel } from "@/components/workbench/ReviewPanel";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import { AiProgressCard, ScrollToBottomButton, TaskChatPanel } from "@/components/workbench/TaskChatPanel";
import { RemoteStepCard } from "@/components/workbench/RemoteStepCard";
import { useBridgeState } from "@/hooks/use-bridge-state";
import { activeJobForStep, isDeviceExecutor, isPrimaryDeviceEngine } from "@/lib/device-bridge";
import { useChatOpen, useWide } from "@/components/workbench/ChatPanel";
import { ATTACHED_ONLY, answerKey, answerRemarks, composeAnswers, prefill, prefillMaterials, questionCount, type QuestionGroup } from "@/lib/answers";
import { draftId } from "@/lib/drafts";
import { useDraft } from "@/hooks/use-draft";
import { changePlaybook } from "@/lib/workbench.functions";
import { aiStream } from "@/lib/ai-stream";
import { carriedOutputsForDecision, placeholders, stepDecisionGaps, type ImageRef, type StepOutput } from "@/lib/workbench-engine";
import { collectReferenceFallbackText, defaultOutputLayout, partitionOutputItems } from "@/lib/output-presentation";
import { WorkflowStatusPicker } from "@/components/workbench/bits";
import { parentRollupOf, stageOf, todayIso } from "@/lib/task-tree";
import { stepSkillsOf } from "@/lib/sop-skill";
import { systemSopKeyForPlaybook } from "@/lib/system-default-sops";
import { REPLAY_READONLY_TOAST, useIsReplayReadOnly } from "@/components/workbench/ReplayWorkbenchProvider";
import { formatTraceCode } from "@/lib/replay-trace";
import { layoutOf, stateOf, useTaskDetailStatus, useWorkbench } from "@/lib/workbench-store";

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
  return <TaskDetailPageContent id={id} />;
}

export function TaskDetailPageContent({ id: propId }: { id?: string } = {}) {
  const isReplayReadOnly = useIsReplayReadOnly();
  const wb = useWorkbench();
  const id = propId ?? wb.currentId ?? wb.activeTaskId;
  const detailStatus = useTaskDetailStatus();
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
  const { data: bridgeState } = useBridgeState(false, isReplayReadOnly ? null : wb.userId);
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
    if (!wb.hasTask) return;
    if (firstKey.current) { firstKey.current = false; return; }
    setBubbleOpen(true);
    document.getElementById("flow-now")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [flowKey, wb.hasTask]);

  if (!wb.hasTask) {
    if (detailStatus.taskId === id && detailStatus.status === "loading") {
      return (
        <div className="mx-auto max-w-xl px-8 py-24 text-center" role="status" data-testid="task-loading">
          <Loader2 className="mx-auto mb-3 size-5 animate-spin text-muted-foreground" />
          <p className="text-muted-foreground">正在加载这件事…</p>
        </div>
      );
    }
    if (detailStatus.taskId === id && detailStatus.status === "error") {
      return (
        <div className="mx-auto max-w-xl px-8 py-24 text-center" data-testid="task-load-error">
          <p className="text-muted-foreground">这件事没有加载成功，请重试。</p>
          <div className="mt-4 flex justify-center gap-2">
            <Button onClick={() => detailStatus.retry()}>重试</Button>
            <Button asChild variant="outline"><Link to="/">回首页</Link></Button>
          </div>
        </div>
      );
    }
    return (
      <div className="mx-auto max-w-xl px-8 py-24 text-center">
        <p className="text-muted-foreground">没找到这件事。</p>
        <Button asChild className="mt-4"><Link to="/">回首页</Link></Button>
      </div>
    );
  }
  // 第 0 步：对齐理解。和后面每一步同一个页面、同一个长相。
  if (t.status === "confirming") return <TaskConfirm key={id} id={id} />;

  const doing = t.steps.find((s) => s.status === "doing");
  const doingHasOutput = Boolean(doing && t.outputs.some((o) => o.stepId === doing.id));
  const doingActiveRemoteJob = doing ? activeJobForStep(bridgeState?.jobs ?? [], id, doing.id) : null;
  const remoteCardAutoShown = Boolean(
    !t.sample &&
      t.status === "running" &&
      doing &&
      !isHumanKind(doing.kind) &&
      ((!doingHasOutput && (isPrimaryDeviceEngine(wb.primaryEngine) || isDeviceExecutor(doing.executor))) ||
        doingActiveRemoteJob),
  );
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
  const focusRightSession = () => {
    setReview(false);
    setViewStep(null);
    setOpenCard(null);
    setChatOpen(true);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        const target =
          document.querySelector<HTMLElement>('[data-testid="agent-canvas-bar"]') ??
          document.querySelector<HTMLElement>('[data-testid="task-chat"]');
        target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
  };
  const progress = t.status === "done" ? `${t.steps.length} 步都做完了` : `第 ${stepNo} 步，共 ${t.steps.length} 步${doing ? `：${doing.title}` : ""}`;
  const generating = wb.ai.active && !!doing && !t.outputs.some((o) => o.stepId === doing.id);
  const hasChildren = !t.sample && wb.tasks.some((r) => wb.kb.taskMeta[r.id]?.parentId === id);
  const fanOutReviewStepId = past.find((x) => x.step.fanOut?.enabled)?.step.id ?? past[past.length - 1]?.step.id ?? null;
  const headline = t.status === "done"
    ? (hasChildren ? "批次规划已完成，按日推进名下 L2 子任务" : "全部完成，成果已挂在任务清单里这件事下面")
    : human ? `轮到你了：${human.step.title}`
    : t.status === "waiting" ? (pending[0]?.title ?? "等你看一眼再继续")
    : t.error ? "这一步没有完成，已停住"
    : t.paused ? "已暂停" : `正在${doing?.title ?? "准备下一步"}`;
  const title = wb.tasks.find((x) => x.id === id)?.title ?? "";
  const sopLive = !!t.playbookId && wb.playbooks.some((p) => p.id === t.playbookId);
  const keepAsPlaybook = async () => {
    if (isReplayReadOnly) { toast.info(REPLAY_READONLY_TOAST); return; }
    try {
      await savePlaybook({ data: { title: (t.playbookTitle || wb.tasks.find((x) => x.id === id)?.title || "新的SOP").slice(0, 120), steps: t.steps.map(({ status: _status, ...s }) => s), note: "从一件做完的事存下来，待审定" } });
      await wb.refresh(); setSaved(true); toast.success("已存为业务 SOP，下次遇到类似的事会自动用它");
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有保存成功"); }
  };

  const stepOfDecision = (d: (typeof pending)[number]) => t.steps.find((s) => d.id === `confirm-${s.id}` || d.id === `input-${s.id}`)?.id;
  const canChat = !t.sample && !!wb.userId && !isReplayReadOnly;
  // 每一步确认后，AI 主动过一遍你在这一步里说的话，看有没有值得沉淀的；有就多一行提示，不打断流程。失败不重试，原话照留。
  const afterConfirm = (stepId: string) => {
    if (isReplayReadOnly) return;
    void aiStream("/api/tune", { mode: "step", taskId: id, stepId }, {}).then(async (r) => {
      const n = (r as { created?: unknown[] }).created?.length ?? 0;
      if (n) { await wb.refresh(); setLearned({ n, text: (r as { reply?: string }).reply ?? "" }); }
    }).catch(() => undefined);
  };
  // 回答就在卡片上：AI 的问题分点列出（这一步的 + 前面几步先占位留下的），各有一个回答框。
  const decisionBox = (d: (typeof pending)[number]) => {
    const step = t.steps.find((s) => `confirm-${s.id}` === d.id);
    const out = step ? t.outputs.find((o) => o.stepId === step.id) : undefined;
    const { currentStepGaps, carriedHeldGaps, currentNeedsRedo } = stepDecisionGaps(t, step?.id);
    const groups: QuestionGroup[] = step ? [
      ...(out?.questions.length ? [{ from: "", questions: out.questions, settled: out.settled, stepId: step.id }] : []),
      ...carriedOutputsForDecision(t, d, step.id).map((o) => ({ from: t.steps.find((x) => x.id === o.stepId)?.title ?? o.title, questions: o.questions, settled: o.settled, stepId: o.stepId })),
    ] : [];
    const sid = stepOfDecision(d) ?? "";
    return { groups, box: d.kind === "input" ? <InputBox taskId={id} decisionId={d.id} stepId={sid} asked={d.context} /> : <DecideBox taskId={id} decisionId={d.id} stepId={sid} label={d.options[0]?.label ?? "确认"} option={d.options[0]?.id ?? "confirm"} redoStep={step && !t.sample && out ? step.id : null} hasGaps={currentNeedsRedo} gapCount={currentStepGaps} carriedGapCount={carriedHeldGaps} groups={groups} {...(canChat ? { onConfirmed: afterConfirm } : {})} /> };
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
                <p className="text-xs text-muted-foreground">{s.status === "done" ? (t.outputs.some((o) => o.stepId === s.id && o.held) ? (t.outputs.some((o) => o.stepId === s.id && o.held && placeholders(o.content) > 0) ? "已做，有待补充" : "已补齐，待确认") : "已完成") : s.status === "doing" ? (t.status === "waiting" ? "等你确认" : "正在做") : "接下来"}</p>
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
          {!t.sample && id && !isReplayReadOnly && (() => {
            const replayStepIndex = t.status === "done" ? t.steps.length + 1 : at >= 0 ? at + 1 : t.steps.length + 1;
            const replayCode = formatTraceCode({ kind: "task_virtual", taskId: id, stepIndex: replayStepIndex });
            return (
              <Link
                to="/replay/$code"
                params={{ code: replayCode }}
                title={`打开历史回放时间线（索引码：${replayCode}）`}
                data-testid="task-replay-link"
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary"
              >
                <History className="size-3.5" />
                <span>历史回放</span>
                <span className="hidden font-mono text-[10px] text-muted-foreground/80 sm:inline">{replayCode}</span>
              </Link>
            );
          })()}
          {!t.sample && <ParentTaskBreadcrumb taskId={id} />}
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
        {!t.sample && systemSopKeyForPlaybook(t.playbookId ?? "", wb.kb.systemDefaultSops) === "audit" && <AuditRepairLoopStrip />}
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
          {!t.sample && t.status === "running" && doing && !isHumanKind(doing.kind) && !doingHasOutput && (bridgeState?.devices.length ?? 0) > 0 && !remoteOpen && !remoteCardAutoShown && (
            <Button variant="outline" size="sm" disabled={wb.busy} onClick={() => setRemoteOpen(true)} data-testid="task-remote-open">
              <Laptop className="size-4" />交给远程设备
            </Button>
          )}
          {t.status === "done" && hasChildren && fanOutReviewStepId && (
            <Button variant="outline" size="sm" data-testid="l1-review-outputs" onClick={() => setViewStep(fanOutReviewStepId)}>回看已拍板成果</Button>
          )}
          {t.status === "done" && (
            hasChildren
              ? <Button asChild variant="outline" size="sm"><Link to="/tasks">回任务清单</Link></Button>
              : <Button asChild><Link to="/tasks">回任务清单看成果</Link></Button>
          )}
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
        {t.paused && !t.error && t.status === "running" && !remoteCardAutoShown && !remoteOpen && <p className="mt-6 rounded-xl bg-muted p-4 text-sm text-muted-foreground">这件事现在停着。点“继续”后 AI 才会接着做下一步。</p>}
        {!t.sample && doing && !isHumanKind(doing.kind) && t.status === "running" && (
          <RemoteStepCard
            taskId={id}
            revision={wb.tasks.find((x) => x.id === id)?.revision ?? 0}
            step={doing}
            paused={t.paused}
            working={t.working}
            hasOutput={doingHasOutput}
            forceShow={remoteOpen}
            onHide={() => setRemoteOpen(false)}
            mappedToRightSession={!isReplayReadOnly}
            onFocusRightSession={focusRightSession}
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
        currentStepId={doing?.id}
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
function DecideBox({ taskId, decisionId, stepId, label, option, redoStep, hasGaps, gapCount, carriedGapCount = 0, groups, onConfirmed }: { taskId: string; decisionId: string; stepId: string; label: string; option: string; redoStep: string | null; hasGaps: boolean; gapCount: number; carriedGapCount?: number; groups: QuestionGroup[]; onConfirmed?: (stepId: string) => void }) {
  const wb = useWorkbench();
  const [d, setD, clearDraft] = useDraft(draftId(taskId, decisionId), { note: "", answers: {} as Record<string, string>, materialIds: [] as string[], images: [] as ImageRef[], qMats: {} as Record<string, string[]>, qImgs: {} as Record<string, ImageRef[]> });
  const prefilledMats = useMemo(() => prefillMaterials(groups), [groups]);
  const effectiveQMats = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const k of new Set([...Object.keys(prefilledMats), ...Object.keys(d.qMats)])) {
      out[k] = d.qMats[k] !== undefined ? d.qMats[k]! : (prefilledMats[k] ?? []);
    }
    return out;
  }, [prefilledMats, d.qMats]);
  // 回答框里的内容：你写的优先；没动过的，用提问关卡按资料、全库建议或你上次的回答填好的。
  const answers = { ...prefill(groups), ...d.answers };
  const attached = Object.fromEntries(
    [...new Set([...Object.keys(effectiveQMats), ...Object.keys(d.qImgs)])].map((k) => [
      k,
      (effectiveQMats[k]?.length ?? 0) + (d.qImgs[k]?.length ?? 0) > 0,
    ]),
  );
  const text = composeAnswers(groups, answers, d.note, undefined, attached);
  const total = questionCount(groups);
  const filled = groups.reduce((n, g) => n + Object.keys(g.settled ?? {}).length, 0);
  const materialIds = [...new Set([...d.materialIds, ...Object.values(effectiveQMats).flat()])].slice(0, 20);
  const images = [...d.images, ...Object.values(d.qImgs).flat()].slice(0, 3);
  const hasExtra = Boolean(text || materialIds.length || images.length);
  const preferRedo = Boolean(redoStep && hasGaps && hasExtra);
  const remarks = (extraKind: "redo" | "supplement") =>
    answerRemarks(groups, answers, d.note, {
      stepId,
      extraKind,
      mats: effectiveQMats,
      imgs: Object.fromEntries(Object.entries(d.qImgs).map(([k, v]) => [k, v.length])),
    });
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
                {g.questions.map((q, qi) => { n += 1; const k = answerKey(gi, qi); const st = g.settled?.[String(qi)]; const qMatIds = effectiveQMats[k] ?? []; const suggestedTitles = st?.recommendedTitles?.length ? st.recommendedTitles : st?.title ? [st.title] : []; return (
                  <li key={k} className="grid gap-1.5 px-3 py-2 sm:grid-cols-2 sm:items-start sm:gap-3" data-testid="question-row">
                    <div className="min-w-0">
                      <p className="flex min-w-0 gap-2 text-sm leading-snug"><span className="mt-px shrink-0 text-xs tabular-nums text-attention-foreground">{n}</span><span className="min-w-0">{wb.mask(q)}</span></p>
                      {st && (answers[k] ?? "") === st.answer && (
                        <p className="mt-1 pl-4 text-xs text-muted-foreground" title={wb.mask(st.quote)} data-testid="settled-note">
                          {st.from === "material" ? (
                            <>
                              已按知识库
                              {st.materialId ? (
                                <Link to="/materials" search={{ tab: "files" }} className="mx-0.5 text-primary underline-offset-4 hover:underline">
                                  《{st.title}》
                                </Link>
                              ) : st.title ? (
                                <>《{st.title}》</>
                              ) : null}
                              自动填好（可改）{st.quote ? <>：“{wb.mask(st.quote.slice(0, 60))}{st.quote.length > 60 ? "…" : ""}”</> : null}
                            </>
                          ) : st.from === "suggested" ? (
                            <>
                              AI 按知识库
                              {suggestedTitles.map((rt, ri) => (
                                <Link key={`${rt}-${ri}`} to="/materials" search={{ tab: "files" }} className="mx-0.5 text-primary underline-offset-4 hover:underline">
                                  《{rt}》
                                </Link>
                              ))}
                              预填建议并已自动引用（不合适可直接改或移掉引用）
                            </>
                          ) : (
                            <>
                              沿用你上次的回答（当时问的是：“{wb.mask(st.quote.slice(0, 40))}{st.quote.length > 40 ? "…" : ""}”）
                            </>
                          )}
                        </p>
                      )}
                    </div>
                    <SupplementComposer inline label={`回答第 ${n} 个问题`} placeholder="你的回答…" maxLength={300} disabled={wb.busy}
                      value={answers[k] ?? ""} onChange={(v) => setD({ answers: { ...d.answers, [k]: v } })}
                      materialIds={qMatIds} onMaterialIds={(ids) => setD({ qMats: { ...d.qMats, [k]: ids } })}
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
      {gapCount > 0 ? (
        <p className="text-xs text-attention-foreground" title="在上面回答后重做，或点卡片上的“补上”；直接确认不会自动补齐。" data-testid="gap-warning">本步正文里还有 {gapCount} 处【待补充】，直接确认不会自动补齐</p>
      ) : carriedGapCount > 0 ? (
        <p className="text-xs text-muted-foreground" title="这些占位留在前面的暂存卡片里，重做当前步骤不会改动前序卡片；确认这一步即可直接推进。" data-testid="gap-warning">前面暂存步骤留有 {carriedGapCount} 处旧【待补充】（重做本步不会改前序卡片；如无需再补，直接点「{label}」即可推进）</p>
      ) : null}
    </div>
  );
}

// 一份成果：里面有几个对象就是几张卡，每张可以单独改、单独让 AI 改、单独确认。
// 当同级成果卡里混入「排期表 / 总览表」或卡片带排期时间时，把排期总览收成顶部时间轴条，不与单条卡片并列；多卡支持画册 / 列表切换。
function OutputCard({ output, stepTitle, kind, path, done, sample, narrow = false }: { output: StepOutput; stepTitle: string; kind: string; path: string; done: boolean; sample: boolean; narrow?: boolean }) {
  const wb = useWorkbench();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(output.content);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const canEdit = !done && !wb.demoMode;
  const { peers, overviews, audits, scheduleSlots } = useMemo(() => partitionOutputItems(output.items), [output.items]);
  const defaultLayout = useMemo(() => defaultOutputLayout(peers, kind, narrow), [peers, kind, narrow]);
  const [layoutPref, setLayoutPref] = useState<"gallery" | "list" | null>(null);
  const activeLayout: "gallery" | "list" = narrow ? "list" : (layoutPref ?? defaultLayout);
  const many = peers.length > 1;
  const checked = peers.filter(({ item }) => item.ok).length;
  const showScheduleStrip = overviews.length > 0 || scheduleSlots.length >= 2;
  const referenceFallbackText = useMemo(
    () => collectReferenceFallbackText(wb.task.input, wb.task.steps, wb.task.outputs, output.stepId),
    [wb.task.input, wb.task.outputs, wb.task.steps, output.stepId],
  );
  const summaryText = (output.summary ?? "").trim();
  const longSummary = summaryText.length > 90;
  const jumpToCard = (itemId: string) => {
    setHighlightId(itemId);
    document.getElementById(`item-card-${itemId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => setHighlightId((cur) => (cur === itemId ? null : cur)), 2200);
  };
  return (
    <article className={`@container rounded-2xl border bg-card p-3.5 sm:p-5 ${done ? "border-border" : "border-attention/50"}`} aria-label={output.title}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs text-muted-foreground">{stepTitle} · {kind}{sample ? " · 示例内容" : ""}{path ? ` · 存到 知识库 / ${path}` : ""}</p>
            {output.engineLabel && (
              <span
                data-testid="output-engine-badge"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                  output.engineLabel.includes("Antigravity")
                    ? "border-primary/30 bg-primary-soft text-primary"
                    : "border-border bg-muted/60 text-muted-foreground"
                }`}
              >
                {output.engineLabel.includes("Antigravity") ? <Laptop className="size-2.5" /> : <Sparkles className="size-2.5" />}
                {output.engineLabel}
              </span>
            )}
          </div>
          <h3 className="mt-0.5 font-semibold">{wb.mask(output.title)}</h3>
          {summaryText && (
            <div className="mt-1">
              <p className={`text-sm text-muted-foreground ${longSummary && !summaryOpen ? "line-clamp-2" : ""}`}>{wb.mask(output.summary)}</p>
              {longSummary && (
                <button type="button" onClick={() => setSummaryOpen((v) => !v)} className="mt-0.5 text-xs text-primary hover:underline">
                  {summaryOpen ? "收起说明" : "展开说明"}
                </button>
              )}
            </div>
          )}
          {output.calls?.length ? (
            <details className="mt-2 text-xs text-muted-foreground" data-testid="external-calls">
              <summary className="cursor-pointer">外部调用记录 · {output.calls.length} 次</summary>
              <ul className="mt-1 space-y-0.5">{output.calls.map((c, i) => <li key={i}>{c.kind === "agent" ? `外部 Agent「${c.name}」产出` : c.kind === "connector" ? `外部工具「${c.name}」` : `读取 Skill「${c.name}」`} · {c.ok ? "成功" : "失败"} · {c.chars} 字 · {new Date(c.at).toLocaleString()}</li>)}</ul>
            </details>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {many && !narrow && (
            <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs" role="group" aria-label="成果展示方式" data-testid="output-view-toggle">
              <button
                type="button"
                aria-pressed={activeLayout === "gallery"}
                onClick={() => setLayoutPref("gallery")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${activeLayout === "gallery" ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"}`}
              >
                <LayoutGrid className="size-3" />画册
              </button>
              <button
                type="button"
                aria-pressed={activeLayout === "list"}
                onClick={() => setLayoutPref("list")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${activeLayout === "list" ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"}`}
              >
                <List className="size-3" />列表
              </button>
            </div>
          )}
          {done ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-success"><Check className="size-3.5" />已确认</span>
            : output.held ? <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-xs text-attention-foreground" data-testid="held-badge">{placeholders(output.content) ? `有 ${placeholders(output.content)} 处待补充` : "先占位做的"} · 等你一起看</span>
            : many ? <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{peers.length} 张卡{checked ? ` · 已看过 ${checked}` : ""}</span>
            : canEdit && !editing && !output.items.length && <Button size="sm" variant="outline" className="shrink-0" onClick={() => { setDraft(output.content); setEditing(true); }}>修改</Button>}
        </div>
      </div>

      {showScheduleStrip && (
        <div className="mt-4 rounded-xl border border-border/80 bg-muted/35 p-3" data-testid="output-schedule-strip">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Calendar className="size-3.5 text-primary" />
              排期总览{scheduleSlots.length ? `（共 ${scheduleSlots.length} 个排期点，点击定位到对应卡片）` : ""}
            </p>
            {overviews.length > 0 && (
              <button
                type="button"
                aria-expanded={overviewOpen}
                onClick={() => setOverviewOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <ChevronDown className={`size-3 transition-transform ${overviewOpen ? "rotate-180" : ""}`} />
                {overviewOpen ? "收起排期附表" : `展开排期附表（${overviews[0]?.item.title ?? "总览"}）`}
              </button>
            )}
          </div>
          {scheduleSlots.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {scheduleSlots.map((slot, si) => (
                <button
                  key={slot.itemId}
                  type="button"
                  onClick={() => jumpToCard(slot.itemId)}
                  className={`inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors hover:border-primary/60 hover:bg-card ${
                    highlightId === slot.itemId
                      ? "border-primary bg-primary-soft/50 text-foreground"
                      : slot.ok
                        ? "border-success/35 bg-card text-foreground"
                        : "border-border/80 bg-card/80 text-foreground"
                  }`}
                >
                  <span className="shrink-0 font-semibold tabular-nums text-primary">{slot.when}</span>
                  <span className="text-muted-foreground">·</span>
                  <span className="max-w-44 truncate font-medium">#{si + 1} {wb.mask(slot.title)}</span>
                  {slot.platforms[0] && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{slot.platforms[0]}</span>
                  )}
                </button>
              ))}
            </div>
          )}
          {overviews.length > 0 && overviewOpen && (
            <ul className="mt-3 space-y-2 border-t border-border/60 pt-3" aria-label="排期与总览附表">
              {overviews.map(({ item, index }) => (
                <ItemCard key={item.id} item={item} index={index} stepId={output.stepId} canEdit={canEdit} done={done} single pics={false} layout="list" parentEngineLabel={output.engineLabel} />
              ))}
            </ul>
          )}
        </div>
      )}

      {peers.length ? (
        <ul className={`mt-4 grid ${activeLayout === "gallery" && many && !narrow ? "gap-4 @[620px]:grid-cols-2" : "gap-3"}`} aria-label="成果卡片">
          {peers.map(({ item, index }) => (
            <ItemCard
              key={item.id}
              item={item}
              index={index}
              stepId={output.stepId}
              canEdit={canEdit}
              done={done}
              single={!many}
              pics={kind === "内容" || activeLayout === "gallery" || Boolean(item.images?.length)}
              layout={activeLayout}
              highlighted={highlightId === item.id}
              parentEngineLabel={output.engineLabel}
              referenceFallbackText={referenceFallbackText}
              allowPlainReferenceFallback={kind === "内容" && !many}
            />
          ))}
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

      {audits.length > 0 && (
        <details className="group mt-3 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2 text-xs" data-testid="output-audits-fold">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-muted-foreground hover:text-foreground">
            <span className="font-medium">
              ▸ 对照与合规核查留痕（{audits.length} 份 · {audits.map((a) => wb.mask(a.item.title)).join(" / ")}）
            </span>
            <span className="shrink-0 text-[11px] text-primary group-open:hidden">查看留痕</span>
            <span className="hidden shrink-0 text-[11px] text-primary group-open:inline">收起</span>
          </summary>
          <ul className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5" aria-label="核查与留痕附卡">
            {audits.map(({ item, index }) => (
              <ItemCard
                key={item.id}
                item={item}
                index={index}
                stepId={output.stepId}
                canEdit={canEdit}
                done={done}
                single
                pics={false}
                layout="list"
                parentEngineLabel={output.engineLabel}
              />
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}
