import { useEffect, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { ArrowUp, Check, Loader2, PenLine, Play, Sparkles, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDelete } from './ConfirmDelete';
import { changePlaybook } from '@/lib/workbench.functions';
import { useWorkbench } from '@/lib/workbench-store';

// 工作台里的 AI 只谈业务。起草、修改 SOP 的对话就放在「业务 SOP」页面中间：
// 你说想建什么或想改哪一步 → AI 给方案卡 → 你点了才存成新的试跑版。全站不再有右侧对话栏。
const STARTERS = ['帮我起草一套朋友圈日更 SOP', '哪一步之前该让我补充？', '这套流程哪里不够稳？'];
const CREATE_NEW = '__new__';

export function SopChat() {
  const wb = useWorkbench();
  const navigate = useNavigate();
  const save = useServerFn(changePlaybook);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState('');
  const [saving, setSaving] = useState(false);
  const [justCreated, setJustCreated] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const playbookId = picked === CREATE_NEW ? null : wb.playbooks.some((p) => p.id === picked) ? picked : wb.playbooks[0]?.id ?? null;
  const talk = wb.chat.filter((m) => m.surface === 'sop').slice(-12);
  const last = talk[talk.length - 1];
  const chips = wb.assistant.busy ? [] : last?.role === 'ai' && last.suggestions.length ? last.suggestions : STARTERS;
  const send = (message: string) => { if (!message.trim() || wb.assistant.busy) return; setText(''); setJustCreated(null); void wb.ask('sop', message, { taskId: null, playbookId }); };
  const moved = useRef(false);
  useEffect(() => { if (!moved.current) { moved.current = true; return; } end.current?.scrollIntoView({ block: 'nearest' }); }, [talk.length, wb.assistant.partial, wb.assistant.busy, wb.sopProposal]);

  const applySop = async () => {
    const sp = wb.sopProposal;
    if (!sp) return;
    setSaving(true);
    try {
      if (sp.mode === 'create') {
        await save({ data: { title: sp.title, purpose: sp.purpose, steps: sp.steps, note: sp.note } });
        await wb.refresh(); wb.setSopProposal(null); setJustCreated(sp.title);
        toast.success(`已创建 SOP「${sp.title}」（试跑中），现在可以直接去试跑`);
      } else {
        const p = wb.playbooks.find((x) => x.id === sp.playbookId);
        if (!p) { wb.setSopProposal(null); return; }
        await save({ data: { id: p.id, revision: p.revision, title: p.title, purpose: sp.purpose || p.purpose, steps: sp.steps, note: sp.note } });
        await wb.refresh(); wb.setSopProposal(null); toast.success('已存为新的一版，回到“试跑中”');
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : '没有保存成功'); }
    finally { setSaving(false); }
  };
  const openInEditor = () => {
    const sp = wb.sopProposal;
    if (!sp) return;
    wb.setSopDraft({ title: sp.title, purpose: sp.purpose, note: sp.note, steps: sp.steps });
    wb.setSopProposal(null);
  };
  const busy = wb.assistant.busy;
  const showTalk = talk.length > 0 || busy || !!wb.sopProposal || !!justCreated;

  return (
    <section aria-label="和 AI 商量 SOP" data-testid="sop-chat" className="mt-4 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center gap-2">
        <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground"><Sparkles className="size-3.5" /></span>
        <div className="min-w-0 flex-1"><p className="text-sm font-semibold leading-tight">和 AI 商量 SOP</p><p className="truncate text-xs text-muted-foreground">说想建什么、想改哪一步。AI 只给方案，你点了才生效。</p></div>
        {talk.length > 0 && (
          <ConfirmDelete title="清空全部对话记录？" action="清空对话" trigger={<button type="button" aria-label="清空对话" title="清空对话" disabled={busy} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><Trash2 className="size-4" /></button>}
            onConfirm={async () => { await wb.resetChat(); toast.success('对话已清空'); return true; }}>
            <p>会清空和 AI 的对话记录，清空后不能恢复。</p>
            <p>会保留：你的全部任务、成果、SOP 和知识库资料。</p>
          </ConfirmDelete>
        )}
      </div>

      {showTalk && (
        <div className="mt-3 max-h-[26rem] space-y-2 overflow-y-auto text-sm" aria-live="polite" aria-label="对话记录">
          {talk.map((m) => (
            <div key={m.id} className={m.role === 'user' ? 'ml-10 flex justify-end' : 'mr-10'}>
              <p className={`inline-block whitespace-pre-wrap rounded-2xl px-3 py-2 leading-relaxed ${m.role === 'user' ? 'rounded-br-md bg-primary text-primary-foreground' : 'rounded-bl-md bg-muted'}`}>{wb.mask(m.content)}</p>
            </div>
          ))}
          {busy && <>
            {wb.assistant.pending && <div className="ml-10 flex justify-end"><p className="inline-block whitespace-pre-wrap rounded-2xl rounded-br-md bg-primary px-3 py-2 leading-relaxed text-primary-foreground">{wb.assistant.pending}</p></div>}
            <p className="mr-10 whitespace-pre-wrap rounded-2xl rounded-bl-md bg-muted px-3 py-2 leading-relaxed" role="status">{wb.assistant.partial ? wb.mask(wb.assistant.partial) : <span className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />{wb.assistant.status || 'AI 正在想…'}</span>}</p>
          </>}
          {wb.sopProposal && !busy && (
            <div className="rounded-2xl border border-attention/50 bg-attention-soft p-3 text-attention-foreground" data-testid="sop-proposal">
              <p className="font-medium">{wb.sopProposal.mode === 'create' ? `新建 SOP 方案：「${wb.sopProposal.title}」` : `「${wb.sopProposal.title}」的改动方案`}</p>
              {wb.sopProposal.purpose && <p className="mt-1 text-xs opacity-90">适用：{wb.sopProposal.purpose}</p>}
              <p className="mt-0.5 text-xs">{wb.sopProposal.note}</p>
              <ol className="mt-2 space-y-1 text-xs">{wb.sopProposal.steps.map((s, i) => <li key={s.id} className="rounded-lg bg-card px-2 py-1 text-foreground">{i + 1}. {s.title}{s.ask.trim() && <span className="text-attention-foreground"> · 先等你补充</span>}{s.kind !== 'work' && <span className="text-attention-foreground"> · 人工确认</span>}</li>)}</ol>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                <Button size="sm" disabled={saving} onClick={() => void applySop()}><Check className="size-3.5" />{saving ? '正在保存…' : wb.sopProposal.mode === 'create' ? '确认创建并开始试跑' : '存为新的一版'}</Button>
                {wb.sopProposal.mode === 'create' && <Button size="sm" variant="outline" className="bg-card" disabled={saving} onClick={openInEditor}><PenLine className="size-3.5" />展开细调</Button>}
                <Button size="sm" variant="outline" className="bg-card" disabled={saving} onClick={() => wb.setSopProposal(null)}><X className="size-3.5" />不采用</Button>
              </div>
              <p className="mt-2 text-[11px]">{wb.sopProposal.mode === 'create' ? '创建后为“试跑中”，用真实业务跑顺后再固化。' : '存下后回到“试跑中”，要再跑顺一次才能固化。'}</p>
            </div>
          )}
          {justCreated && !wb.sopProposal && !busy && (
            <div className="rounded-2xl border border-success/40 bg-success-soft p-3 text-xs text-success" data-testid="sop-created-banner">
              <p className="font-medium">「{justCreated}」已保存为试跑版</p>
              <Button size="sm" className="mt-2" onClick={() => { wb.setComposer(`用「${justCreated}」这套 SOP：`); setJustCreated(null); void navigate({ to: '/' }); }}><Play className="size-3.5" />马上去试跑</Button>
            </div>
          )}
          <div ref={end} />
        </div>
      )}

      <div className="mt-3">
        {wb.userId && chips.length > 0 && <div className="mb-2 flex flex-wrap gap-1.5" aria-label="可以这样说">{chips.map((c) => <button key={c} type="button" onClick={() => send(c)} className="rounded-full border border-border bg-background px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:border-primary hover:text-primary">{c}</button>)}</div>}
        <form className="flex items-end gap-2 rounded-2xl border border-input bg-background p-1.5 focus-within:border-primary" onSubmit={(e) => { e.preventDefault(); send(text); }}>
          {wb.playbooks.length > 0 && (
            <select aria-label="要调整哪一套 SOP" value={picked === CREATE_NEW ? CREATE_NEW : (playbookId ?? CREATE_NEW)} onChange={(e) => setPicked(e.target.value)} className="max-w-40 shrink-0 self-center rounded-md border border-input bg-card px-2 py-1 text-xs text-foreground">
              <option value={CREATE_NEW}>＋ 新建一套</option>
              {wb.playbooks.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          )}
          <textarea aria-label="对 AI 说" rows={1} value={text} maxLength={2000} disabled={busy} placeholder={wb.userId ? '说说要新建什么 SOP，或想改哪一步…' : '登录后可用'} onFocus={() => { if (!wb.userId) wb.askLogin('登录后才能和 AI 对话'); }} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }} className="min-h-8 min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-sm outline-hidden placeholder:text-muted-foreground" />
          <Button type="submit" size="icon" aria-label="发送" disabled={busy || !text.trim()} className="size-8 shrink-0 rounded-xl"><ArrowUp className="size-4" /></Button>
        </form>
      </div>
    </section>
  );
}
