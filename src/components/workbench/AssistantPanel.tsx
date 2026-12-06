import { useEffect, useRef, useState } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { Activity, ArrowUp, Check, Loader2, MessageCircle, PanelRightClose, Sparkles, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { changePlaybook } from '@/lib/workbench.functions';
import { useWorkbench, type Surface } from '@/lib/workbench-store';

// 四个板块右侧同一位置的对话栏：样子和用法完全一样，只是“能帮你调什么”随板块变化。
const SURFACES: Record<Surface, { label: string; can: string; starters: string[]; placeholder: string }> = {
  home: { label: '首页', can: '看看什么在等你、先做哪件', starters: ['现在有什么在等我？', '今天先做哪件？'], placeholder: '问问现在的进展…' },
  tasks: { label: '任务清单', can: '重新分组、调优先级和长短期', starters: ['把未归类的任务分一下', '哪些该排到最前？', '按客户重新分组'], placeholder: '说说想怎么整理…' },
  sop: { label: '业务 SOP', can: '一句话改步骤，存成新的一版', starters: ['哪一步之前该让我补充？', '加一步让我确认主推产品', '这套流程哪里不够稳？'], placeholder: '说说想改哪一步…' },
  knowledge: { label: '知识库', can: '整理分类、补上缺的分类', starters: ['把全部文件整理一遍', '客户资料按行业再分一层', '预置分类还缺什么？'], placeholder: '说说想怎么分类…' },
};
export const surfaceOf = (pathname: string): Surface | null =>
  pathname === '/' ? 'home' : pathname.startsWith('/tasks') || pathname.startsWith('/results') ? 'tasks' : pathname.startsWith('/playbooks') ? 'sop' : pathname.startsWith('/materials') ? 'knowledge' : null;

export function AssistantPanel({ surface, taskId, onClose }: { surface: Surface; taskId: string | null; onClose: () => void }) {
  const wb = useWorkbench();
  const save = useServerFn(changePlaybook);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState('');
  const [saving, setSaving] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const info = SURFACES[surface];
  // 打开着一件已经开始的事时，可以切到“工作过程”看 AI 一步步做了什么。
  const canProcess = !!taskId && wb.hasTask && wb.task.status !== 'draft';
  const tab = canProcess ? wb.panel.tab : 'chat';
  const playbookId = wb.playbooks.some((p) => p.id === picked) ? picked : wb.playbooks[0]?.id ?? null;
  const last = wb.chat[wb.chat.length - 1];
  const chips = wb.assistant.busy ? [] : last?.role === 'ai' && last.surface === surface && last.suggestions.length ? last.suggestions : info.starters;
  const send = (message: string) => { if (!message.trim() || wb.assistant.busy) return; setText(''); void wb.ask(surface, message, { taskId, playbookId: surface === 'sop' ? playbookId : null }); };
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [wb.chat.length, wb.assistant.partial, wb.assistant.busy, surface, tab, wb.task.seq, wb.ai.text, wb.ai.status]);

  const applyLayout = async () => {
    if (!wb.layoutProposal) return;
    const n = wb.layoutProposal.length;
    if (await wb.changeLayout(wb.layoutProposal, 'AI 整理之前')) { wb.setLayoutProposal(null); toast.success(`已调整 ${n} 件。改动前的结构已备份，可在“还原”里找回`); }
  };
  const applySop = async () => {
    const sp = wb.sopProposal; const p = wb.playbooks.find((x) => x.id === sp?.playbookId);
    if (!sp || !p) { wb.setSopProposal(null); return; }
    setSaving(true);
    try { await save({ data: { id: p.id, revision: p.revision, title: p.title, steps: sp.steps, note: sp.note } }); await wb.refresh(); wb.setSopProposal(null); toast.success('已存为新的一版，回到“试跑中”'); }
    catch (e) { toast.error(e instanceof Error ? e.message : '没有保存成功'); }
    finally { setSaving(false); }
  };

  return (
    <aside aria-label="AI 对话栏" className="sticky top-0 z-30 flex h-screen w-72 shrink-0 flex-col border-l border-border bg-card max-lg:fixed max-lg:right-0 max-lg:shadow-soft xl:w-80">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <span className="flex size-8 items-center justify-center rounded-xl bg-primary text-primary-foreground"><Sparkles className="size-4" /></span>
        <div className="min-w-0 flex-1"><p className="text-sm font-semibold leading-tight">AI 助手 · {info.label}</p><p className="truncate text-xs text-muted-foreground">能帮你：{info.can}</p></div>
        {wb.chat.length > 0 && <button type="button" aria-label="清空对话" title="清空对话" disabled={wb.assistant.busy} onClick={() => { if (window.confirm('清空右侧的全部对话记录？任务、SOP 和资料不受影响。')) void wb.resetChat(); }} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><Trash2 className="size-4" /></button>}
        <button type="button" aria-label="收起对话栏" title="收起" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><PanelRightClose className="size-4" /></button>
      </div>

      {canProcess && (
        <div className="grid grid-cols-2 gap-1 border-b border-border p-1.5 text-xs" role="tablist" aria-label="右侧栏内容">
          {([['chat', '和 AI 说', MessageCircle], ['process', '工作过程', Activity]] as const).map(([key, label, Icon]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => wb.showPanel(key)} className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors ${tab === key ? 'bg-primary-soft font-medium text-primary' : 'text-muted-foreground hover:bg-muted'}`}><Icon className="size-3.5" />{label}</button>
          ))}
        </div>
      )}
      {tab === 'process' && (
        <div className="min-h-0 flex-1 overflow-auto px-4 py-3 text-sm" aria-live="polite" aria-label="AI 的工作过程">
          <ol className="relative space-y-3 border-l border-border pl-4">
            {[...wb.task.activity].reverse().map((a) => { const human = a.text.startsWith('你'); return (
              <li key={a.id} className="relative">
                <span className={`absolute -left-[21px] top-1.5 size-2.5 rounded-full ring-2 ring-card ${human ? 'bg-attention' : 'bg-primary'}`} aria-hidden />
                <p className="text-[11px] text-muted-foreground">{human ? '你' : 'AI'}</p>
                <p className="leading-relaxed">{wb.mask(a.text)}</p>
              </li>
            ); })}
            {wb.ai.active && (
              <li className="relative" role="status">
                <span className="absolute -left-[21px] top-1.5 size-2.5 animate-pulse rounded-full bg-primary ring-2 ring-card" aria-hidden />
                <p className="flex items-center gap-1.5 text-[11px] text-primary"><Loader2 className="size-3 animate-spin" />{wb.ai.status || 'AI 正在做…'}</p>
                {wb.ai.text && <p className="mt-1 line-clamp-[12] whitespace-pre-wrap rounded-xl bg-muted p-2 text-xs leading-relaxed text-muted-foreground">{wb.mask(wb.ai.text.slice(-600))}</p>}
              </li>
            )}
          </ol>
          {!wb.task.activity.length && !wb.ai.active && <p className="text-xs text-muted-foreground">这件事还没有开始。</p>}
          <p className="mt-4 text-[11px] text-muted-foreground">蓝点是 AI 做的，橙点是你做的决定。做好的东西在中间的卡片里，由你判断是否采用。</p>
          <div ref={end} />
        </div>
      )}

      {tab === 'chat' && surface === 'sop' && wb.playbooks.length > 0 && (
        <label className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">调整
          <select aria-label="要调整哪一套 SOP" value={playbookId ?? ''} onChange={(e) => setPicked(e.target.value)} className="min-w-0 flex-1 rounded-md border border-input bg-card px-2 py-1 text-foreground">{wb.playbooks.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}</select>
        </label>
      )}

      {tab === 'chat' && <><div className="min-h-0 flex-1 space-y-2 overflow-auto px-4 py-3 text-sm" aria-live="polite" aria-label="对话记录">
        {!wb.chat.length && !wb.assistant.busy && <p className="rounded-xl bg-muted p-3 text-xs leading-relaxed text-muted-foreground">{wb.userId ? '想调整这个板块里的任何东西，说一句就行。我只提方案，你点头才生效。' : '登录后可以在这里和 AI 对话。'}</p>}
        {wb.chat.map((m) => (
          <div key={m.id} className={m.role === 'user' ? 'ml-6' : 'mr-4'}>
            {m.surface !== surface && <p className={`mb-0.5 text-[11px] text-muted-foreground ${m.role === 'user' ? 'text-right' : ''}`}>在{SURFACES[m.surface as Surface]?.label ?? '别处'}</p>}
            <p className={`whitespace-pre-wrap rounded-2xl px-3 py-2 leading-relaxed ${m.role === 'user' ? 'rounded-br-md bg-primary text-primary-foreground' : 'rounded-bl-md bg-muted'}`}>{wb.mask(m.content)}</p>
          </div>
        ))}
        {wb.assistant.busy && <>
          <p className="ml-6 whitespace-pre-wrap rounded-2xl rounded-br-md bg-primary px-3 py-2 leading-relaxed text-primary-foreground">{wb.assistant.pending}</p>
          <p className="mr-4 whitespace-pre-wrap rounded-2xl rounded-bl-md bg-muted px-3 py-2 leading-relaxed" role="status">{wb.assistant.partial ? wb.mask(wb.assistant.partial) : <span className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />{wb.assistant.status}</span>}</p>
        </>}
        {surface === 'tasks' && wb.layoutProposal && !wb.assistant.busy && (
          <div className="rounded-2xl border border-attention/50 bg-attention-soft p-3 text-attention-foreground" data-testid="layout-proposal">
            <p className="font-medium">方案：{wb.layoutProposal.length} 件任务会调整</p>
            <p className="mt-0.5 text-xs">左边已按方案预览，改动的任务有标记。任务和成果一件都不会少。</p>
            <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => void applyLayout()}><Check className="size-3.5" />就这么定</Button><Button size="sm" variant="outline" className="bg-card" onClick={() => wb.setLayoutProposal(null)}><X className="size-3.5" />不采用</Button></div>
          </div>
        )}
        {surface === 'sop' && wb.sopProposal && !wb.assistant.busy && (
          <div className="rounded-2xl border border-attention/50 bg-attention-soft p-3 text-attention-foreground" data-testid="sop-proposal">
            <p className="font-medium">「{wb.sopProposal.title}」的改动方案</p>
            <p className="mt-0.5 text-xs">{wb.sopProposal.note}</p>
            <ol className="mt-2 space-y-1 text-xs">{wb.sopProposal.steps.map((s, i) => <li key={s.id} className="rounded-lg bg-card px-2 py-1 text-foreground">{i + 1}. {s.title}{s.ask.trim() && <span className="text-attention-foreground"> · 先等你补充</span>}</li>)}</ol>
            <div className="mt-2 flex gap-2"><Button size="sm" disabled={saving} onClick={() => void applySop()}><Check className="size-3.5" />{saving ? '正在保存…' : '存为新的一版'}</Button><Button size="sm" variant="outline" className="bg-card" disabled={saving} onClick={() => wb.setSopProposal(null)}><X className="size-3.5" />不采用</Button></div>
            <p className="mt-2 text-[11px]">存下后回到“试跑中”，要再跑顺一次才能固化。</p>
          </div>
        )}
        <div ref={end} />
      </div>

      <div className="border-t border-border p-3">
        {wb.userId && chips.length > 0 && <div className="mb-2 flex flex-wrap gap-1.5" aria-label="可以这样说">{chips.map((c) => <button key={c} type="button" onClick={() => send(c)} className="rounded-full border border-border bg-background px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:border-primary hover:text-primary">{c}</button>)}</div>}
        <form className="flex items-end gap-2 rounded-2xl border border-input bg-background p-1.5 focus-within:border-primary" onSubmit={(e) => { e.preventDefault(); send(text); }}>
          <textarea aria-label="对 AI 说" rows={2} value={text} maxLength={2000} disabled={!wb.userId || wb.assistant.busy} placeholder={wb.userId ? info.placeholder : '登录后可用'} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }} className="min-h-10 min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-sm outline-hidden placeholder:text-muted-foreground" />
          <Button type="submit" size="icon" aria-label="发送" disabled={!wb.userId || wb.assistant.busy || !text.trim()} className="size-8 shrink-0 rounded-xl"><ArrowUp className="size-4" /></Button>
        </form>
      </div></>}
    </aside>
  );
}
