import { useState } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { BellOff, Check, ChevronDown, EyeOff, GitCompareArrows, Loader2, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useConflictWatch } from '@/hooks/use-conflict-watch';
import { settleKnowledgeConflict } from '@/lib/knowledge-conflict.functions';
import type { Conflict, ConflictVerdict } from '@/lib/knowledge-conflict';
import { useWorkbench } from '@/lib/workbench-store';

// 知识库里的冲突：两份资料对同一件事说法不一样。AI 只指出来，以哪份为准由你点；点了以后写稿就照这个来。
export function KnowledgeConflicts() {
  const wb = useWorkbench();
  const watch = useConflictWatch();
  const settle = useServerFn(settleKnowledgeConflict);
  const [busy, setBusy] = useState('');
  const [left, setLeft] = useState<number | null>(null);
  const [showDone, setShowDone] = useState(false);
  const all = wb.kb.conflicts;
  const open = all.filter((c) => c.status === 'open');
  const done = all.filter((c) => c.status !== 'open');
  const waiting = watch.state?.waiting ? watch.state.left : 0;
  const decide = async (c: Conflict, verdict: ConflictVerdict) => {
    if (busy) return;
    setBusy(c.id);
    try {
      await settle({ data: { id: c.id, verdict } }); await wb.refresh();
      toast.success(
        verdict === 'reopen' ? '已重新打开（并恢复提醒）'
          : verdict === 'both' ? '记下了：这两句都对，以后不再提'
          : verdict === 'ignore' ? '已忽略这条提醒'
          : verdict === 'mute_pair' ? `已关闭《${c.a.title}》与《${c.b.title}》之间的冲突提醒`
          : `记下了：以《${(verdict === 'a' ? c.a : c.b).title}》为准，AI 以后照这个写`,
      );
    } catch (e) { toast.error(e instanceof Error ? e.message : '没有保存成功'); }
    finally { setBusy(''); }
  };
  const scanAll = async () => {
    if (left !== null) return;
    setLeft(waiting);
    try { const r = await watch.scanAll(setLeft); if (!r.found) toast.success('查完了，没有发现新的冲突'); }
    catch (e) { toast.error(e instanceof Error ? e.message : '这次没有查成功'); }
    finally { setLeft(null); }
  };
  if (!wb.userId || wb.demoMode) return null;
  if (!open.length && !done.length && !waiting && !watch.checking && left === null) return null;
  const sideCard = (c: Conflict, which: 'a' | 'b') => {
    const s = which === 'a' ? c.a : c.b;
    const kept = c.status === 'resolved' && c.keep === which;
    return (
      <div className={`min-w-0 rounded-xl border bg-card p-3 ${kept ? 'border-success/50' : 'border-border'}`}>
        <p className="truncate text-xs text-muted-foreground" title={s.title}>《{wb.mask(s.title)}》</p>
        <p className="mt-1 text-sm leading-relaxed">「{wb.mask(s.quote)}」</p>
        {c.status === 'open'
          ? <Button size="sm" variant="outline" className="mt-2 h-7 text-xs" disabled={!!busy} onClick={() => void decide(c, which)}><Check className="size-3.5" />以这份为准</Button>
          : kept && <p className="mt-2 inline-flex items-center gap-1 text-xs text-success"><Check className="size-3.5" />以这份为准</p>}
      </div>
    );
  };
  return (
    <section id="conflicts" aria-label="资料之间的冲突" data-testid="kb-conflicts" className="mb-4 scroll-mt-20">
      {(open.length > 0 || waiting > 0 || left !== null || watch.checking) && (
        <div className="rounded-2xl border border-attention/50 bg-attention-soft p-4 text-attention-foreground">
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <span className="flex min-w-0 items-center gap-2">
              <GitCompareArrows className="size-4 shrink-0" />
              <span>{open.length > 0
                ? <><span className="font-medium">有 {open.length} 处资料说法对不上。</span>你定以哪份为准，AI 以后就照这个写；没定之前它不会自己挑一边。</>
                : left !== null ? `正在查冲突，还剩 ${left} 份资料…` : watch.checking ? '正在检查新资料有没有和别的资料说法对不上…' : <><span className="font-medium">还有 {waiting} 份资料没查过冲突。</span>份数较多，等你点了再查。</>}</span>
            </span>
            {left !== null || (watch.checking && !open.length) ? <Loader2 className="size-4 shrink-0 animate-spin" /> : waiting > 0 && <Button size="sm" disabled={!!busy} onClick={() => void scanAll()}>查一遍</Button>}
          </div>
          {open.length > 0 && (
            <ul className="mt-3 space-y-3">
              {open.map((c) => (
                <li key={c.id} data-testid="conflict-card" className="rounded-xl bg-background/60 p-3 text-foreground">
                  <p className="text-sm font-medium">{wb.mask(c.topic)}</p>
                  {c.why && <p className="mt-0.5 text-xs text-muted-foreground">{wb.mask(c.why)}</p>}
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">{sideCard(c, 'a')}{sideCard(c, 'b')}</div>
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
                    <button type="button" disabled={!!busy} onClick={() => void decide(c, 'ignore')} data-testid="conflict-ignore" className="inline-flex items-center gap-1 hover:text-primary hover:underline"><EyeOff className="size-3" />忽略这一条</button>
                    <button type="button" disabled={!!busy} onClick={() => void decide(c, 'mute_pair')} data-testid="conflict-mute" className="inline-flex items-center gap-1 hover:text-primary hover:underline"><BellOff className="size-3" />这两份以后别再提醒</button>
                    <button type="button" disabled={!!busy} onClick={() => void decide(c, 'both')} className="hover:text-primary hover:underline">两句都对，不算冲突</button>
                    <span>想彻底消掉：把不对的那份资料改掉，这一条会自动消失。</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {done.length > 0 && (
        <div className="mt-2 text-xs text-muted-foreground">
          <button type="button" aria-expanded={showDone} onClick={() => setShowDone(!showDone)} className="inline-flex items-center gap-1 hover:text-foreground"><ChevronDown className={`size-3.5 transition-transform ${showDone ? 'rotate-180' : ''}`} />已对齐 {done.length} 处</button>
          {showDone && (
            <ul className="mt-2 space-y-2">
              {done.map((c) => (
                <li key={c.id} className="rounded-xl border border-border bg-card p-3 text-foreground">
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 truncate text-sm font-medium">{wb.mask(c.topic)}<span className="ml-2 text-xs font-normal text-muted-foreground">{c.status === 'ignored' ? (c.note || '已忽略 / 不算冲突') : '已定口径'}</span></p>
                    <button type="button" disabled={!!busy} onClick={() => void decide(c, 'reopen')} className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-primary"><RotateCcw className="size-3" />重新定</button>
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">{sideCard(c, 'a')}{sideCard(c, 'b')}</div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
