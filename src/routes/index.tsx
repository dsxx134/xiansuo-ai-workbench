import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, ArrowUp, Bot, Check, CheckCircle2, Cpu, FileSpreadsheet, FolderCheck, Hand, KeyRound, Library, MessageSquareText, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import { TodayDueBanner, type TodayDueNode } from "@/components/workbench/TodayDueBanner";
import type { ImageRef } from "@/lib/workbench-engine";
import { DEMO_INPUT, EXAMPLES } from "@/lib/mock/demo";
import { HomeTools } from "@/components/workbench/PageTools";
import { ImportButton } from "@/components/workbench/ImportButton";
import { useLocalModelStatus } from "@/components/workbench/LocalModelCard";
import { useAuth } from "@/lib/auth-context";
import { isPrimaryDeviceEngine } from "@/lib/device-bridge";
import { capabilitiesFor } from "@/lib/edition";
import { nowHourIso, stageOf, todayDueTasks, todayIso } from "@/lib/task-tree";
import { layoutOf, stateOf, useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "首页 · 线索 AI" },
      { name: "description", content: "告诉 AI 今天想完成什么业务，它先讲清理解，再一步步做，成果都留下来。" },
      { property: "og:title", content: "线索 AI · 一人公司工作台" },
      { property: "og:description", content: "告诉 AI 今天想完成什么业务，它先讲清理解，再一步步做，成果都留下来。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Index,
});

const FLOW = [{ icon: MessageSquareText, label: "你说一件事" }, { icon: Hand, label: "确认 AI 的理解" }, { icon: Bot, label: "AI 一步步做" }, { icon: FolderCheck, label: "成果留下来" }];
const DAY0_DISMISS_LS_KEY = "xiansuo-day0-onboarding-dismissed-v1";

function Index() {
  const wb = useWorkbench();
  const { mode } = useAuth();
  const caps = capabilitiesFor(mode);
  const localModel = useLocalModelStatus();
  const modelMissing = caps.localModelConfigEnabled && localModel.data?.supported === true && !localModel.data.configured && !isPrimaryDeviceEngine(wb.primaryEngine);
  const navigate = useNavigate();

  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [composerHighlight, setComposerHighlight] = useState(false);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(DAY0_DISMISS_LS_KEY) === "1") setOnboardingDismissed(true);
    } catch { /* ignore */ }
  }, []);
  const dismissOnboarding = () => {
    setOnboardingDismissed(true);
    try { window.localStorage.setItem(DAY0_DISMISS_LS_KEY, "1"); } catch { /* ignore */ }
  };
  const focusComposer = () => {
    composerWrapRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    composerWrapRef.current?.querySelector("textarea")?.focus();
    setComposerHighlight(true);
    window.setTimeout(() => setComposerHighlight(false), 1600);
  };
  useEffect(() => {
    const id = setInterval(() => setClockTick(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const nowDate = new Date(clockTick);
  const today = todayIso(nowDate);
  const nowIso = nowHourIso(nowDate);
  const homeNodes: TodayDueNode[] = wb.tasks.map((t) => {
    const st = stateOf(t);
    const l = layoutOf(t, wb.kb.taskMeta);
    return { ...l, title: t.title, sop: st.sample ? "" : st.playbookTitle, stage: stageOf(st), updatedAt: t.updated_at };
  });
  const homeById = new Map(homeNodes.map((n) => [n.id, n]));
  const dueToday = todayDueTasks(homeNodes, today, nowIso);
  const sysMap = wb.systemDefaultSops ?? wb.kb?.systemDefaultSops;
  const systemSopIds = new Set(Object.values(sysMap ?? {}).filter((id): id is string => !!id));
  const ownSopCount = wb.playbooks.filter((p) => !systemSopIds.has(p.id)).length;
  const nonSampleTaskCount = wb.tasks.filter((t) => !stateOf(t).sample).length;
  const showDay0Onboarding = Boolean(wb.userId) && nonSampleTaskCount === 0 && !wb.hasMore && ownSopCount === 0 && !onboardingDismissed;
  const usingDeviceEngine = isPrimaryDeviceEngine(wb.primaryEngine);
  const engineReady = usingDeviceEngine || !caps.localModelConfigEnabled || localModel.data?.configured === true;
  const kbReady = wb.materials.length > 0;
  const step3Active = engineReady && kbReady;
  const completedOnboardingSteps = (engineReady ? 1 : 0) + (kbReady ? 1 : 0);
  // attach：只有从输入框“交给 AI”时，才带上输入框里附的文件和图片。
  const create = async (input: string, playbookId: string | null, sample = false, attach = false) => {
    if (!sample && modelMissing) {
      toast.error("还没配置模型密钥，也未开启设备接管，请先前往「设置」完成配置。");
      return null;
    }
    const id = await wb.submit(input, { playbookId, sample, ...(attach ? { materialIds, images } : {}) });
    if (id && attach) { setMaterialIds([]); setImages([]); }
    if (id) await navigate({ to: "/tasks/$id", params: { id } });
    return id;
  };

  return (
    <div className="mx-auto max-w-3xl px-4 pb-20 pt-6 sm:px-5 sm:pt-10 md:px-8" style={{ backgroundImage: "var(--gradient-hero)" }}>
      <HomeTools create={(input, playbookId) => create(input, playbookId)} />
      {modelMissing && (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft px-4 py-3 text-sm text-attention-foreground" role="status" data-testid="local-model-banner">
          <span className="flex items-center gap-2 font-medium"><KeyRound className="size-4 shrink-0" />还没配置本机模型密钥，也未开启设备接管；配好任一项就能交给 AI 执行（看示例、查资料不受影响）。</span>
          <Button asChild size="sm"><Link to="/settings">去设置配置</Link></Button>
        </div>
      )}
      <h1 className="text-center text-2xl font-semibold tracking-tight sm:text-3xl md:text-4xl">今天想让 AI 帮你完成什么？</h1>
      <ol className="mx-auto mt-5 flex max-w-md flex-wrap items-center justify-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground" aria-label="一件事是怎么完成的">
        {FLOW.map(({ icon: Icon, label }, i) => <li key={label} className="flex items-center gap-2">{i > 0 && <ArrowRight className="size-3 text-border" aria-hidden />}<span className="flex items-center gap-1"><Icon className="size-3.5 text-primary" />{label}</span></li>)}
      </ol>

      <div
        ref={composerWrapRef}
        className={`mt-7 rounded-3xl border bg-card p-3.5 shadow-soft transition-all focus-within:border-primary sm:p-4 ${composerHighlight ? "border-primary ring-2 ring-primary/30" : "border-input"}`}
      >
        <SupplementComposer
          roomy
          label="描述你想完成的事"
          value={wb.composer}
          onChange={wb.setComposer}
          maxLength={20000}
          materialIds={materialIds} onMaterialIds={setMaterialIds}
          images={images} onImages={setImages}
          disabled={wb.busy}
          placeholder="像跟同事交代工作一样说就行，也可以附上文件或截图。例如：给诊断表里做中药饮片批发的那位客户，出一份获客试做结果。"
        />
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <ImportButton variant="ghost" onImported={(count, name) => wb.setComposer(`${wb.composer}${wb.composer ? "\n" : ""}我刚导入了「${name}」里的 ${count} 份客户资料。`)}><FileSpreadsheet className="size-4" />导入客户表格</ImportButton>
          <Button onClick={() => void create(wb.composer, null, false, true)} disabled={!wb.composer.trim() || wb.busy} className="rounded-xl">交给 AI <ArrowUp className="size-4" /></Button>
        </div>
      </div>
      {!wb.userId && <p className="mt-3 text-center text-xs text-muted-foreground"><button type="button" onClick={() => wb.askLogin("登录后才能把真实的事交给 AI")} className="text-primary hover:underline">登录</button>后才能把真实的事交给 AI；没登录可以先看示例。</p>}

      {showDay0Onboarding && (
        <section
          data-testid="day0-onboarding"
          aria-label="首次上手引导"
          className="mt-5 rounded-2xl border border-border bg-card/85 p-4 shadow-2xs"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <Sparkles className="size-3.5" />
              </span>
              <h2 className="truncate text-sm font-semibold text-foreground">首次上手 · 3 步跑通第 1 件工作</h2>
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                已完成 {completedOnboardingSteps} / 3
              </span>
            </div>
            <button
              type="button"
              data-testid="day0-onboarding-dismiss"
              aria-label="收起新手引导"
              title="知道了，不再显示"
              onClick={dismissOnboarding}
              className="shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
          <ol className="mt-3 grid gap-2.5 sm:grid-cols-3">
            <li className={`flex flex-col justify-between gap-2 rounded-xl border p-3 transition-colors ${engineReady ? "border-success/30 bg-success-soft/45" : "border-primary/35 bg-primary-soft/35"}`}>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1.5 text-xs">
                  <span className="inline-flex items-center gap-1 font-medium text-foreground">
                    {engineReady ? <Check className="size-3.5 text-success" /> : <Cpu className="size-3.5 text-primary" />}
                    1. 接好模型或桌面 Antigravity
                  </span>
                </div>
                <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${engineReady ? "bg-success-soft text-success" : "bg-attention-soft text-attention-foreground"}`}>
                  {usingDeviceEngine ? "已接管 Antigravity" : engineReady ? "已就绪" : "待配置"}
                </span>
              </div>
              <Link to="/settings" className="inline-flex w-fit items-center gap-1 text-xs font-medium text-primary hover:underline">
                {engineReady ? "查看或调整" : "前往设置"} <ArrowRight className="size-3" />
              </Link>
            </li>
            <li className={`flex flex-col justify-between gap-2 rounded-xl border p-3 transition-colors ${kbReady ? "border-success/30 bg-success-soft/45" : engineReady ? "border-primary/35 bg-primary-soft/35" : "border-border bg-background/70"}`}>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1.5 text-xs">
                  <span className="inline-flex items-center gap-1 font-medium text-foreground">
                    {kbReady ? <Check className="size-3.5 text-success" /> : <Library className="size-3.5 text-primary" />}
                    2. 放入 1 份业务资料
                  </span>
                </div>
                <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${kbReady ? "bg-success-soft text-success" : "bg-muted text-muted-foreground"}`}>
                  {kbReady ? `已有 ${wb.materials.length} 份` : "待放入"}
                </span>
              </div>
              <Link to="/materials" className="inline-flex w-fit items-center gap-1 text-xs font-medium text-primary hover:underline">
                {kbReady ? "继续补充资料" : "去知识库放入"} <ArrowRight className="size-3" />
              </Link>
            </li>
            <li className={`flex flex-col justify-between gap-2 rounded-xl border p-3 transition-all ${step3Active ? "border-primary bg-primary-soft/50 ring-1 ring-primary/30" : "border-border bg-background/70"}`}>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1.5 text-xs">
                  <span className="inline-flex items-center gap-1 font-medium text-foreground">
                    <MessageSquareText className="size-3.5 text-primary" />
                    3. 在上方说出第 1 件具体工作
                  </span>
                </div>
                <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${step3Active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>
                  {step3Active ? "现在就能开始" : "配好后立刻开跑"}
                </span>
              </div>
              <button
                type="button"
                onClick={focusComposer}
                className="inline-flex w-fit items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                去上方输入 <ArrowUp className="size-3" />
              </button>
            </li>
          </ol>
        </section>
      )}

      <div className="mt-4 flex flex-wrap justify-center gap-2">
        {EXAMPLES.map((e) => (
          <button key={e.label} onClick={() => wb.setComposer(e.text)} className="rounded-full border border-border bg-card px-3.5 py-1.5 text-sm transition-colors hover:border-primary hover:text-primary">{e.label}</button>
        ))}
        <button disabled={wb.busy} onClick={() => void create(DEMO_INPUT, null, true)} className="rounded-full border border-dashed border-border px-3.5 py-1.5 text-sm text-muted-foreground hover:border-primary hover:text-primary">看一遍示例演示（不调用 AI）</button>
      </div>

      {/* 首页保持清爽：有今日待开工时显示默认折叠的单行胶囊，否则只留一句话。 */}
      {wb.tasks.length > 0 && dueToday.length > 0 ? (
        <TodayDueBanner
          items={dueToday}
          allById={homeById}
          today={today}
          nowIso={nowIso}
          variant="home-capsule"
          pendingCount={wb.pendingCount}
          locked={wb.busy}
          onDefer={(change) => wb.changeLayout([change])}
        />
      ) : wb.tasks.length > 0 && (
        <Link to="/tasks" data-testid="home-waiting" className={`mx-auto mt-10 flex w-fit items-center gap-2 rounded-full border px-4 py-2 text-sm transition-colors ${wb.pendingCount ? "border-attention/40 bg-attention-soft text-attention-foreground hover:border-attention" : "border-border bg-card text-muted-foreground hover:border-primary hover:text-primary"}`}>
          {wb.pendingCount ? <><Hand className="size-4" />有 {wb.pendingCount} 件事等你处理</> : <><CheckCircle2 className="size-4 text-success" />没有等你的事，去任务清单看进展</>}<ArrowRight className="size-4" />
        </Link>
      )}
    </div>
  );
}
