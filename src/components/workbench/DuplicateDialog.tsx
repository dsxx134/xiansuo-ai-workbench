import { useEffect, useState } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { Check, Copy, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { registerDuplicateDialog, type DupAnswer } from '@/lib/duplicate-ask';
import { keepKnowledgeDuplicates, type DupGroupView } from '@/lib/knowledge-dedupe.functions';
import { useWorkbench } from '@/lib/workbench-store';

const BOTH = 'both';
// 整个应用只有这一个“重复资料留哪份”的对话框：上传后发现重复、或在知识库里点“看看留哪个”，都走这里。
export function DuplicateDialog() {
  const wb = useWorkbench();
  const keepBoth = useServerFn(keepKnowledgeDuplicates);
  const [ask, setAsk] = useState<{ groups: DupGroupView[]; done: (a: DupAnswer) => void } | null>(null);
  const [choice, setChoice] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    registerDuplicateDialog((groups, done) => { setChoice(groups.map((g) => g.keepId)); setAsk({ groups, done }); });
    return () => registerDuplicateDialog(null);
  }, []);

  const close = (answer: DupAnswer) => { ask?.done(answer); setAsk(null); setBusy(false); };
  const apply = async () => {
    if (!ask || busy) return;
    setBusy(true);
    const answer: DupAnswer = {}; const remove: string[] = [];
    try {
      for (const [i, g] of ask.groups.entries()) {
        const keep = choice[i] ?? g.keepId;
        if (keep === BOTH) { await keepBoth({ data: { ids: g.files.map((f) => f.id).slice(0, 20) } }); continue; }
        for (const f of g.files) if (f.id !== keep) { remove.push(f.id); answer[f.id] = keep; }
      }
      if (remove.length) {
        const ok = await wb.removeMaterials(remove);
        if (!ok) { setBusy(false); return; }
        toast.success(`已把 ${remove.length} 份重复的移进回收站，随时可以恢复`);
      } else await wb.refresh();
      close(answer);
    } catch (e) { toast.error(e instanceof Error ? e.message : '没有处理成功，什么都没有动'); setBusy(false); }
  };

  return (
    <Dialog open={!!ask} onOpenChange={(o) => { if (!o && !busy) close({}); }}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid="duplicate-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Copy className="size-4 text-attention" />知识库里有重复的资料，留哪份？</DialogTitle>
          <DialogDescription>每一组都帮你挑了一份建议留下的，你可以改。没留的那份只是移进回收站，可以恢复；你电脑上的文件不会动。</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {ask?.groups.map((g, i) => (
            <fieldset key={g.files.map((f) => f.id).join('-')} className="rounded-xl border border-border p-3" data-testid="duplicate-group">
              <legend className="px-1 text-xs text-muted-foreground">第 {i + 1} 组 · {g.kind === 'same' ? '内容一样' : '内容大部分一样'}</legend>
              <div className="space-y-2">
                {g.files.map((f) => { const on = choice[i] === f.id; return (
                  <label key={f.id} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-2.5 text-sm transition-colors ${on ? 'border-primary bg-primary-soft' : 'border-border hover:border-primary/50'}`}>
                    <input type="radio" name={`dup-${i}`} className="mt-1 accent-primary" checked={on} disabled={busy} onChange={() => setChoice((c) => c.map((x, idx) => (idx === i ? f.id : x)))} aria-label={`留「${f.title}」`} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="truncate font-medium">{f.title}</span>{g.keepId === f.id && <span className="shrink-0 rounded-full bg-success-soft px-2 py-0.5 text-xs text-success">建议留：{g.reason}</span>}</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{f.category || '未分类'}{f.path ? ` · ${f.path}` : ''} · {f.chars} 字 · {f.updatedAt.slice(0, 10)} 更新</span>
                      {!wb.demoMode && <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">{f.opening}</span>}
                    </span>
                  </label>
                ); })}
                <label className={`flex cursor-pointer items-center gap-3 rounded-lg border border-dashed p-2.5 text-sm ${choice[i] === BOTH ? 'border-primary bg-primary-soft' : 'border-border'}`}>
                  <input type="radio" name={`dup-${i}`} className="accent-primary" checked={choice[i] === BOTH} disabled={busy} onChange={() => setChoice((c) => c.map((x, idx) => (idx === i ? BOTH : x)))} />
                  <span>都留着，这一组以后不用再提醒</span>
                </label>
              </div>
            </fieldset>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => close({})}>先不处理</Button>
          <Button disabled={busy} onClick={() => void apply()}>{busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}按选的处理</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
