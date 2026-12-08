import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Loader2, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useWorkbench } from '@/lib/workbench-store';

const STARTERS = ['把没归类的事归到合适的项目', '现在先处理哪一件', '新建一件事：'];

// 任务清单右侧的对话栏：让 AI 帮着归类、调优先级、新建或清理任务。和知识库页同一个长相，默认收起。
// AI 只提方案：归类要点「就这么定」；新建、删除在页面上逐项点，删除还会再核对一次。
export function TaskListChat({ onClose }: { onClose?: () => void }) {
  const wb = useWorkbench();
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const talk = wb.chat.filter((m) => m.surface === 'tasks').slice(-12);
  const last = talk[talk.length - 1];
  const busy = wb.assistant.busy;
  const chips = busy ? [] : last?.role === 'ai' && last.suggestions.length ? last.suggestions : STARTERS;
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [talk.length, wb.assistant.partial, busy]);
  const send = (message: string) => { const said = message.trim(); if (!said || busy) return; setText(''); void wb.ask('tasks', said.slice(0, 2000)); };
  return (
    <section aria-label="和 AI 说任务" data-testid="tasks-chat" className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary"><Sparkles className="size-3.5" /></span>
        <div className="min-w-0 flex-1"><p className="text-sm font-semibold leading-tight">和 AI 说任务</p><p className="truncate text-xs text-muted-foreground">AI 只提方案，你点了才生效</p></div>
        {onClose && <button type="button" aria-label="收起对话" title="收起" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-4" /></button>}
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3 text-sm" aria-live="polite" aria-label="对话记录">
        {!talk.length && !busy && <p className="text-xs leading-relaxed text-muted-foreground">可以让它把任务归到项目、调优先级和长短期，也可以说要新建或删掉哪几件事。它只列方案：归类点「就这么定」才生效，新建和删除在左边逐项点。</p>}
        {talk.map((m) => (
          <div key={m.id} className={m.role === 'user' ? 'ml-6 flex justify-end' : 'mr-6'}>
            <p className={`inline-block whitespace-pre-wrap rounded-2xl px-3 py-2 leading-relaxed ${m.role === 'user' ? 'rounded-br-md bg-primary text-primary-foreground' : 'rounded-bl-md bg-muted'}`}>{wb.mask(m.content)}</p>
          </div>
        ))}
        {busy && <>
          {wb.assistant.pending && <div className="ml-6 flex justify-end"><p className="inline-block whitespace-pre-wrap rounded-2xl rounded-br-md bg-primary px-3 py-2 leading-relaxed text-primary-foreground">{wb.assistant.pending}</p></div>}
          <p className="mr-6 whitespace-pre-wrap rounded-2xl rounded-bl-md bg-muted px-3 py-2 leading-relaxed" role="status">{wb.assistant.partial ? wb.mask(wb.assistant.partial) : <span className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />{wb.assistant.status || 'AI 正在想…'}</span>}</p>
        </>}
        <div ref={end} />
      </div>
      <div className="border-t border-border p-3">
        {chips.length > 0 && <div className="mb-2 flex flex-wrap gap-1.5" aria-label="可以这样说">{chips.map((c) => <button key={c} type="button" onClick={() => (c.endsWith('：') ? setText(c) : send(c))} className="rounded-full border border-border bg-background px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:border-primary hover:text-primary">{c}</button>)}</div>}
        <Textarea aria-label="和 AI 说任务" rows={2} value={text} maxLength={2000} disabled={busy} placeholder="想怎么归类、要新建或清理哪些事…" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }} className="min-h-14 resize-none rounded-xl text-sm" />
        <div className="mt-2 flex justify-end"><Button size="sm" aria-label="发送" disabled={busy || !text.trim()} className="rounded-xl" onClick={() => send(text)}>发送<ArrowUp className="size-4" /></Button></div>
      </div>
    </section>
  );
}
