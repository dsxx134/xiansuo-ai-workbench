import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Check, Loader2, Sparkles, Wand2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { aiStream } from '@/lib/ai-stream';
import { getSavedSkillsFn } from '@/lib/skills.functions';
import { applyTuning, getRemarkThread, retargetTuning } from '@/lib/tuning.functions';
import { KIND_LABEL } from '@/lib/remark-graph';
import { TARGET_LABEL, TARGET_PAGE, TUNE_TARGETS, isStale, tuneStage, tuneTarget, tuningInbox, tuningOfTask, usesByTask, type TuneTarget } from '@/lib/tuning';
import { adoptMemoryToSop, settleMemory } from '@/lib/workbench.functions';
import { stepSchema } from '@/lib/workbench-engine';
import { useWorkbench, type MemoryItem } from '@/lib/workbench-store';

// 调优：一件事做到能发布之后，把这一轮的微调意见整理成可以沉淀的增量。
// AI 先给可选项 → 你改、补全，可以再让 AI 润色 → 你点了才生效，并写到它该去的地方（写作偏好 / SOP / 知识库 / Skill）。
// 同一张卡用在两处：任务页（这件事的这一轮），和 SOP、知识库、Skill 页（从各件事流转过来、等着处理的）。
const APPLY_LABEL: Record<TuneTarget, string> = { preference: '记为写作偏好', sop: '写进 SOP（存成新试跑版）', knowledge: '存进知识库', skill: '写进 Skill' };

export function TuningCard({ taskId, target, taskLabel, compact = false }: { taskId?: string; target?: TuneTarget; taskLabel?: string; compact?: boolean }) {
  const wb = useWorkbench();
  const [finding, setFinding] = useState('');
  const [note, setNote] = useState('');
  const items = taskId ? tuningOfTask(wb.memories, taskId) : target ? tuningInbox(wb.memories, target) : [];
  const open = items.filter((m) => m.status === 'pending');
  const settled = items.filter((m) => m.status !== 'pending');
  const skillsFn = useServerFn(getSavedSkillsFn);
  const skills = useQuery({ queryKey: ['saved-skills', wb.userId], queryFn: () => skillsFn(), enabled: !!wb.userId && items.length > 0 });

  const find = async () => {
    if (!taskId || finding) return;
    setFinding('正在找…'); setNote('');
    try {
      const r = await aiStream('/api/tune', { mode: 'propose', taskId }, { status: setFinding }) as { reply?: string; created?: unknown[] };
      await wb.refresh();
      setNote(r.reply ?? '');
      if (!r.created?.length && r.reply) toast.message(r.reply);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'AI 这次没有完成'); }
    finally { setFinding(''); }
  };

  if (!taskId && !items.length) return null;
  return (
    <section aria-label="调优" data-testid="tuning-card" className={compact ? 'rounded-xl border border-border/70 bg-card/70 px-3 py-2.5' : 'mt-6 rounded-2xl border border-border/70 bg-card/60 px-4 py-3.5'}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <p className="flex items-center gap-1.5 text-sm font-semibold"><Sparkles className="size-3.5 text-primary" />{taskId ? '这一轮调优' : `从任务里流转过来的调优 · ${TARGET_LABEL[target ?? 'preference']}`}</p>
          {open.length > 0 && <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{open.length} 条待确认</span>}
        </div>
        {taskId && <Button size="sm" variant="ghost" className="shrink-0 text-muted-foreground hover:text-foreground" disabled={!!finding} onClick={() => void find()} data-testid="tuning-find">{finding ? <><Loader2 className="size-3.5 animate-spin" />{finding}</> : <><Sparkles className="size-3.5" />让 AI 找找可以沉淀什么</>}</Button>}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{taskId ? '把这次的修改沉淀成下次能复用的规则，你确认了才生效。' : '确认后写进对应位置，原话和出处都会保留。'}</p>
      {note && <p className="mt-3 border-l-2 border-primary/30 pl-3 text-sm leading-relaxed text-muted-foreground">{wb.mask(note)}</p>}
      {open.length > 0 && <ul className="mt-2 divide-y divide-border/70">{open.map((m) => <TuneRow key={m.id} m={m} skills={skills.data ?? []} showTask={!taskId} compact={compact} {...(taskId ? { fromTask: { id: taskId, label: taskLabel ?? '这件事' } } : {})} />)}</ul>}
      {settled.length > 0 && (
        <ul className="mt-2 space-y-1.5 border-t border-border/70 pt-3 text-xs text-muted-foreground" data-testid="tuning-settled">
          {settled.map((m) => { const t = tuneTarget(m.target); return (
            <li key={m.id} className="flex items-start gap-1.5">
              <Check className="mt-0.5 size-3 shrink-0 text-success" />
              <span className="min-w-0 flex-1 leading-relaxed"><span className="text-foreground/80">{wb.mask(m.rule)}</span> · {TARGET_LABEL[t]} · {tuneStage(m.status)}<UsedIn m={m} /></span>
              {t !== 'preference' && m.status === 'confirmed' && <GoLink target={t} {...(taskId ? { fromTask: { id: taskId, label: taskLabel ?? '这件事' } } : {})} />}
            </li>
          ); })}
        </ul>
      )}
      {taskId && !items.length && !finding && !note && <p className="mt-2 text-xs text-muted-foreground">点右上角让 AI 提炼，或直接在下方聊天框说想法。</p>}
    </section>
  );
}

// 这条已生效的意见之后在哪些事里用上了；生效很久一次没用上的，提示可以清理（删不删你定）。
export function UsedIn({ m }: { m: MemoryItem }) {
  const wb = useWorkbench();
  const uses = usesByTask(m.used_in);
  if (uses.length) return (
    <span className="block" data-testid="tuning-used">之后用在：{uses.slice(0, 3).map((u, i) => (
      <span key={u.taskId}>{i > 0 && '、'}{(() => { const live = wb.tasks.find((t) => t.id === u.taskId); return live ? <Link to="/tasks/$id" params={{ id: u.taskId }} className="text-primary hover:underline">{wb.mask(live.title)}</Link> : <span>{wb.mask(u.taskTitle) || '一件事'}（已删除）</span>; })()}{u.steps.length > 0 && ` · ${u.steps.slice(0, 2).join('、')}`}</span>
    ))}{uses.length > 3 && ` 等 ${uses.length} 件事`}</span>
  );
  // eslint-disable-next-line react-hooks/purity -- 只用来判断是否过期，精确到天即可
  return isStale(m, Date.now()) ? <span className="block text-attention-foreground" data-testid="tuning-stale">生效 30 多天还没用上过，可以考虑清理</span> : null;
}

function GoLink({ target, fromTask }: { target: TuneTarget; fromTask?: { id: string; label: string } }) {
  const wb = useWorkbench();
  return <Link to={TARGET_PAGE[target]} onClick={() => { if (fromTask) wb.setReturnTo({ taskId: fromTask.id, label: fromTask.label, confirm: false }); }} className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-primary" data-testid="tuning-go">去{TARGET_LABEL[target]}页继续调<ArrowRight className="size-3" /></Link>;
}

function TuneRow({ m, skills, showTask, compact, fromTask }: { m: MemoryItem; skills: { id: string; name: string }[]; showTask: boolean; compact?: boolean; fromTask?: { id: string; label: string } }) {
  const wb = useWorkbench();
  const retarget = useServerFn(retargetTuning); const apply = useServerFn(applyTuning);
  const settle = useServerFn(settleMemory); const toSop = useServerFn(adoptMemoryToSop);
  const [rule, setRule] = useState(m.rule);
  const [busy, setBusy] = useState('');
  const target = tuneTarget(m.target);
  const playbook = wb.playbooks.find((p) => p.id === m.playbook_id);
  const steps = (() => { const v = playbook ? wb.versions.find((x) => x.playbook_id === playbook.id && x.version === playbook.current_version) : null; const p = stepSchema.array().safeParse(v?.steps); return p.success ? p.data : []; })();
  const task = showTask && m.task_id ? wb.tasks.find((t) => t.id === m.task_id) : undefined;
  const run = async (label: string, fn: () => Promise<void>) => { setBusy(label); try { await fn(); } catch (e) { toast.error(e instanceof Error ? e.message : '没有成功，请重试'); } finally { setBusy(''); } };
  const move = (next: TuneTarget, ref: string, step?: { id: string; title: string }) => run('正在改…', async () => {
    await retarget({ data: { id: m.id, target: next, targetRef: ref, ...(rule.trim().length >= 2 ? { rule: rule.trim() } : {}), ...(step ? { stepId: step.id, stepTitle: step.title } : {}) } });
    await wb.refresh();
  });
  const polish = () => run('正在润色…', async () => {
    const r = await aiStream('/api/tune', { mode: 'polish', text: rule.trim(), target, said: m.said }) as { text?: string };
    if (r.text) setRule(r.text);
  });
  const adopt = () => run('正在保存…', async () => {
    const text = rule.trim();
    if (text.length < 2) throw new Error('先把这一条写清楚');
    if (target === 'preference') { await settle({ data: { id: m.id, status: 'confirmed', rule: text } }); toast.success('已记为写作偏好，以后写稿会照做'); }
    else if (target === 'sop') {
      if (!m.playbook_id) throw new Error('这件事没有用固定的 SOP，请改成记为写作偏好');
      const r = await toSop({ data: { id: m.id, rule: text } });
      toast.success(r.changed ? `已写进「${r.playbookTitle}」的「${r.stepTitle}」，存成第 ${r.version} 版（试跑中）` : `「${r.playbookTitle}」里已经有这一条了`);
    } else { const r = await apply({ data: { id: m.id, rule: text } }); toast.success(`已写进${r.where}`); }
    await wb.refresh();
  });
  const drop = () => run('正在处理…', async () => { await settle({ data: { id: m.id, status: 'dismissed' } }); await wb.refresh(); });
  const needsPick = target === 'skill' && !skills.some((s) => s.id === m.target_ref);
  const sel = 'h-8 max-w-44 rounded-lg border-transparent bg-muted px-2 py-1 text-xs text-foreground outline-none transition-colors hover:border-input focus:border-input focus:bg-background';

  return (
    <li className="py-4 first:pt-3 last:pb-1" data-testid="tuning-item">
      {m.said && m.said !== m.rule && <p className="mb-1.5 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground"><span className="mr-1.5 text-foreground/60">你的原话</span>{wb.mask(m.said)}</p>}
      {m.remark_id && <RemarkThread remarkId={m.remark_id} />}
      <Textarea aria-label="这一条的内容" rows={2} value={rule} maxLength={600} disabled={!!busy} onChange={(e) => setRule(e.target.value)} className="min-h-14 resize-y rounded-lg border-transparent bg-transparent px-2 py-1.5 text-sm leading-relaxed shadow-none transition-colors hover:bg-muted/50 focus-visible:border-input focus-visible:bg-background focus-visible:ring-1" />
      {m.rationale && <p className="mt-0.5 px-2 text-xs leading-relaxed text-muted-foreground">依据：{wb.mask(m.rationale)}</p>}
      <div className={compact ? 'mt-2 flex flex-col gap-2' : 'mt-2 flex flex-wrap items-center gap-x-3 gap-y-2'}>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className={compact ? 'shrink-0 whitespace-nowrap' : 'ml-2 shrink-0 whitespace-nowrap'}>存到</span>
          <select aria-label="存到哪里" value={target} disabled={!!busy} onChange={(e) => void move(tuneTarget(e.target.value), '')} className={sel}>
            {TUNE_TARGETS.map((t) => <option key={t} value={t} disabled={t === 'sop' && !m.playbook_id}>{TARGET_LABEL[t]}</option>)}
          </select>
          {target === 'sop' && steps.length > 0 && (
            <select aria-label="写进哪一步" value={m.step_id} disabled={!!busy} onChange={(e) => { const st = steps.find((x) => x.id === e.target.value); if (st) void move('sop', '', { id: st.id, title: st.title }); }} className={sel}>
              {!steps.some((x) => x.id === m.step_id) && <option value={m.step_id}>选一步</option>}
              {steps.map((st, i) => <option key={st.id} value={st.id}>{i + 1}. {st.title}</option>)}
            </select>
          )}
          {target === 'skill' && (
            <select aria-label="写进哪个 Skill" value={needsPick ? '' : m.target_ref} disabled={!!busy} onChange={(e) => { if (e.target.value) void move('skill', e.target.value); }} className={sel}>
              {needsPick && <option value="">{skills.length ? '选一个 Skill' : '账号里还没有 Skill'}</option>}
              {skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          {target === 'knowledge' && <span className="rounded-lg bg-muted px-2 py-1.5">{m.target_ref || `调优沉淀/${m.playbook_title || '通用'}`}</span>}
          {target === 'sop' && playbook && <span className="px-1">「{playbook.title}」</span>}
          {task && <Link to="/tasks/$id" params={{ id: task.id }} className="px-1 font-medium text-primary">来自：{wb.mask(task.title)}</Link>}
          {target !== 'preference' && fromTask && <GoLink target={target} fromTask={fromTask} />}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button size="sm" className="h-8 rounded-lg" disabled={!!busy || needsPick} onClick={() => void adopt()} data-testid="tuning-adopt"><Check className="size-3.5" />{busy || APPLY_LABEL[target]}</Button>
          <Button size="sm" variant="ghost" className="h-8 rounded-lg text-muted-foreground" disabled={!!busy || rule.trim().length < 2} onClick={() => void polish()} data-testid="tuning-polish"><Wand2 className="size-3.5" />AI 润色</Button>
          <Button size="sm" variant="ghost" className="h-8 rounded-lg px-2 text-muted-foreground" disabled={!!busy} onClick={() => void drop()}><X className="size-3.5" />不要</Button>
        </div>
      </div>
    </li>
  );
}

// 这条意见的前后经过：它来自哪句话，那句话前后你还说了什么。点开才去读。
function RemarkThread({ remarkId }: { remarkId: string }) {
  const wb = useWorkbench();
  const [open, setOpen] = useState(false);
  const load = useServerFn(getRemarkThread);
  const q = useQuery({ queryKey: ['remark-thread', remarkId], queryFn: () => load({ data: { remarkId } }), enabled: open, staleTime: 60_000 });
  const lines = q.data?.lines ?? [];
  return (
    <div className="mb-1.5 text-xs" data-testid="remark-thread">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">{open ? '收起前后经过' : '看前后经过'}</button>
      {open && (q.isLoading ? <p className="mt-1 flex items-center gap-1.5 text-muted-foreground"><Loader2 className="size-3 animate-spin" />读取中…</p> : lines.length ? (
        <ol className="mt-1.5 space-y-1 border-l-2 border-border pl-3">
          {lines.map((l) => (
            <li key={l.id} className={l.id === remarkId ? 'text-foreground' : 'text-muted-foreground'}>
              <span className="mr-1.5 text-foreground/50">{l.stepTitle || '对齐理解'} · {KIND_LABEL[l.kind as keyof typeof KIND_LABEL] ?? l.kind}</span>
              {l.asked && <span className="block text-muted-foreground">AI 问：{wb.mask(l.asked)}</span>}
              <span className="whitespace-pre-wrap">{wb.mask(l.said)}</span>
            </li>
          ))}
        </ol>
      ) : <p className="mt-1 text-muted-foreground">这句话的前后记录已经不在了。</p>)}
    </div>
  );
}
