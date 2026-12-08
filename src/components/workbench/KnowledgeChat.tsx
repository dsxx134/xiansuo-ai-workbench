import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Loader2, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { SupplementComposer } from './SupplementComposer';
import type { ImageRef } from '@/lib/workbench-engine';
import { useWorkbench } from '@/lib/workbench-store';

const STARTERS = ['帮我把未分类的资料归好类', '哪些资料说法对不上', '知识库现在还缺什么'];

// 知识库页右侧的对话栏：和 AI 一轮一轮商量怎么整理。AI 只提方案，分类和口径都要你在页面上点了才生效。
// 只有知识库页有这一栏（机主 2026-12-08 定：底部悬浮框太抢眼）；任务页仍是底部对话框。
export function KnowledgeChat({ onClose }: { onClose?: () => void }) {
  const wb = useWorkbench();
  const [text, setText] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const end = useRef<HTMLDivElement>(null);
  const talk = wb.chat.filter((m) => m.surface === 'knowledge').slice(-12);
  const last = talk[talk.length - 1];
  const busy = wb.assistant.busy;
  const chips = busy ? [] : last?.role === 'ai' && last.suggestions.length ? last.suggestions : STARTERS;
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [talk.length, wb.assistant.partial, busy]);
  const send = (message: string) => {
    const said = message.trim();
    if (!said || busy) return;
    if (images.length) toast.info('这里的对话暂时看不了图片，只带上文字和引用的资料');
    const cited = wb.materials.filter((m) => ids.includes(m.id)).map((m) => `《${m.title}》`);
    setText(''); setIds([]); setImages([]);
    void wb.ask('knowledge', `${said}${cited.length ? `\n（我指的是这几份资料：${cited.join('、')}）` : ''}`.slice(0, 2000));
  };
  return (
    <section aria-label="和 AI 说知识库" data-testid="kb-chat" className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary"><Sparkles className="size-3.5" /></span>
        <div className="min-w-0 flex-1"><p className="text-sm font-semibold leading-tight">和 AI 说知识库</p><p className="truncate text-xs text-muted-foreground">AI 只提方案，你点了才生效</p></div>
        {onClose && <button type="button" aria-label="收起对话" title="收起" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-4" /></button>}
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3 text-sm" aria-live="polite" aria-label="对话记录">
        {!talk.length && !busy && <p className="text-xs leading-relaxed text-muted-foreground">可以让它整理分类、讲清哪两份资料说法对不上、看看还缺什么资料。分类方案和冲突的口径，都在左边页面上点了才算。</p>}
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
        {chips.length > 0 && <div className="mb-2 flex flex-wrap gap-1.5" aria-label="可以这样说">{chips.map((c) => <button key={c} type="button" onClick={() => send(c)} className="rounded-full border border-border bg-background px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:border-primary hover:text-primary">{c}</button>)}</div>}
        <SupplementComposer compact label="和 AI 说知识库" placeholder="哪些资料该放哪、哪两份说法对不上…" value={text} onChange={setText} materialIds={ids} onMaterialIds={setIds} images={images} onImages={setImages} disabled={busy} />
        <div className="mt-2 flex justify-end"><Button size="sm" aria-label="发送" disabled={busy || !text.trim()} className="rounded-xl" onClick={() => send(text)}>发送<ArrowUp className="size-4" /></Button></div>
      </div>
    </section>
  );
}
