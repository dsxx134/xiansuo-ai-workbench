import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft, ArrowRight, Check, GitCompare } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { diffSteps, type StepDiff } from "@/lib/sop-diff";
import { stepSkillsOf } from "@/lib/sop-skill";
import { changePlaybook } from "@/lib/workbench.functions";
import { stepSchema, type WorkflowStep } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

const num = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : undefined; };

export const Route = createFileRoute("/playbooks_/$id/versions")({
  validateSearch: (search: Record<string, unknown>): { from?: number; to?: number } => {
    const from = num(search["from"]); const to = num(search["to"]);
    return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  },
  head: () => ({ meta: [{ title: "SOP 版本对比 · 线索 AI" }, { name: "description", content: "查看一套 SOP 不同版本之间步骤和写作要求的差别，并切换使用的版本。" }, { name: "robots", content: "noindex" }] }),
  component: VersionsPage,
});

const STATUS: Record<StepDiff["status"], { label: string; badge: string; card: string }> = {
  added: { label: "新增", badge: "bg-success-soft text-success", card: "border-success/40" },
  removed: { label: "删去", badge: "bg-destructive/10 text-destructive", card: "border-destructive/35" },
  changed: { label: "有改动", badge: "bg-attention-soft text-attention-foreground", card: "border-attention/45" },
  same: { label: "没变", badge: "bg-muted text-muted-foreground", card: "border-border" },
};

function VersionsPage() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const wb = useWorkbench();
  const fn = useServerFn(changePlaybook);
  const mut = useMutation({ mutationFn: fn });
  const [onlyChanged, setOnlyChanged] = useState(true);

  const playbook = wb.playbooks.find((p) => p.id === id) ?? null;
  const versions = useMemo(
    () => wb.versions.filter((v) => v.playbook_id === id).slice().sort((a, b) => b.version - a.version)
      .map((v) => { const parsed = stepSchema.array().safeParse(v.steps); return { ...v, parsed: parsed.success ? parsed.data : null }; }),
    [wb.versions, id],
  );

  if (!playbook) {
    return (
      <div className="mx-auto max-w-4xl px-5 py-10 text-sm text-muted-foreground">
        {wb.userId ? "没找到这套 SOP，可能已经删除。" : "登录后才能看自己的 SOP 版本。"}
        <Link to="/playbooks" className="ml-2 text-primary hover:underline">回到业务 SOP</Link>
      </div>
    );
  }

  const current = playbook.current_version;
  const has = (n: number | undefined) => n !== undefined && versions.some((v) => v.version === n);
  const toNo = has(search.to) ? search.to! : current;
  const fallbackFrom = versions.find((v) => v.version < toNo)?.version ?? versions.find((v) => v.version !== toNo)?.version ?? toNo;
  const fromNo = has(search.from) ? search.from! : fallbackFrom;
  const fromV = versions.find((v) => v.version === fromNo);
  const toV = versions.find((v) => v.version === toNo);
  const diff = fromV?.parsed && toV?.parsed ? diffSteps(fromV.parsed, toV.parsed) : null;
  const shown = diff ? diff.steps.filter((s) => !onlyChanged || s.status !== "same") : [];
  const pick = (patch: { from?: number; to?: number }) => void navigate({ to: ".", search: (prev) => ({ ...prev, ...patch }), replace: true });

  const useVersion = async (version: number, steps: WorkflowStep[]) => {
    try {
      await mut.mutateAsync({ data: { id: playbook.id, revision: playbook.revision, title: playbook.title, steps, note: "切换使用的版本", rollback: version } });
      await wb.refresh();
      toast.success(`已改用第 ${version} 版。只影响以后新开的任务，状态回到“试跑中”`);
    } catch (e) { toast.error(e instanceof Error ? e.message : "没有切换成功，请刷新后再试"); }
  };

  return (
    <div className="mx-auto max-w-5xl px-5 pb-14 pt-5 md:px-8">
      <Link to="/playbooks" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="size-3.5" />回到业务 SOP</Link>
      <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight"><GitCompare className="size-5 shrink-0 text-primary" /><span className="truncate">{playbook.title} · 版本对比</span></h1>
          <p className="mt-1 text-sm text-muted-foreground">目前在用第 {current} 版（{playbook.status === "fixed" ? "已固化" : "试跑中"}）。换版本只影响以后新开的任务，正在做的任务不受影响。</p>
        </div>
      </div>

      <section className="mt-5" aria-label="全部版本">
        <h2 className="text-sm font-semibold">全部版本（{versions.length}）</h2>
        <ul className="mt-2.5 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {versions.map((v) => {
            const inUse = v.version === current;
            return (
              <li key={v.id} className={`flex flex-col rounded-2xl border bg-card p-3.5 ${inUse ? "border-primary/60" : "border-border"}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">第 {v.version} 版</span>
                  {inUse
                    ? <span className="inline-flex items-center gap-1 rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-medium text-primary"><Check className="size-3" />在用</span>
                    : <span className="text-[11px] text-muted-foreground">{(v.created_at ?? "").slice(0, 10)}</span>}
                </div>
                <p className="mt-1 line-clamp-2 min-h-8 flex-1 text-xs leading-relaxed text-muted-foreground">{v.change_note || "没有写说明"}</p>
                <p className="mt-1.5 text-[11px] text-muted-foreground">{v.parsed ? `${v.parsed.length} 步` : "这一版读取失败"}{inUse && ` · ${(v.created_at ?? "").slice(0, 10)}`}</p>
                <div className="mt-2.5 flex items-center gap-2">
                  {!inUse && v.parsed && <Button size="sm" disabled={mut.isPending} onClick={() => void useVersion(v.version, v.parsed!)}>改用这一版</Button>}
                  {!inUse && <Button size="sm" variant="ghost" onClick={() => pick({ from: v.version, to: current })}>和在用的比</Button>}
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="mt-7" aria-label="两版差别">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-sm font-semibold">两版差别</h2>
          <div className="flex items-center gap-1.5 text-sm">
            <select aria-label="旧的一版" value={fromNo} onChange={(e) => pick({ from: Number(e.target.value) })} className="h-9 rounded-lg border border-input bg-background px-2.5">
              {versions.map((v) => <option key={v.id} value={v.version}>第 {v.version} 版{v.version === current ? "（在用）" : ""}</option>)}
            </select>
            <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
            <select aria-label="新的一版" value={toNo} onChange={(e) => pick({ to: Number(e.target.value) })} className="h-9 rounded-lg border border-input bg-background px-2.5">
              {versions.map((v) => <option key={v.id} value={v.version}>第 {v.version} 版{v.version === current ? "（在用）" : ""}</option>)}
            </select>
          </div>
          <label className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} className="size-3.5 accent-primary" />只看有变化的步骤
          </label>
        </div>

        {versions.length < 2 ? (
          <p className="mt-3 rounded-2xl border border-dashed border-border p-5 text-sm text-muted-foreground">这套 SOP 目前只有一个版本，改过步骤并保存后这里才有差别可看。</p>
        ) : fromNo === toNo ? (
          <p className="mt-3 rounded-2xl border border-dashed border-border p-5 text-sm text-muted-foreground">两边选的是同一版，请换一个版本来比。</p>
        ) : !diff ? (
          <p className="mt-3 rounded-2xl border border-dashed border-border p-5 text-sm text-muted-foreground">有一版的步骤读取失败，没法对比。</p>
        ) : (
          <>
            <p className="mt-3 text-sm text-muted-foreground">
              从第 {fromNo} 版到第 {toNo} 版：
              <span className="ml-1 font-medium text-success">新增 {diff.added} 步</span> ·
              <span className="ml-1 font-medium text-destructive">删去 {diff.removed} 步</span> ·
              <span className="ml-1 font-medium text-attention-foreground">改了 {diff.changed} 步</span> ·
              <span className="ml-1">没变 {diff.same} 步</span>
            </p>
            {shown.length === 0 ? (
              <p className="mt-3 rounded-2xl border border-dashed border-border p-5 text-sm text-muted-foreground">这两版的步骤和写作要求完全一样。</p>
            ) : (
              <ol className="mt-3 space-y-3">
                {shown.map((s, i) => <StepDiffCard key={`${s.before?.id ?? ""}-${s.after?.id ?? ""}-${i}`} step={s} fromNo={fromNo} toNo={toNo} />)}
              </ol>
            )}
            <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
              说明：这里比的是每一步自己写的要求，以及它绑定了哪一份写法规范。写法规范（Skill）里面的内容不分版本，在 <Link to="/skills" className="text-primary hover:underline">Skill</Link> 里改了之后，所有绑定它的版本都会用新的内容。
            </p>
          </>
        )}
      </section>
    </div>
  );
}

function StepDiffCard({ step, fromNo, toNo }: { step: StepDiff; fromNo: number; toNo: number }) {
  const st = STATUS[step.status];
  const s = step.after ?? step.before!;
  const ruleChanged = step.rules.some((r) => r.type !== "same");
  const showRules = step.status === "same" ? false : step.rules.length > 0 && (ruleChanged || step.status !== "changed");
  return (
    <li className={`rounded-2xl border bg-card p-4 ${st.card}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${st.badge}`}>{st.label}</span>
        <h3 className={`min-w-0 font-medium ${step.status === "removed" ? "text-muted-foreground line-through" : ""}`}>{s.title}</h3>
        <span className="text-xs text-muted-foreground">
          {step.status === "added" ? `第 ${toNo} 版的第 ${step.afterNo} 步` : step.status === "removed" ? `原来是第 ${fromNo} 版的第 ${step.beforeNo} 步` : step.moved || step.beforeNo !== step.afterNo ? `第 ${step.beforeNo} 步 → 第 ${step.afterNo} 步` : `第 ${step.afterNo} 步`}
        </span>
        {stepSkillsOf(s).length > 0 && step.status !== "changed" && (
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            写法规范：{stepSkillsOf(s).map((k) => k.name).join(" + ")}
          </span>
        )}
      </div>

      {step.changes.length > 0 && (
        <dl className="mt-3 space-y-1.5 text-sm">
          {step.changes.map((c) => (
            <div key={c.label} className="grid gap-1 sm:grid-cols-[7.5rem_minmax(0,1fr)]">
              <dt className="text-xs leading-6 text-muted-foreground">{c.label}</dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="rounded-md bg-destructive/10 px-1.5 py-0.5 text-destructive line-through decoration-destructive/50">{c.before}</span>
                <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="rounded-md bg-success-soft px-1.5 py-0.5 text-success">{c.after}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}

      {showRules && (
        <div className="mt-3">
          <p className="text-xs font-medium text-muted-foreground">这一步的写作要求</p>
          <ul className="mt-1.5 space-y-1 text-sm leading-relaxed">
            {step.rules.map((r, i) => (
              <li key={i} className={`flex gap-2 rounded-md px-2 py-1 ${r.type === "added" ? "bg-success-soft text-foreground" : r.type === "removed" ? "bg-destructive/10 text-muted-foreground line-through decoration-destructive/40" : "text-muted-foreground"}`}>
                <span aria-hidden className={`w-3 shrink-0 text-center font-mono ${r.type === "added" ? "text-success" : r.type === "removed" ? "text-destructive" : "text-transparent"}`}>{r.type === "added" ? "+" : r.type === "removed" ? "−" : "·"}</span>
                <span className="sr-only">{r.type === "added" ? "新增：" : r.type === "removed" ? "删去：" : ""}</span>
                <span className="min-w-0 whitespace-pre-wrap break-words">{r.text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {step.status === "changed" && step.changes.length === 0 && !ruleChanged && <p className="mt-2 text-xs text-muted-foreground">内容没变，只是先后顺序换了。</p>}
    </li>
  );
}
