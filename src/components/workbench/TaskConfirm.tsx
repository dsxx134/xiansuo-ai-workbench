import { SourceBadge } from "./SourceBadge";
import { DeliverableDestBadge } from "./DeliverableDestBadge";
import { ParentChildrenStrip } from "./FanOutPanel";
import { useSavedSkills } from "./SkillsBoard";
import type { LineBasis } from "@/lib/workbench-engine";
import { resolveDeliverableDests } from "@/lib/deliverable-dest";
import { Link } from "@tanstack/react-router";
import { AlertCircle, ArrowLeft, BookOpen, Check, ChevronDown, Circle, Clock3, FileOutput, FolderPlus, Hand, HelpCircle, Laptop, LayoutGrid, Loader2, Pencil, Search, ShieldAlert, Sparkles, Square, UserCheck, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { useBridgeState } from "./DeviceBridgeCard";
import { cancelBridgeJobFn, dispatchTaskUnderstandFn } from "@/lib/bridge.functions";
import { activeJobForUnderstand, isPrimaryDeviceEngine } from "@/lib/device-bridge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CategoryPicker } from "@/components/workbench/CategoryPicker";
import { MaterialPicker } from "@/components/workbench/MaterialPicker";
import { SopFlow } from "@/components/workbench/SopFlow";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import { AiProgressCard, ScrollToBottomButton, TaskChatPanel } from "@/components/workbench/TaskChatPanel";
import { useChatOpen, useWide } from "@/components/workbench/ChatPanel";
import { searchSopsByMeaning } from "@/lib/sop-search.functions";
import { answerKey, answerRemarks, composeAnswers, type QuestionGroup } from "@/lib/answers";
import { draftId } from "@/lib/drafts";
import { useDraft } from "@/hooks/use-draft";
import type { ImageRef, TaskState } from "@/lib/workbench-engine";
import { WorkflowStatusPicker } from "@/components/workbench/bits";
import { parentRollupOf, stageOf, todayIso } from "@/lib/task-tree";
import { skillRefKey, type SkillRef } from "@/lib/skills";
import { detectSpecificSopNameWarning, generalizeSopName, stepSkillsOf } from "@/lib/sop-skill";
import { layoutOf, materialName, materialPath, stateOf, useWorkbench } from "@/lib/workbench-store";

// 对齐理解是一件事的第 0 步，和后面每一步一个长相：单列一条流，决定卡在页面里就地回答，底部步骤条贴着聊天框。
// review：这件事已经开始后回看当时的理解，只读、只有内容，不带页头和决定区。
export function TaskConfirm({ id, review = false }: { id: string; review?: boolean }) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const t = wb.task;
  const taskRev = wb.tasks.find((x) => x.id === id)?.revision ?? 0;
  const primaryTakeover = isPrimaryDeviceEngine(wb.primaryEngine) && !t.sample && !!wb.userId;
  const { data: bridge } = useBridgeState(primaryTakeover && !t.understanding.ready);
  const dispatchUnderstand = useServerFn(dispatchTaskUnderstandFn);
  const cancelBridgeJob = useServerFn(cancelBridgeJobFn);
  const [forcedBuiltin, setForcedBuiltin] = useState(false);
  const autoTriedRef = useRef("");
  const prevUnderstandJobRef = useRef<string | null>(null);
  const understandJob = activeJobForUnderstand(bridge?.jobs ?? [], id);
  const lastFailedUnderstand = (bridge?.jobs ?? []).find(
    (j) => j.kind === "task_understand" && j.taskId === id && (j.status === "failed" || j.status === "cancelled"),
  );

  // 主 AI 引擎切到 Antigravity 时，自动向默认设备派发理解（不重复触发，失败或中止后停住等人点）
  useEffect(() => {
    if (!primaryTakeover || forcedBuiltin || t.understanding.ready || t.error || t.working || wb.ai.active || understandJob || lastFailedUnderstand) return;
    const key = `${id}:${taskRev}`;
    if (autoTriedRef.current === key) return;
    autoTriedRef.current = key;
    void dispatchUnderstand({ data: { taskId: id, revision: taskRev } })
      .then(() => qc.invalidateQueries({ queryKey: ["bridge-state"] }))
      .catch((e) => {
        toast.error(e instanceof Error ? e.message : "派发 Antigravity 理解失败");
      });
  }, [primaryTakeover, forcedBuiltin, t.understanding.ready, t.error, t.working, wb.ai.active, understandJob?.id, lastFailedUnderstand?.id, id, taskRev]);

  // 当 Antigravity 交回理解后立刻拉取最新任务状态
  useEffect(() => {
    const prev = prevUnderstandJobRef.current;
    if (prev && !understandJob) void wb.refresh();
    prevUnderstandJobRef.current = understandJob?.id ?? null;
  }, [understandJob?.id]);
  // 填到一半的补充自动存着，切页面回来还在。
  const [draft, setDraft, clearDraft] = useDraft(draftId(id, review ? "confirm-review" : "confirm"), { extra: "", mats: [] as string[], imgs: [] as ImageRef[], ans: {} as Record<string, string> });
  const extra = draft.extra; const extraMats = draft.mats; const extraImgs = draft.imgs;
  const setExtra = (v: string) => setDraft({ extra: v }); const setExtraMats = (v: string[]) => setDraft({ mats: v }); const setExtraImgs = (v: ImageRef[]) => setDraft({ imgs: v });
  const u = t.understanding;
  const [chatOpen, setChatOpen] = useChatOpen(true);
  const [openCard, setOpenCard] = useState<string | null>(null);
  const [bubbleOpen, setBubbleOpen] = useState(true);
  const [flashStep, setFlashStep] = useState<number | null>(null);
  const [flashAsk, setFlashAsk] = useState(false);
  const wide = useWide();
  const { data: savedSkills } = useSavedSkills();
  const locked = review || t.status !== "confirming";
  const selectedMaterials = wb.materials.filter((m) => t.materialIds.includes(m.id));
  const editable = !locked && !t.sample && !wb.demoMode;
  const sopReady = t.sample || (!!t.playbookId && !t.sopDirty) || (t.sopSource === "skill" && !t.sopDirty && t.steps.length > 0);
  const usedIn = (mid: string) => t.steps.flatMap((s, i) => ((t.stepMaterials[s.id] ?? []).includes(mid) ? [i + 1] : []));
  const hasExtra = !!extra.trim() || extraMats.length > 0 || extraImgs.length > 0;
  const firstStepAsk = !t.sample && t.steps[0] && t.steps[0].kind === "work" && t.steps[0].ask.trim() && t.satisfiedAsks?.[t.steps[0].id]?.mode !== "skip" ? t.steps[0] : null;
  const laterStepAsks = t.sample
    ? []
    : t.steps.map((s, idx) => ({ s, idx })).filter(({ s, idx }) => idx > 0 && s.kind === "work" && s.ask.trim() && t.satisfiedAsks?.[s.id]?.mode !== "skip");
  const deliverableDests = resolveDeliverableDests(u.deliverables, {
    steps: t.steps,
    playbookTitle: t.playbookTitle,
    kbPaths: wb.kbPaths,
    skills: savedSkills ?? [],
  });
  const locateStep = (stepIndex: number) => {
    const el = document.getElementById(`confirm-step-${stepIndex + 1}`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashStep(stepIndex);
    window.setTimeout(() => setFlashStep((cur) => (cur === stepIndex ? null : cur)), 1800);
  };
  const focusRightStepAsk = () => {
    setChatOpen(true);
    setBubbleOpen(true);
    setFlashAsk(true);
    window.setTimeout(() => setFlashAsk(false), 1800);
    window.setTimeout(() => {
      const box = document.getElementById("confirm-step-ask-box") ?? document.getElementById("decide-card");
      box?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      const ta = document.querySelector<HTMLTextAreaElement>("#decide-card textarea");
      ta?.focus();
    }, 120);
  };
  const supplement = async () => {
    if (await wb.act({
      type: "supplement", value: extra.trim(),
      ...(extraMats.length ? { materialIds: extraMats } : {}),
      ...(extraImgs.length ? { images: extraImgs } : {}),
    }, [{ kind: "supplement", said: extra.trim() || "见我附上的资料", asked: u.question ?? "", stepId: "", about: { ...(extraMats.length ? { materialIds: extraMats } : {}), ...(extraImgs.length ? { images: extraImgs.length } : {}) } }])) clearDraft();
  };
  // AI 一次问了几个问题时：逐条回答，一起提交；只答了的几条会带上，没答的不出现。
  const qs = u.question ? [u.question, ...(u.more ?? [])] : [];
  const group: QuestionGroup[] = [{ from: "", questions: qs, stepId: "" }];
  const ans = draft.ans; const setAns = (k: string, v: string) => setDraft({ ans: { ...ans, [k]: v } });
  const answered = qs.filter((_q, i) => (ans[answerKey(0, i)] ?? "").trim()).length;
  const submitAnswers = async () => {
    const value = composeAnswers(group, ans, "", 5000);
    if (!value) return;
    if (await wb.act({ type: "answer", value }, answerRemarks(group, ans, "", { stepId: "", extraKind: "supplement" }))) setDraft({ ans: {} });
  };
  const title = wb.tasks.find((x) => x.id === id)?.title ?? "";
  const needAnswer = u.ready && !!u.question && !t.answer;
  const canStart = u.ready && !needAnswer && sopReady;
  const hint = !u.ready ? "AI 讲清理解后，你确认了才会开始。" : needAnswer ? (qs.length > 1 ? "先回答上面的问题并点「提交回答」（第 1 个必须答），再开始。" : "先回答上面这个问题，再开始。") : !sopReady ? "先在上面把步骤定成你的 SOP，再开始产出。" : "都没问题就可以开始了。对外发布、联系客户、花钱之前一定会再问你。";

  const content = (
    <>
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
            <AiProgressCard status={wb.ai.status || "正在理解你说的话…"} text={wb.ai.text} trace={wb.ai.trace} mask={wb.mask} />
          ) : understandJob ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-medium text-primary">
                  {understandJob.status === "queued" ? <Clock3 className="size-4" /> : <Loader2 className="size-4 animate-spin" />}
                  <span>
                    {understandJob.status === "queued"
                      ? `Antigravity（${understandJob.deviceName}）· ${understandJob.queueReason || "排队中…"}`
                      : understandJob.progress || `Antigravity（${understandJob.deviceName}）正在梳理理解…`}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void cancelBridgeJob({ data: { id: understandJob.id } }).then(async () => {
                        await Promise.all([qc.invalidateQueries({ queryKey: ["bridge-state"] }), wb.refresh()]);
                        toast.success("已中止等待");
                      })
                    }
                  >
                    <Square className="size-3.5" /> 中止
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={wb.busy}
                    onClick={async () => {
                      setForcedBuiltin(true);
                      await cancelBridgeJob({ data: { id: understandJob.id } }).catch(() => undefined);
                      await Promise.all([qc.invalidateQueries({ queryKey: ["bridge-state"] }), wb.refresh()]);
                      void wb.runUnderstandNow();
                    }}
                  >
                    <Sparkles className="size-3.5" /> 等不及，这次改用内置 DeepSeek
                  </Button>
                </div>
              </div>
              {understandJob.conversationId && (
                <p className="text-xs text-muted-foreground">
                  已关联 Antigravity 可见会话 <code className="rounded bg-muted px-1 py-0.5">{understandJob.conversationId.slice(0, 8)}</code>
                  {understandJob.model ? ` · 模型 ${understandJob.model}` : ""}
                </p>
              )}
            </div>
          ) : primaryTakeover && !forcedBuiltin ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm text-muted-foreground">
                {lastFailedUnderstand
                  ? `Antigravity 理解未完成：${lastFailedUnderstand.error || "已中止"}`
                  : "已开启 Antigravity App 主引擎接管，等待梳理理解…"}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    autoTriedRef.current = `${id}:${taskRev}`;
                    void dispatchUnderstand({ data: { taskId: id, revision: taskRev } })
                      .then(() => qc.invalidateQueries({ queryKey: ["bridge-state"] }))
                      .catch((e) => toast.error(e instanceof Error ? e.message : "派发失败"));
                  }}
                >
                  <Laptop className="size-3.5" /> 重新交给 Antigravity
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={wb.busy}
                  onClick={() => {
                    setForcedBuiltin(true);
                    void wb.runUnderstandNow();
                  }}
                >
                  <Sparkles className="size-3.5" /> 改用内置 DeepSeek
                </Button>
              </div>
            </div>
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
          <div className="mt-6 space-y-6">
            <div className="space-y-4 rounded-2xl border border-border bg-card/60 p-4 md:p-5">
              <EditableBlock label="我理解你想" edited={t.edited.includes("goal")} value={wb.mask(u.goal)} locked={locked || wb.demoMode} onSave={(v) => void wb.act({ type: "understanding", patch: { goal: v } })} />
              <div className="grid gap-4 border-t border-border/70 pt-4 sm:grid-cols-2">
                <EditableList label="我已经掌握的资料" refs={u.refs} edited={t.edited.includes("materials")} items={u.materials.map(wb.mask)} locked={locked || wb.demoMode} onSave={(v) => void wb.act({ type: "understanding", patch: { materials: v } })} />
                <EditableList
                  label="最后准备交给你"
                  edited={t.edited.includes("deliverables")}
                  items={u.deliverables.map(wb.mask)}
                  locked={locked || wb.demoMode}
                  onSave={(v) => void wb.act({ type: "understanding", patch: { deliverables: v } })}
                  renderBadge={(_it, idx) => {
                    const d = deliverableDests[idx];
                    return d ? <DeliverableDestBadge dest={d} onLocateStep={locateStep} /> : null;
                  }}
                />
              </div>
            </div>
            <section id="confirm-sop" aria-label="这件事的做法" className="scroll-mt-16">
              <h2 className="mb-2 flex items-center gap-1.5 text-sm font-medium text-primary"><BookOpen className="size-4" />先定做法：走通用 SOP 还是单点 Skill 直跑</h2>
              {t.sample ? <p className="mb-3 text-xs text-muted-foreground">{u.basis}</p> : <SopCard t={t} id={id} locked={locked} />}
              {editable
                ? <ol className="space-y-2" aria-label="SOP 步骤">{t.steps.map((s, i) => <StepCard key={s.id} t={t} index={i} stepId={s.id} id={id} highlighted={flashStep === i} hasRightPrefill={i === 0 && hasExtra} onJumpRight={focusRightStepAsk} />)}</ol>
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
          </div>
      )}
    </>
  );
  if (review) return <div data-testid="understanding-review">{content}</div>;

  const submitStart = async () => {
    if (firstStepAsk && hasExtra) {
      const ok = await wb.act(
        {
          type: "start",
          note: extra.trim(),
          ...(extraMats.length ? { materialIds: extraMats } : {}),
          ...(extraImgs.length ? { images: extraImgs } : {}),
        },
        [
          {
            kind: "input",
            said: extra.trim() || "见我附上的资料或图片",
            asked: firstStepAsk.ask.trim().slice(0, 600),
            stepId: firstStepAsk.id,
            about: {
              ...(extraMats.length ? { materialIds: extraMats } : {}),
              ...(extraImgs.length ? { images: extraImgs.length } : {}),
            },
          },
        ],
      );
      if (ok) clearDraft();
      return;
    }
    await wb.act({ type: "start" });
  };
  const startBtn = (
    <Button size="sm" data-testid="confirm-start" disabled={!canStart || wb.busy} onClick={() => void submitStart()}>
      <Check className="size-3.5" />
      {firstStepAsk && hasExtra ? "补充好了，开始做" : "确认，开始做"}
    </Button>
  );
  const progress = `对齐理解${t.steps.length ? `，之后 ${t.steps.length} 步` : ""}`;
  const stepsList = (
    <ol className="space-y-3" aria-label={progress} data-testid="steps-list">
      <li className="flex gap-3">
        {u.ready ? <AlertCircle className="mt-0.5 size-4 shrink-0 text-attention" /> : <Loader2 className={`mt-0.5 size-4 shrink-0 text-primary ${wb.ai.active || t.sample ? "animate-spin" : ""}`} />}
        <div><p className="text-sm font-medium">对齐理解</p><p className="text-xs text-muted-foreground">{u.ready ? "等你确认" : "正在理解"}</p></div>
      </li>
      {t.steps.map((s) => (
        <li key={s.id} className="flex gap-3"><Circle className="mt-0.5 size-4 shrink-0 text-border" /><div><p className="text-sm text-muted-foreground">{s.title}</p><p className="text-xs text-muted-foreground">接下来</p></div></li>
      ))}
    </ol>
  );

  const canChat = !t.sample && !!wb.userId;
  const dockConfirm = Boolean(wide && chatOpen && u.ready);

  const confirmPaneBody = (
    <>
      <p className="text-xs font-medium text-attention-foreground">需要你决定</p>
      <p className="mt-1 font-medium">这样理解对吗？</p>
      {u.question && qs.length === 1 && (
        <div id="confirm-question" className="mt-3" data-testid="question-list">
          <p className="text-xs font-medium text-attention-foreground">AI 想问你 1 件事</p>
          <div className="mt-1.5 rounded-xl border border-attention/30 bg-card/70 px-3 py-2" data-testid="question-row">
            <p className="flex gap-2 text-sm leading-snug"><span className="mt-px shrink-0 text-xs tabular-nums text-attention-foreground">1</span><span className="min-w-0">{wb.mask(u.question)}</span></p>
            {u.questionWhy && <p className="mt-1 pl-4 text-xs text-attention-foreground">{wb.mask(u.questionWhy)}</p>}
            <div className="mt-2 flex flex-wrap gap-2 pl-4">
              {u.options.map((o) => (
                <button key={o} disabled={wb.busy} onClick={() => void wb.act({ type: "answer", value: o }, u.question ? [{ kind: "answer", said: o, asked: u.question.slice(0, 600), stepId: "", about: {} }] : [])}
                  className={`rounded-full border px-3 py-1 text-sm transition-colors ${t.answer === o ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:border-primary"}`}>
                  {t.answer === o && <Check className="mr-1 inline size-3.5" />}{wb.mask(o)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {qs.length > 1 && (
        <div id="confirm-question" className="mt-3" data-testid="question-list">
          <p className="text-xs font-medium text-attention-foreground">AI 想问你 {qs.length} 件事{t.answer ? "（已回答，可以改了再提交）" : ""}</p>
          <ol className="mt-1.5 space-y-2">
            {qs.map((q, i) => { const k = answerKey(0, i); return (
              <li key={k} className="rounded-xl border border-attention/30 bg-card/70 px-3 py-2" data-testid="question-row">
                <p className="flex gap-2 text-sm leading-snug"><span className="mt-px shrink-0 text-xs tabular-nums text-attention-foreground">{i + 1}</span><span className="min-w-0">{wb.mask(q)}</span></p>
                {i === 0 && u.questionWhy && <p className="mt-1 pl-4 text-xs text-attention-foreground">{wb.mask(u.questionWhy)}</p>}
                {i === 0 && u.options.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-2 pl-4">
                    {u.options.map((o) => (
                      <button key={o} type="button" disabled={wb.busy} aria-pressed={ans[k] === o} onClick={() => setAns(k, ans[k] === o ? "" : o)}
                        className={`rounded-full border px-3 py-1 text-sm transition-colors ${ans[k] === o ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:border-primary"}`}>
                        {ans[k] === o && <Check className="mr-1 inline size-3.5" />}{wb.mask(o)}
                      </button>
                    ))}
                  </div>
                )}
                <Textarea aria-label={`回答第 ${i + 1} 个问题`} rows={1} value={ans[k] ?? ""} maxLength={1000} disabled={wb.busy} placeholder={i === 0 && u.options.length ? "都不合适就自己写…" : "写你的回答（不知道可以先空着）…"} onChange={(e) => setAns(k, e.target.value)} className="ml-4 mt-2 min-h-9 w-[calc(100%-1rem)] resize-y bg-card py-1.5 text-sm" />
              </li>
            ); })}
          </ol>
          <div className="mt-2 flex items-center justify-end gap-2">
            <span className="text-xs text-attention-foreground">已答 {answered} / {qs.length}</span>
            <Button size="sm" variant="outline" className="bg-card" disabled={wb.busy || !answered || !(ans[answerKey(0, 0)] ?? "").trim()} title="第 1 个问题必须回答，其余可以先空着" onClick={() => void submitAnswers()} data-testid="answers-submit">提交回答</Button>
          </div>
        </div>
      )}
      {firstStepAsk && !t.sample && (
        <div
          id="confirm-step-ask-box"
          data-testid="confirm-step-ask"
          className={`mt-2.5 rounded-xl border p-2.5 text-xs transition-all ${flashAsk ? "border-primary bg-card ring-2 ring-primary/40" : "border-attention/40 bg-card/85"}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-attention-foreground">
              <Hand className="size-3.5 shrink-0" />
              来自第 1 步「{firstStepAsk.title}」· 开始前要补充
            </span>
            <button type="button" onClick={() => locateStep(0)} className="shrink-0 font-medium text-primary hover:underline">
              看左侧步骤
            </button>
          </div>
          <p className="mt-1 whitespace-pre-wrap leading-relaxed text-foreground">{wb.mask(firstStepAsk.ask)}</p>
          <p className={`mt-1 text-[11px] ${hasExtra ? "font-medium text-success" : "text-muted-foreground"}`}>
            {hasExtra ? "已填写第 1 步补充内容，点下方「补充好了，开始做」即可直接开跑。" : "直接写进下面输入框，点「补充好了，开始做」一次带入第 1 步。"}
          </p>
        </div>
      )}
      {laterStepAsks.length > 0 && (
        <p className="mt-2 text-[11px] text-attention-foreground">
          提示：后续 {laterStepAsks.map((x) => `第 ${x.idx + 1} 步「${x.s.title}」`).join("、")} 开始前也会在右侧停下提醒补充。
        </p>
      )}
      <div className="mt-2.5">
        {t.sample ? <div className="flex justify-end">{startBtn}</div> : (
          <SupplementComposer
            inline
            label={firstStepAsk ? "写下第 1 步要补充的材料，或补充/纠正理解" : "补充或纠正"}
            placeholder={firstStepAsk ? `写下第 1 步需要补充的内容（如：${firstStepAsk.ask.slice(0, 28)}…），也可补充或纠正…` : u.question ? "都不合适就自己写，或补充、纠正…" : "补充或纠正（可不填）…"}
            value={extra} onChange={setExtra}
            materialIds={extraMats} onMaterialIds={setExtraMats}
            images={extraImgs} onImages={setExtraImgs}
            disabled={wb.busy} maxLength={5000}
            actions={<><Button size="sm" variant="outline" className="bg-card" title="按你写的重新理解一遍（会再用一次 AI 额度）" disabled={!hasExtra || wb.busy} onClick={() => void supplement()}>重新理解</Button>{startBtn}</>}
          />
        )}
      </div>
      <p className="mt-2 text-xs text-attention-foreground" data-testid="confirm-hint">
        {firstStepAsk && canStart && !hasExtra
          ? "可在上方直接填第 1 步所需材料再点开始；也可先点「确认，开始做」，到第 1 步再补充。"
          : hint}
      </p>
    </>
  );

  const confirmBubble = dockConfirm ? (
    <div className="overflow-hidden rounded-2xl border border-attention/60 bg-attention-soft shadow-md" data-testid="chat-bubble-action">
      <button type="button" aria-expanded={bubbleOpen} onClick={() => setBubbleOpen((v) => !v)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-attention-foreground hover:bg-attention/10">
        <span className="size-1.5 shrink-0 rounded-full bg-attention" />
        <span className="min-w-0 flex-1 truncate">{needAnswer ? `等你回答 ${qs.length} 个问题后开始` : !sopReady ? "先在左侧定好执行方式，再点开始" : firstStepAsk && !hasExtra ? `第 1 步「${firstStepAsk.title}」待补充，填好后开始` : "确认理解，准备开始"}</span>
        <ChevronDown className={`size-3.5 shrink-0 transition-transform ${bubbleOpen ? "" : "rotate-180"}`} />
      </button>
      {bubbleOpen && <div id="decide-card" data-testid="decide-pane" className="max-h-[46vh] overflow-y-auto border-t border-attention/30 p-3">{confirmPaneBody}</div>}
    </div>
  ) : null;

  // 对齐理解与后面每一步统一：中间看理解与 SOP，右侧是统一 AI 对话栏（含步骤吸附层与确认气泡页）。
  return (
    <div className="@container flex min-h-[calc(100vh-2.75rem)] flex-col">
      <section data-testid="task-flow" className="mx-auto w-full max-w-4xl flex-1 px-3.5 pb-24 pt-4 sm:px-4 sm:py-6 md:px-8">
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
          {!chatOpen && <Button variant="outline" size="sm" className="ml-auto rounded-full" onClick={() => setChatOpen(true)}><Sparkles className="size-3.5" />步骤与 AI 对话</Button>}
        </div>
        <h1 className="mt-3 text-lg font-semibold leading-snug">{wb.mask(title)}</h1>
        {t.sample && <p className="mt-1 text-xs text-muted-foreground">示例演示 · 不调用 AI</p>}
        {!t.sample && <ParentChildrenStrip taskId={id} />}
        <div className="animate-in fade-in slide-in-from-right-10 duration-300">
          <div id="flow-now" className="mt-6 scroll-mt-4">
            <p className="text-xs text-muted-foreground">现在</p>
            <h2 className="text-xl font-semibold tracking-tight">对齐理解：我是这样理解的，你看对不对</h2>
            {t.steps[0] && u.ready && <p className="mt-1 text-sm text-muted-foreground">下一步：{t.steps[0].title}</p>}
          </div>
          {content}
          {u.ready && !dockConfirm && (
            <div id="decide-card" data-testid="decide-pane" className="mt-6 scroll-mt-4 rounded-2xl border border-attention/50 bg-attention-soft p-4">
              {confirmPaneBody}
            </div>
          )}
        </div>
      </section>
      <ScrollToBottomButton />
      <TaskChatPanel
        taskId={id}
        taskTitle={title}
        progress={progress}
        steps={stepsList}
        openCard={openCard}
        onOpenCard={setOpenCard}
        bubble={confirmBubble}
        open={chatOpen}
        onOpenChange={setChatOpen}
        attachOnly
        attach={(text, ids, images) => wb.act({ type: "supplement", value: text, ...(ids.length ? { materialIds: ids } : {}), ...(images.length ? { images } : {}) })}
        canChat={canChat}
      />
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

function EditableList({ label, items, locked, edited = false, onSave, refs, renderBadge }: { label: string; items: string[]; locked: boolean; edited?: boolean; onSave: (v: string[]) => void; refs?: Record<string, LineBasis> | undefined; renderBadge?: ((item: string, index: number) => React.ReactNode) | undefined }) {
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
        <ul className="space-y-1.5">{items.map((it, i) => <li key={`${i}-${it}`} className="flex gap-3"><span className="w-5 shrink-0 text-muted-foreground">·</span><span>{it}{refs?.[it] && <SourceBadge basis={refs[it]} />}{renderBadge?.(it, i)}</span></li>)}</ul>
      ) : <p className="text-sm text-muted-foreground">暂无。</p>}
    </section>
  );
}

const NEED: Record<string, string> = { business: "我的业务", client: "客户资料", knowledge: "知识库文件" };
const RISK: Record<string, string> = { publish: "对外发布", contact: "联系客户", spend: "花钱" };

// 引用的是哪套 SOP 或直接按 Skill 执行；支持泛化命名提醒、按需勾选沉淀 0/1/多个通用 Skill，以及 AI 按意思换用自有 SOP。
function SopCard({ t, id, locked }: { t: TaskState; id: string; locked: boolean }) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const own = wb.playbooks.find((p) => p.id === t.playbookId);
  const rawTaskTitle = wb.tasks.find((x) => x.id === id)?.title ?? "";
  const defaultSopName = t.playbookTitle || generalizeSopName(rawTaskTitle).suggested;
  const [name, setName] = useState(defaultSopName);
  const [similar, setSimilar] = useState<{ id: string; title: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const proposals = t.skillProposals ?? [];
  const [checkedSkills, setCheckedSkills] = useState<Set<string>>(() => new Set(proposals.filter((p) => !p.savedSkillId).map((p) => p.id)));
  const [skillNames, setSkillNames] = useState<Record<string, string>>(() => Object.fromEntries(proposals.map((p) => [p.id, p.name])));
  const [promoteToSop, setPromoteToSop] = useState(false);

  const proposalsKey = proposals.map((p) => `${p.id}:${p.name}:${p.savedSkillId ?? ""}`).join("|");

  useEffect(() => {
    setName(t.playbookTitle || generalizeSopName(rawTaskTitle).suggested);
    setPromoteToSop(false);
  }, [id, t.playbookTitle, rawTaskTitle]);

  useEffect(() => {
    const nextProposals = t.skillProposals ?? [];
    setCheckedSkills(new Set(nextProposals.filter((p) => !p.savedSkillId).map((p) => p.id)));
    setSkillNames(Object.fromEntries(nextProposals.map((p) => [p.id, p.name])));
  }, [id, proposalsKey]);

  const selectedSaveSkills = () => proposals
    .filter((p) => !p.savedSkillId && checkedSkills.has(p.id))
    .map((p) => ({
      proposalId: p.id,
      name: (skillNames[p.id] ?? p.name).trim() || p.name,
      content: p.content || `# ${p.name}\n\n${p.description}`,
      stepIds: p.stepIds,
    }));

  const run = async (o: Parameters<typeof wb.adoptSop>[0]) => {
    setSaving(true);
    const saveSkills = o.saveSkills ?? (o.mode === "new" || o.mode === "skill" || o.mode === "version" || o.mode === "save_skills" ? selectedSaveSkills() : []);
    const r = await wb.adoptSop({ ...o, ...(saveSkills.length ? { saveSkills } : {}) });
    setSaving(false);
    setSimilar(r.similar);
    if (r.ok) {
      setPicking(false);
      setPromoteToSop(false);
      if (saveSkills.length) {
        void qc.invalidateQueries({ queryKey: ["saved-skills"] });
        if (o.mode === "save_skills") toast.success(`已保存并挂载 ${saveSkills.length} 个通用 Skill`);
      }
    }
    return r.ok;
  };
  const off = saving || wb.busy || wb.demoMode;
  const nameWarning = detectSpecificSopNameWarning(name);
  const attachedSkillNames = [...new Set(t.steps.flatMap((s) => stepSkillsOf(s).map((k) => k.name)))];

  const skillProposalBlock = !locked && proposals.length > 0 ? (
    <div className="mt-3 rounded-xl border border-primary/25 bg-card p-3 text-xs" data-testid="skill-proposals-box">
      <p className="font-medium text-foreground">AI 识别出 {proposals.length} 个可跨场景复用的通用 Skill（勾选后随本次一并沉淀并挂到对应步骤）</p>
      <ul className="mt-2 space-y-2">
        {proposals.map((p) => {
          const saved = !!p.savedSkillId;
          const checked = !saved && checkedSkills.has(p.id);
          const stepLabels = p.stepIds.map((sid) => {
            const idx = t.steps.findIndex((x) => x.id === sid);
            return idx >= 0 ? `第 ${idx + 1} 步` : "";
          }).filter(Boolean);
          return (
            <li key={p.id} className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/25 px-2.5 py-2">
              <input
                type="checkbox"
                disabled={off || saved}
                checked={saved || checked}
                onChange={() => setCheckedSkills((prev) => {
                  const next = new Set(prev);
                  if (next.has(p.id)) next.delete(p.id);
                  else next.add(p.id);
                  return next;
                })}
                aria-label={`保存通用 Skill「${p.name}」`}
                className="mt-1 size-3.5 shrink-0 accent-primary"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {saved ? (
                    <span className="font-medium text-success">已保存 Skill：{p.name}</span>
                  ) : (
                    <Input
                      aria-label={`Skill 名称：${p.name}`}
                      value={skillNames[p.id] ?? p.name}
                      maxLength={120}
                      onChange={(e) => setSkillNames((cur) => ({ ...cur, [p.id]: e.target.value }))}
                      className="h-7 max-w-64 bg-background text-xs font-medium"
                    />
                  )}
                  {stepLabels.length > 0 && <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[10px] text-primary">挂到 {stepLabels.join("、")}</span>}
                </div>
                {p.reason && <p className="text-[11px] text-muted-foreground">{p.reason}</p>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;

  const switcher = !locked && wb.playbooks.length > 0 ? (
    <div className="mt-2.5 w-full border-t border-border/60 pt-2.5">
      {!picking ? (
        <button type="button" onClick={() => setPicking(true)} data-testid="sop-search-toggle" className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline">
          <Search className="size-3.5" />换一套我的 SOP（支持 AI 按意思检索）
        </button>
      ) : (
        <SmartSopPicker taskInput={t.input} currentId={t.playbookId} disabled={off} onPick={(targetId) => void run({ mode: "original", targetId })} onClose={() => setPicking(false)} />
      )}
    </div>
  ) : null;

  if (t.playbookId && !t.sopDirty) return (
    <div className="mb-3 rounded-xl border border-success/40 bg-success-soft px-4 py-3 text-sm" data-testid="sop-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Check className="size-4 shrink-0 text-success" />
        <span className="min-w-0 flex-1"><span className="font-medium">引用你的 SOP「{t.playbookTitle}」</span> · 第 {t.playbookVersion} 版 · {own?.status === "fixed" ? "已固化" : "试跑中"}{t.sopWhy && <span className="block text-xs text-muted-foreground">{wb.mask(t.sopWhy)}</span>}</span>
        {!locked && proposals.some((p) => !p.savedSkillId && checkedSkills.has(p.id)) && (
          <Button size="sm" disabled={off} onClick={() => void run({ mode: "save_skills" })}>
            {saving ? "保存中…" : "保存勾选的 Skill 并挂载"}
          </Button>
        )}
        <Link to="/playbooks" onClick={() => wb.setReturnTo({ taskId: id, label: wb.tasks.find((x) => x.id === id)?.title ?? "这件事", confirm: !locked })} className="shrink-0 text-xs text-primary">去业务 SOP 里微调</Link>
      </div>
      {skillProposalBlock}
      {switcher}
    </div>
  );
  if (t.sopSource === "skill" && !t.sopDirty && !locked && !promoteToSop) return (
    <div className="mb-3 rounded-xl border border-success/40 bg-success-soft px-4 py-3 text-sm" data-testid="sop-card">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
        <Check className="mt-0.5 size-4 shrink-0 text-success" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">单点任务按 Skill 直接执行（不新建业务 SOP）</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {attachedSkillNames.length ? `已挂载 Skill：${attachedSkillNames.join(" + ")}` : "只做这次单一专业产出，避免往 SOP 库里造假 SOP。"}
            {t.sopWhy ? ` · ${wb.mask(t.sopWhy)}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {proposals.some((p) => !p.savedSkillId && checkedSkills.has(p.id)) && (
            <Button size="sm" disabled={off} onClick={() => void run({ mode: "skill" })}>
              {saving ? "保存中…" : "保存勾选的 Skill 并挂载"}
            </Button>
          )}
          <button type="button" onClick={() => setPromoteToSop(true)} className="text-xs font-medium text-primary hover:underline">
            改存为通用 SOP
          </button>
        </div>
      </div>
      {skillProposalBlock}
      {switcher}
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
      {skillProposalBlock}
      {switcher}
    </div>
  );
  return (
    <div className="mb-3 rounded-xl border-2 border-attention/50 bg-attention-soft p-4 text-sm" data-testid="sop-card">
      <p className="font-medium">{t.sopSource === "reference" ? `这是参考草稿「${t.playbookTitle}」，还没经你审定` : "这件事还没有 SOP，先一起定一套"}</p>
      <p className="mt-1 text-xs text-attention-foreground">{wb.mask(t.sopWhy)}{t.sopWhy ? " " : ""}单点专业活可直接按 Skill 跑（不污染 SOP 库）；多阶段可反复复用的闭环流程请起一个通用名称（去掉日期、人名、场次）存为 SOP。</p>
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
        <div className="mt-3 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label="SOP 名称" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="给通用流程起个跨场景名称（不带日期人名）" className="h-9 min-w-0 flex-1 bg-card" />
            <Button size="sm" disabled={off || !name.trim()} onClick={() => void run({ mode: "new", title: name.trim() })}>{saving ? "正在保存…" : "核对无误，存为我的 SOP"}</Button>
            <Button size="sm" variant="outline" className="bg-card" data-testid="run-as-skill-btn" disabled={off} onClick={() => void run({ mode: "skill" })}>
              {saving ? "处理中…" : "单点活按 Skill 直跑（不建 SOP）"}
            </Button>
          </div>
          {nameWarning && (
            <p className="flex items-center justify-between gap-2 text-xs text-attention-foreground">
              <span>⚠️ {nameWarning}</span>
              {generalizeSopName(name).changed && (
                <button type="button" onClick={() => setName(generalizeSopName(name).suggested)} className="shrink-0 font-medium text-primary hover:underline">
                  一键泛化为「{generalizeSopName(name).suggested}」
                </button>
              )}
            </p>
          )}
        </div>
      )}
      {skillProposalBlock}
      {switcher}
    </div>
  );
}

// AI 智能语义检索 SOP：输入停顿后调 AI 按意思匹配机主自己的 SOP，失败自动退回字面过滤；只原样选用已有 SOP（keepOwn）。
function SmartSopPicker({ taskInput, currentId, disabled, onPick, onClose }: { taskInput: string; currentId: string | null; disabled: boolean; onPick: (id: string) => void; onClose: () => void }) {
  const wb = useWorkbench();
  const semantic = useServerFn(searchSopsByMeaning);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);
  const [aiHits, setAiHits] = useState<{ id: string; reason: string }[] | null>(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2 || !wb.userId) { setAiHits(null); setLoading(false); return; }
    let live = true;
    const timer = setTimeout(() => {
      setLoading(true);
      void semantic({ data: { query: term, taskInput: taskInput.slice(0, 600) } })
        .then((r) => { if (live) setAiHits(r.matches); })
        .catch(() => { if (live) setAiHits(null); })
        .finally(() => { if (live) setLoading(false); });
    }, 450);
    return () => { live = false; clearTimeout(timer); };
  }, [q, wb.userId, taskInput]);

  const kw = q.trim().toLowerCase();
  const literal = wb.playbooks.filter((p) => !kw || p.title.toLowerCase().includes(kw) || p.purpose.toLowerCase().includes(kw));
  const aiList = (aiHits ?? []).flatMap((h) => {
    const p = wb.playbooks.find((x) => x.id === h.id);
    return p ? [{ p, reason: h.reason }] : [];
  });
  const shown = aiHits !== null
    ? [...aiList, ...literal.filter((p) => !aiList.some((x) => x.p.id === p.id)).map((p) => ({ p, reason: "" }))]
    : literal.map((p) => ({ p, reason: "" }));

  return (
    <div className="rounded-xl border border-border bg-card p-3 text-foreground" data-testid="smart-sop-picker">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
          <Input aria-label="按意思搜索我的 SOP" value={q} onChange={(e) => setQ(e.target.value)} placeholder="说说想用哪类流程（例如：发圈、获客、写案例）…" className="h-8 pl-8 pr-20 text-xs" />
          {loading && <span className="absolute right-2.5 top-2 inline-flex items-center gap-1 text-[11px] text-primary"><Loader2 className="size-3 animate-spin" />AI 检索中</span>}
          {!loading && aiHits !== null && <span className="absolute right-2.5 top-2 inline-flex items-center gap-1 text-[11px] text-primary"><Sparkles className="size-3" />AI 匹配</span>}
        </div>
        <button type="button" aria-label="收起搜索" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-4" /></button>
      </div>
      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
        {shown.map(({ p, reason }) => (
          <li key={p.id}>
            <button type="button" disabled={disabled || p.id === currentId} onClick={() => onPick(p.id)} className="flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors hover:bg-muted disabled:opacity-60">
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-foreground">{p.title}{p.id === currentId ? "（当前已选）" : ""}</span>
                {reason ? <span className="mt-0.5 block text-[11px] text-primary">{reason}</span> : p.purpose ? <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{p.purpose}</span> : null}
              </span>
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">{p.status === "fixed" ? "已固化" : "试跑中"}</span>
            </button>
          </li>
        ))}
        {!shown.length && <li className="px-2 py-3 text-center text-xs text-muted-foreground">没找到贴合的 SOP，可以在上面直接新建一套。</li>}
      </ul>
    </div>
  );
}

// 一步一张卡：用什么资料、开始前要你补什么、AI 做什么、交出什么、存到哪。每一处都能直接改。
function StepCard({ t, index, stepId, id, highlighted = false, hasRightPrefill = false, onJumpRight }: { t: TaskState; index: number; stepId: string; id: string; highlighted?: boolean; hasRightPrefill?: boolean; onJumpRight?: () => void }) {
  const wb = useWorkbench();
  const { data: savedSkills } = useSavedSkills();
  const s = t.steps.find((x) => x.id === stepId);
  const [editing, setEditing] = useState(false);
  const [d, setD] = useState({ title: "", detail: "", ask: "", outputName: "" });
  if (!s) return null;
  const risky = s.kind !== "work";
  const picked = t.stepMaterials[s.id] ?? [];
  const boundSkills = stepSkillsOf(s);
  const missing = !!s.outputPath && !wb.kbPaths.includes(s.outputPath);
  const patch = (p: { title?: string; detail?: string; ask?: string; skill?: SkillRef | null; skills?: SkillRef[]; requiresConfirmation?: boolean; pauseOnQuestion?: boolean; outputName?: string; outputPath?: string }) => wb.act({ type: "step", stepId: s.id, patch: p });
  const canEditSkills = t.status === "confirming" && !t.sample && !wb.demoMode && !risky;
  const addStepSkill = (skillId: string) => {
    const sk = (savedSkills ?? []).find((x) => x.id === skillId);
    if (!sk) return;
    const next = stepSkillsOf({ skills: [...boundSkills, { id: sk.id, name: sk.name }] }).slice(0, 6);
    void patch({ skill: next[0] ?? null, skills: next });
  };
  const removeStepSkill = (key: string) => {
    const next = boundSkills.filter((r) => skillRefKey(r) !== key);
    void patch({ skill: next[0] ?? null, skills: next });
  };
  const goBuild = () => wb.setReturnTo({ taskId: id, label: `${wb.tasks.find((x) => x.id === id)?.title ?? "这件事"} · 第 ${index + 1} 步`, confirm: true });
  return (
    <li id={`confirm-step-${index + 1}`} className={`rounded-2xl border bg-card p-4 text-sm transition-all ${highlighted ? "border-primary ring-2 ring-primary/35" : "border-border"}`} data-testid={`step-${index + 1}`}>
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
                {s.ask.trim() && (() => {
                  const askCheck = t.satisfiedAsks?.[s.id];
                  const canToggleAsk = t.status === "confirming" && !t.sample && !wb.demoMode;
                  if (askCheck?.mode === "skip") {
                    return (
                      <div className="mt-2 rounded-md border border-success/35 bg-success/10 p-2 text-xs text-foreground" data-testid={`step-ask-skip-${index + 1}`}>
                        <p className="flex gap-1.5">
                          <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
                          <span>开始前补充：前面已给齐（依据：{askCheck.basis}），开始后直接执行</span>
                        </p>
                        {canToggleAsk && (
                          <div className="mt-1.5 pl-5">
                            <button
                              type="button"
                              disabled={wb.busy}
                              data-testid={`step-ask-restore-${index + 1}`}
                              onClick={() => void wb.act({ type: "askMode", stepId: s.id, skip: false })}
                              className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                            >
                              改为执行前停下等我补充
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  }
                  if (askCheck?.mode === "partial" && askCheck.missing) {
                    return (
                      <div className="mt-2 rounded-md bg-attention-soft p-2 text-xs text-attention-foreground" data-testid={`step-ask-partial-${index + 1}`}>
                        <p className="flex gap-1.5">
                          <Hand className="mt-0.5 size-3.5 shrink-0" />
                          <span>已收到：{askCheck.basis}；还差补充：{askCheck.missing}</span>
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-attention/25 pt-1.5 pl-5">
                          {canToggleAsk && (
                            <button
                              type="button"
                              disabled={wb.busy}
                              data-testid={`step-ask-restore-${index + 1}`}
                              onClick={() => void wb.act({ type: "askMode", stepId: s.id, skip: false })}
                              className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                            >
                              改为按完整要求停下问
                            </button>
                          )}
                          {onJumpRight && (
                            <button
                              type="button"
                              data-testid={`step-ask-jump-${index + 1}`}
                              onClick={onJumpRight}
                              className="rounded-full bg-card px-2 py-0.5 font-medium text-primary shadow-2xs hover:bg-primary hover:text-primary-foreground"
                            >
                              {index === 0 ? "去右侧补充 →" : "看右侧说明 →"}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div className="mt-2 rounded-md bg-attention-soft p-2 text-xs text-attention-foreground">
                      <p className="flex gap-1.5">
                        <Hand className="mt-0.5 size-3.5 shrink-0" />
                        <span>开始前你要补充：{s.ask}</span>
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-attention/25 pt-1.5 pl-5">
                        <span className={index === 0 && hasRightPrefill ? "font-medium text-success" : "text-attention-foreground"}>
                          {index === 0 ? (hasRightPrefill ? "右侧已填写，点开始即可带入" : "待在右侧决定区补充") : `将在执行第 ${index + 1} 步时于右侧补充`}
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          {canToggleAsk && (
                            <button
                              type="button"
                              disabled={wb.busy}
                              data-testid={`step-ask-skip-btn-${index + 1}`}
                              onClick={() => void wb.act({ type: "askMode", stepId: s.id, skip: true })}
                              className="underline-offset-4 hover:underline"
                            >
                              前面信息已够，开始后直接跑
                            </button>
                          )}
                          {onJumpRight && (
                            <button
                              type="button"
                              data-testid={`step-ask-jump-${index + 1}`}
                              onClick={onJumpRight}
                              className="rounded-full bg-card px-2 py-0.5 font-medium text-primary shadow-2xs hover:bg-primary hover:text-primary-foreground"
                            >
                              {index === 0 ? (hasRightPrefill ? "去右侧看 / 改 →" : "去右侧补充 →") : "看右侧说明 →"}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })()}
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
          {!editing && !risky && (boundSkills.length > 0 || (canEditSkills && (savedSkills?.length ?? 0) > 0)) && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs" data-testid={`step-skills-${index + 1}`}>
              <span className="text-muted-foreground">Skill：</span>
              {boundSkills.map((ref) => {
                const k = skillRefKey(ref);
                return (
                  <span key={k} className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2 py-0.5 text-[11px] text-foreground">
                    <span>{ref.name}</span>
                    {canEditSkills && (
                      <button type="button" disabled={wb.busy} onClick={() => removeStepSkill(k)} aria-label={`移除 Skill ${ref.name}`} className="text-muted-foreground hover:text-destructive">
                        <X className="size-3" />
                      </button>
                    )}
                  </span>
                );
              })}
              {canEditSkills && boundSkills.length < 6 && (savedSkills ?? []).some((sk) => !boundSkills.some((b) => skillRefKey(b) === `saved::${sk.id}`)) && (
                <select
                  aria-label={`第 ${index + 1} 步挂载 Skill`}
                  value=""
                  disabled={wb.busy}
                  onChange={(e) => { if (e.target.value) addStepSkill(e.target.value); }}
                  className="h-6 rounded-full border border-input bg-card px-2 text-[11px] text-muted-foreground hover:border-primary"
                >
                  <option value="">+ 挂载 Skill</option>
                  {(savedSkills ?? [])
                    .filter((sk) => !boundSkills.some((b) => skillRefKey(b) === `saved::${sk.id}`))
                    .map((sk) => <option key={sk.id} value={sk.id}>{sk.name}</option>)}
                </select>
              )}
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
