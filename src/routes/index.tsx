import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, ArrowUp, Bot, CheckCircle2, FileSpreadsheet, FolderCheck, Hand, KeyRound, MessageSquareText } from "lucide-react";
import { useEffect, useState } from "react";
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

function Index() {
  const wb = useWorkbench();
  const { mode } = useAuth();
  const localModel = useLocalModelStatus();
  const modelMissing = mode === "local" && localModel.data?.supported === true && !localModel.data.configured;
  const navigate = useNavigate();

  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const [clockTick, setClockTick] = useState(() => Date.now());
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
  // attach：只有从输入框“交给 AI”时，才带上输入框里附的文件和图片。
  const create = async (input: string, playbookId: string | null, sample = false, attach = false) => {
    if (!sample && modelMissing) {
      toast.error("还没配置模型密钥，请先前往「设置 → 模型」完成配置和测试。");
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
          <span className="flex items-center gap-2 font-medium"><KeyRound className="size-4 shrink-0" />还没配置自己的模型密钥，配好后就能交给 AI 执行（看示例、查资料不受影响）。</span>
          <Button asChild size="sm"><Link to="/settings">去配置模型</Link></Button>
        </div>
      )}
      <h1 className="text-center text-2xl font-semibold tracking-tight sm:text-3xl md:text-4xl">今天想让 AI 帮你完成什么？</h1>
      <ol className="mx-auto mt-5 flex max-w-md flex-wrap items-center justify-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground" aria-label="一件事是怎么完成的">
        {FLOW.map(({ icon: Icon, label }, i) => <li key={label} className="flex items-center gap-2">{i > 0 && <ArrowRight className="size-3 text-border" aria-hidden />}<span className="flex items-center gap-1"><Icon className="size-3.5 text-primary" />{label}</span></li>)}
      </ol>

      <div className="mt-7 rounded-3xl border border-input bg-card p-3.5 shadow-soft focus-within:border-primary sm:p-4">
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
