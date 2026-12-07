import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, ArrowUp, Bot, CheckCircle2, Clock, FileSpreadsheet, FolderCheck, Hand, KeyRound, MessageSquareText } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DEMO_INPUT, EXAMPLES } from "@/lib/mock/demo";
import { HomeTools, TaskListTools } from "@/components/workbench/PageTools";
import { ImportButton } from "@/components/workbench/ImportButton";
import { useLocalModelStatus } from "@/components/workbench/LocalModelCard";
import { StageIcon, StepBar } from "@/components/workbench/bits";
import { useAuth } from "@/lib/auth-context";
import { stageOf } from "@/lib/task-tree";
import { stateOf, useWorkbench } from "@/lib/workbench-store";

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
  const open = wb.tasks.filter((t) => stateOf(t).status !== "done");
  const pending = wb.tasks.flatMap((t) => { const st = stateOf(t); return [...(st.status === "confirming" ? [{ key: `${t.id}-c`, id: t.id, confirm: true, title: t.title, text: "确认 AI 对这件事的理解" }] : []), ...st.decisions.filter((d) => !d.resolved).map((d) => ({ key: `${t.id}-${d.id}`, id: t.id, confirm: false, title: t.title, text: d.title }))]; });

  const create = async (input: string, playbookId: string | null, sample = false) => {
    if (!sample && modelMissing) {
      toast.error("还没配置模型密钥，请先前往「设置 → 模型」完成配置和测试。");
      return null;
    }
    const id = await wb.submit(input, { playbookId, sample });
    if (id) await navigate({ to: "/tasks/$id/confirm", params: { id } });
    return id;
  };

  return (
    <div className="mx-auto max-w-3xl px-5 pb-16 pt-10 md:px-8" style={{ backgroundImage: "var(--gradient-hero)" }}>
      <HomeTools create={(input, playbookId) => create(input, playbookId)} /><TaskListTools tasks={open.slice(0, 5)} />
      {modelMissing && (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft px-4 py-3 text-sm text-attention-foreground" role="status" data-testid="local-model-banner">
          <span className="flex items-center gap-2 font-medium"><KeyRound className="size-4 shrink-0" />还没配置自己的模型密钥，配好后就能交给 AI 执行（看示例、查资料不受影响）。</span>
          <Button asChild size="sm"><Link to="/settings">去配置模型</Link></Button>
        </div>
      )}
      <h1 className="text-center text-3xl font-semibold tracking-tight md:text-4xl">今天想让 AI 帮你完成什么？</h1>
      <ol className="mx-auto mt-5 flex max-w-md items-center justify-center gap-2 text-xs text-muted-foreground" aria-label="一件事是怎么完成的">
        {FLOW.map(({ icon: Icon, label }, i) => <li key={label} className="flex items-center gap-2">{i > 0 && <ArrowRight className="size-3 text-border" aria-hidden />}<span className="flex items-center gap-1"><Icon className="size-3.5 text-primary" />{label}</span></li>)}
      </ol>

      <div className="mt-7 rounded-3xl border border-input bg-card p-4 shadow-soft focus-within:border-primary">
        <Textarea
          aria-label="描述你想完成的事"
          value={wb.composer}
          onChange={(e) => wb.setComposer(e.target.value)}
          placeholder="像跟同事交代工作一样说就行。例如：给诊断表里做中药饮片批发的那位客户，出一份获客试做结果。"
          className="min-h-28 resize-none border-0 p-1 text-base shadow-none focus-visible:ring-0"
        />
        <div className="mt-3 flex items-center justify-between gap-3">
          <ImportButton variant="ghost" onImported={(count, name) => wb.setComposer(`${wb.composer}${wb.composer ? "\n" : ""}我刚导入了「${name}」里的 ${count} 份客户资料。`)}><FileSpreadsheet className="size-4" />导入客户表格</ImportButton>
          <Button onClick={() => void create(wb.composer, null)} disabled={!wb.composer.trim() || wb.busy} className="rounded-xl">交给 AI <ArrowUp className="size-4" /></Button>
        </div>
      </div>
      {!wb.userId && <p className="mt-3 text-center text-xs text-muted-foreground"><button type="button" onClick={() => wb.askLogin("登录后才能把真实的事交给 AI")} className="text-primary hover:underline">登录</button>后才能把真实的事交给 AI；没登录可以先看示例。</p>}

      <div className="mt-4 flex flex-wrap justify-center gap-2">
        {EXAMPLES.map((e) => (
          <button key={e.label} onClick={() => wb.setComposer(e.text)} className="rounded-full border border-border bg-card px-3.5 py-1.5 text-sm transition-colors hover:border-primary hover:text-primary">{e.label}</button>
        ))}
        <button disabled={wb.busy} onClick={() => void create(DEMO_INPUT, null, true)} className="rounded-full border border-dashed border-border px-3.5 py-1.5 text-sm text-muted-foreground hover:border-primary hover:text-primary">看一遍示例演示（不调用 AI）</button>
        <Link to="/materials" search={{ tab: "memory" }} className="rounded-full border border-primary/35 bg-primary-soft px-3.5 py-1.5 text-sm font-medium text-primary transition-colors hover:border-primary">预览「记忆与偏好」板块 →</Link>
      </div>

      <section className="mt-12 grid gap-8 sm:grid-cols-2">
        <div>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold"><Hand className="size-4 text-attention" />等你决定<span className="rounded-full bg-attention-soft px-2 text-xs font-normal text-attention-foreground">{wb.pendingCount}</span></h2>
          {pending.map((p) => (
            <Link key={p.key} to={p.confirm ? "/tasks/$id/confirm" : "/tasks/$id"} params={{ id: p.id }} className="mb-2 flex items-center justify-between gap-3 rounded-2xl border border-attention/40 bg-attention-soft p-3 text-sm text-attention-foreground transition-colors hover:border-attention">
              <span className="min-w-0"><span className="block truncate text-xs opacity-80">{wb.mask(p.title)}</span>{p.text}</span><ArrowRight className="size-4 shrink-0" />
            </Link>
          ))}
          {!pending.length && <p className="flex items-center gap-2 rounded-2xl border border-dashed border-border p-4 text-sm text-muted-foreground"><CheckCircle2 className="size-4 text-success" />没有等你的事</p>}
        </div>
        <div>
          <h2 className="mb-3 flex items-center justify-between gap-2 text-sm font-semibold"><span className="flex items-center gap-2"><Clock className="size-4 text-primary" />最近在做</span><Link to="/tasks" className="inline-flex items-center gap-1 text-xs font-normal text-primary">任务清单 <ArrowRight className="size-3" /></Link></h2>
          {open.slice(0, 5).map((t) => { const st = stateOf(t); const doing = st.steps.find((s) => s.status === "doing"); return (
            <Link key={t.id} to={st.status === "confirming" ? "/tasks/$id/confirm" : "/tasks/$id"} params={{ id: t.id }} className="mb-2 flex items-center gap-3 rounded-2xl border border-border bg-card p-3 transition-colors hover:border-primary">
              <StageIcon stage={stageOf(st)} />
              <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{wb.mask(t.title)}{st.sample && <span className="ml-2 text-xs font-normal text-muted-foreground">示例</span>}</span>
                <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground"><StepBar done={st.steps.filter((s) => s.status === "done").length} total={st.steps.length} />{doing && <span className="truncate">{doing.title}</span>}</span></span>
            </Link>
          ); })}
          {!open.length && <p className="rounded-2xl border border-dashed border-border p-4 text-sm text-muted-foreground">现在没有在做的事</p>}
        </div>
      </section>
    </div>
  );
}
