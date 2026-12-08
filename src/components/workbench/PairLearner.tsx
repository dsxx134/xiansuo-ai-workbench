import { useState } from "react";
import { Loader2, Plus, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { aiStream } from "@/lib/ai-stream";
import { PAIR_LIMIT, PAIR_TEXT_LIMIT, usablePairs, type EditPair } from "@/lib/memory-preferences";

// 机主贴进「原稿 / 修改稿」，模型提炼成待确认的写作偏好。提炼出的规则只进待确认区。
export function PairLearner({ sops, defaultScope, onDone, onClose }: {
  sops: { id: string; title: string }[];
  defaultScope: string;
  onDone: (summary: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const [pairs, setPairs] = useState<EditPair[]>([{ before: "", after: "" }]);
  const [scope, setScope] = useState(defaultScope);
  const [status, setStatus] = useState("");
  const ready = usablePairs(pairs);
  const patch = (i: number, change: Partial<EditPair>) => setPairs((a) => a.map((p, k) => (k === i ? { ...p, ...change } : p)));

  const submit = async () => {
    if (status || !ready.length) return;
    setStatus("正在连接模型…");
    try {
      const res = (await aiStream("/api/learn-preferences", { playbookId: scope === "global" ? null : scope, pairs: ready }, { status: setStatus })) as { summary?: string; created?: unknown[]; skippedDuplicate?: number };
      await onDone(res.summary ?? "");
      const n = res.created?.length ?? 0;
      if (n) { toast.success(`提炼出 ${n} 条写作偏好，请在下面逐条确认`); setPairs([{ before: "", after: "" }]); onClose(); }
      else toast.info(res.skippedDuplicate ? "这几处改动对应的偏好已经在你的记忆里了，没有新增" : "这次没有提炼出稳定的写作偏好，可以换一组改动更明显的稿子");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "这次没有提炼成功，你填的内容还在，可以再试");
    } finally { setStatus(""); }
  };

  return (
    <section className="rounded-2xl border-2 border-primary/70 bg-card p-5" aria-label="提交原稿和修改稿">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">提交原稿和修改稿</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">左边贴原来的稿子，右边贴你改好的。模型对比两边的差别，提炼成几条写作偏好放到下面等你确认；你确认之后，以后写稿才会照着做。</p>
        </div>
        <button type="button" aria-label="收起" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-4" /></button>
      </div>

      <div className="mt-4 space-y-3">
        {pairs.map((p, i) => (
          <div key={i} className="rounded-xl border border-border bg-background/60 p-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="font-medium text-foreground">第 {i + 1} 组</span>
              {pairs.length > 1 && <button type="button" disabled={!!status} onClick={() => setPairs((a) => a.filter((_, k) => k !== i))} className="hover:text-destructive">去掉这一组</button>}
            </div>
            <div className="mt-2 grid gap-3 md:grid-cols-2">
              <label className="block text-xs text-muted-foreground">原稿
                <Textarea className="mt-1.5 min-h-36 text-sm text-foreground" value={p.before} maxLength={PAIR_TEXT_LIMIT} disabled={!!status} onChange={(e) => patch(i, { before: e.target.value })} placeholder="AI 写的，或你自己最初写的那一版" />
              </label>
              <label className="block text-xs text-muted-foreground">修改稿
                <Textarea className="mt-1.5 min-h-36 text-sm text-foreground" value={p.after} maxLength={PAIR_TEXT_LIMIT} disabled={!!status} onChange={(e) => patch(i, { after: e.target.value })} placeholder="你改完、真正发出去的那一版" />
              </label>
            </div>
            {p.before.trim() && p.before.trim() === p.after.trim() && <p className="mt-2 text-xs text-attention-foreground">两边完全一样，这一组不会送去提炼。</p>}
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        {pairs.length < PAIR_LIMIT && (
          <Button size="sm" variant="outline" disabled={!!status} onClick={() => setPairs((a) => [...a, { before: "", after: "" }])}><Plus className="size-3.5" />再加一组</Button>
        )}
        <label className="flex items-center gap-2 text-xs text-muted-foreground">用在
          <select aria-label="提炼出的偏好用在哪里" value={scope} disabled={!!status} onChange={(e) => setScope(e.target.value)} className="h-9 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground">
            <option value="global">所有业务</option>
            {sops.map((s) => <option key={s.id} value={s.id}>只用在：{s.title}</option>)}
          </select>
        </label>
        <Button size="sm" className="sm:ml-auto" disabled={!!status || !ready.length} onClick={() => void submit()}>
          {status ? <><Loader2 className="size-3.5 animate-spin" />正在提炼…</> : <><Sparkles className="size-3.5" />提炼写作偏好</>}
        </Button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground" role="status">{status || `每次最多 ${PAIR_LIMIT} 组，每段最多 ${PAIR_TEXT_LIMIT} 字。提炼会用一次模型额度。`}</p>
    </section>
  );
}
