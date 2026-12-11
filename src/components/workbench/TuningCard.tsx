import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, ChevronDown, ChevronRight, Loader2, Sparkles, Wand2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { aiStream } from '@/lib/ai-stream';
import { getSavedSkillsFn } from '@/lib/skills.functions';
import { applyTuning, getRemarkThread, retargetTuning } from '@/lib/tuning.functions';
import { memoryExemplar, memorySignal } from '@/lib/memory-preferences';
import { KIND_LABEL } from '@/lib/remark-graph';
import { TARGET_LABEL, TARGET_PAGE, TUNE_TARGETS, isNewSkillRef, isNewSopRef, isStale, makeNewSkillRef, makeNewSopRef, newSkillNameFromRef, newSopNameFromRef, tuneStage, tuneTarget, tuningInbox, tuningOfTask, usesByTask, type TuneTarget } from '@/lib/tuning';
import { adoptMemoryToSop, settleMemory } from '@/lib/workbench.functions';
import { stepSchema } from '@/lib/workbench-engine';
import { useWorkbench, type MemoryItem } from '@/lib/workbench-store';

// 调优：一件事做到能发布之后，把这一轮的微调意见整理成可以沉淀的增量。
// AI 先给可选项 → 你改、补全，可以再让 AI 润色 → 你点了才生效，并写到它该去的地方（写作偏好 / SOP / 知识库 / Skill）。
// 同一张卡用在两处：任务页（这件事的这一轮），和 SOP、知识库、Skill 页（从各件事流转过来、等着处理的）。
const APPLY_LABEL: Record<TuneTarget, string> = { preference: '记为写作偏好', sop: '写进 SOP（存成新试跑版）', knowledge: '存进知识库', skill: '写进 Skill' };
const NEW_SKILL_OPTION = '__new__';
const NEW_SOP_OPTION = '__new_sop__';

export function TuningCard({ taskId, target, taskLabel, compact = false }: { taskId?: string; target?: TuneTarget; taskLabel?: string; compact?: boolean }) {
  const wb = useWorkbench();
  const [finding, setFinding] = useState('');
  const [note, setNote] = useState('');
  const items = taskId ? tuningOfTask(wb.memories, taskId) : target ? tuningInbox(wb.memories, target) : [];
  const open = items.filter((m) => m.status === 'pending' || (!taskId && m.status === 'confirmed' && target !== 'preference'));
  const settled = items.filter((m) => !open.includes(m));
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
          {settled.map((m) => { const t = tuneTarget(m.target); const sig = memorySignal(m.evidence); return (
            <li key={m.id} className="flex items-start gap-1.5">
              <Check className="mt-0.5 size-3 shrink-0 text-success" />
              <span className="min-w-0 flex-1 leading-relaxed">
                {sig === 'positive' && <span className="mr-1.5 inline-block rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success" data-testid="tuning-positive-badge">正向保留</span>}
                <span className="text-foreground/80">{wb.mask(m.rule)}</span> · {TARGET_LABEL[t]} · {tuneStage(m.status)}<UsedIn m={m} />
              </span>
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
  const qc = useQueryClient();
  const retarget = useServerFn(retargetTuning); const apply = useServerFn(applyTuning);
  const settle = useServerFn(settleMemory); const toSop = useServerFn(adoptMemoryToSop);
  const [rule, setRule] = useState(m.rule);
  const [busy, setBusy] = useState('');
  const [showOrigin, setShowOrigin] = useState(false);
  const [creatingSkill, setCreatingSkill] = useState(() => m.target === 'skill' && isNewSkillRef(m.target_ref));
  const [newSkillName, setNewSkillName] = useState(() => (m.target === 'skill' ? newSkillNameFromRef(m.target_ref) : ''));
  const [creatingSop, setCreatingSop] = useState(() => m.target === 'sop' && isNewSopRef(m.target_ref));
  const [newSopTitle, setNewSopTitle] = useState(() => (m.target === 'sop' ? newSopNameFromRef(m.target_ref) : ''));
  const target = tuneTarget(m.target);
  const stepsFor = (playbookId: string | null | undefined) => {
    const pb = playbookId ? wb.playbooks.find((p) => p.id === playbookId) : undefined;
    const v = pb ? wb.versions.find((x) => x.playbook_id === pb.id && x.version === pb.current_version) : null;
    const parsed = stepSchema.array().safeParse(v?.steps);
    return parsed.success ? parsed.data : [];
  };
  const playbook = wb.playbooks.find((p) => p.id === m.playbook_id);
  const steps = stepsFor(playbook?.id);
  const task = showTask && m.task_id ? wb.tasks.find((t) => t.id === m.task_id) : undefined;
  const run = async (label: string, fn: () => Promise<void>) => { setBusy(label); try { await fn(); } catch (e) { toast.error(e instanceof Error ? e.message : '没有成功，请重试'); } finally { setBusy(''); } };
  const move = (next: TuneTarget, ref: string, opts?: { step?: { id: string; title: string }; playbook?: { id: string; title: string } | null }) => run('正在改…', async () => {
    if (next !== 'sop') setCreatingSop(false);
    if (next !== 'skill') setCreatingSkill(false);
    await retarget({
      data: {
        id: m.id, target: next, targetRef: ref,
        ...(rule.trim().length >= 2 ? { rule: rule.trim() } : {}),
        ...(opts?.step ? { stepId: opts.step.id, stepTitle: opts.step.title } : {}),
        ...(opts?.playbook !== undefined
          ? (opts.playbook ? { playbookId: opts.playbook.id, playbookTitle: opts.playbook.title } : { playbookId: null, playbookTitle: '' })
          : {}),
      },
    });
    await wb.refresh();
  });
  const pickPlaybook = (pbId: string) => {
    const p = wb.playbooks.find((x) => x.id === pbId);
    if (!p) return;
    setCreatingSop(false);
    const pbSteps = stepsFor(p.id);
    const first = pbSteps[0];
    void move('sop', '', {
      playbook: { id: p.id, title: p.title },
      step: first ? { id: first.id, title: first.title } : { id: '', title: '' },
    });
  };
  const polish = () => run('正在润色…', async () => {
    const r = await aiStream('/api/tune', { mode: 'polish', text: rule.trim(), target, said: m.said }) as { text?: string };
    if (r.text) setRule(r.text);
  });
  const adopt = () => run('正在保存…', async () => {
    const text = rule.trim();
    if (text.length < 2) throw new Error('先把这一条写清楚');
    if (target === 'preference') { await settle({ data: { id: m.id, status: 'confirmed', rule: text } }); toast.success('已记为写作偏好，以后写稿会照做'); }
    else if (target === 'sop' && creatingSop) {
      const title = newSopTitle.trim().slice(0, 120);
      if (!title) throw new Error('先输入这个增量 SOP 的名称');
      const r = await toSop({ data: { id: m.id, newSopTitle: title, rule: text } });
      toast.success(`已建好增量 SOP「${r.playbookTitle}」（第 ${r.version} 版 · 试跑中）`);
    } else if (target === 'sop') {
      if (!playbook) throw new Error('先选要写进哪套 SOP');
      const r = await toSop({ data: { id: m.id, playbookId: playbook.id, rule: text } });
      toast.success(r.changed ? `已写进「${r.playbookTitle}」的「${r.stepTitle}」，存成第 ${r.version} 版（试跑中）` : `「${r.playbookTitle}」里已经有这一条了`);
    } else if (target === 'skill' && creatingSkill) {
      const name = newSkillName.trim().slice(0, 60);
      if (!name) throw new Error('先输入这个增量 Skill 的名称');
      const r = await apply({ data: { id: m.id, rule: text, newSkillName: name } });
      toast.success(`已建好${r.where}`);
      await qc.invalidateQueries({ queryKey: ['saved-skills'] });
    } else {
      const r = await apply({
        data: {
          id: m.id,
          rule: text,
          ...(target === 'knowledge' && m.target_ref ? { knowledgeCategory: m.target_ref } : {}),
        },
      });
      toast.success(`已写进${r.where}`);
      if (target === 'skill') await qc.invalidateQueries({ queryKey: ['saved-skills'] });
    }
    await wb.refresh();
  });
  const drop = () => run('正在处理…', async () => { await settle({ data: { id: m.id, status: 'dismissed' } }); await wb.refresh(); });
  const existingSkillHit = skills.some((s) => s.id === m.target_ref);
  const needsPick =
    (target === 'skill' && (creatingSkill ? !newSkillName.trim() : !existingSkillHit)) ||
    (target === 'sop' && (creatingSop ? !newSopTitle.trim() : !playbook));
  const isIncrementalNew = (target === 'skill' && creatingSkill) || (target === 'sop' && creatingSop);
  const adoptLabel =
    target === 'skill' && creatingSkill
      ? '新建为增量 Skill'
      : target === 'sop' && creatingSop
        ? '新建为增量 SOP（试跑版）'
        : APPLY_LABEL[target];
  const sel = 'h-8 max-w-full sm:max-w-44 rounded-lg border-transparent bg-muted px-2 py-1 text-xs text-foreground outline-none transition-colors hover:border-input focus:border-input focus:bg-background';

  const sig = memorySignal(m.evidence);
  const exemplar = sig === 'positive' ? memoryExemplar(m.evidence) : null;
  const hasSaid = Boolean(m.said && m.said !== m.rule);
  const hasOrigin = hasSaid || Boolean(m.rationale) || Boolean(m.remark_id);
  const originNoun = hasSaid && m.rationale ? '原话与依据' : hasSaid ? '原话' : m.rationale ? '依据' : '前后经过';

  return (
    <li className="py-4 first:pt-3 last:pb-1" data-testid="tuning-item">
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        {sig === 'positive' && (
          <span className="inline-block rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success" data-testid="tuning-positive-badge">
            正向保留
          </span>
        )}
        {exemplar?.ref && <span className="text-[11px] text-muted-foreground">关联标杆样张</span>}
      </div>
      <Textarea aria-label="这一条的内容" rows={3} value={rule} maxLength={600} disabled={!!busy} onChange={(e) => setRule(e.target.value)} className="min-h-[4.5rem] resize-y rounded-xl border border-border/60 bg-background/80 px-3 py-2 text-sm leading-relaxed shadow-none transition-colors hover:border-input focus-visible:border-input focus-visible:bg-background focus-visible:ring-1" />
      {exemplar?.snippet && (
        <div className="mt-2 rounded-xl border border-success/25 bg-success/5 px-3 py-2 text-xs leading-relaxed text-muted-foreground" data-testid="tuning-exemplar-snippet">
          <span className="mr-1.5 font-medium text-foreground/80">标杆样张片段：</span>
          <span className="whitespace-pre-wrap">{wb.mask(exemplar.snippet)}</span>
        </div>
      )}
      {(hasOrigin || task || (target !== 'preference' && fromTask)) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
          {hasOrigin && (
            <button type="button" aria-expanded={showOrigin} onClick={() => setShowOrigin((v) => !v)} data-testid="tuning-origin-toggle" className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground">
              {showOrigin ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span>{showOrigin ? `收起${originNoun}` : `查看${originNoun}`}</span>
            </button>
          )}
          {task && <Link to="/tasks/$id" params={{ id: task.id }} className="font-medium text-primary hover:underline">来自：{wb.mask(task.title)}</Link>}
          {target !== 'preference' && fromTask && <GoLink target={target} fromTask={fromTask} />}
        </div>
      )}
      {hasOrigin && showOrigin && (
        <div className="mt-2 space-y-2 rounded-xl border border-border/60 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground" data-testid="tuning-origin-panel">
          {hasSaid && <p className="whitespace-pre-wrap"><span className="mr-1.5 font-medium text-foreground/70">你的原话：</span>{wb.mask(m.said)}</p>}
          {m.rationale && <p className="whitespace-pre-wrap"><span className="mr-1.5 font-medium text-foreground/70">依据：</span>{wb.mask(m.rationale)}</p>}
          {m.remark_id && <RemarkThread remarkId={m.remark_id} />}
        </div>
      )}
      <div className={compact ? 'mt-2.5 flex flex-col gap-2' : 'mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2'}>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className={compact ? 'shrink-0 whitespace-nowrap' : 'ml-1 shrink-0 whitespace-nowrap'}>存到</span>
          <select aria-label="存到哪里" data-testid="tuning-target-select" value={target} disabled={!!busy} onChange={(e) => {
            const next = tuneTarget(e.target.value);
            if (next === 'sop' && !playbook && wb.playbooks.length > 0) { pickPlaybook(wb.playbooks[0]!.id); return; }
            if (next === 'sop' && wb.playbooks.length === 0) {
              setCreatingSop(true);
              const suggested = newSopTitle.trim() || rule.trim().replace(/[，。！？：；].*$/, '').slice(0, 24);
              setNewSopTitle(suggested);
              void move('sop', makeNewSopRef(suggested), { playbook: null, step: { id: '', title: '' } });
              return;
            }
            void move(next, '');
          }} className={sel}>
            {TUNE_TARGETS.map((t) => <option key={t} value={t}>{TARGET_LABEL[t]}</option>)}
          </select>
          {target === 'sop' && (
            <>
              <select
                aria-label="存到哪套 SOP"
                value={creatingSop ? NEW_SOP_OPTION : playbook?.id ?? ''}
                disabled={!!busy}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === NEW_SOP_OPTION) {
                    setCreatingSop(true);
                    const suggested = newSopTitle.trim() || rule.trim().replace(/[，。！？：；].*$/, '').slice(0, 24);
                    setNewSopTitle(suggested);
                    void move('sop', makeNewSopRef(suggested), { playbook: null, step: { id: '', title: '' } });
                  } else if (v) {
                    pickPlaybook(v);
                  }
                }}
                className={sel}
              >
                {!creatingSop && !playbook && <option value="">{wb.playbooks.length ? '选存量 SOP 或新建' : '选择新建增量 SOP'}</option>}
                {wb.playbooks.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                <option value={NEW_SOP_OPTION}>+ 新建为增量 SOP…</option>
              </select>
              {creatingSop && (
                <Input
                  aria-label="新 SOP 名称"
                  value={newSopTitle}
                  maxLength={120}
                  disabled={!!busy}
                  onChange={(e) => setNewSopTitle(e.target.value)}
                  onBlur={() => { if (newSopTitle.trim()) void move('sop', makeNewSopRef(newSopTitle), { playbook: null }); }}
                  placeholder="输入新 SOP 名称"
                  className="h-8 w-44 rounded-lg text-xs"
                />
              )}
              {!creatingSop && steps.length > 0 && (
                <select aria-label="写进哪一步" value={m.step_id} disabled={!!busy} onChange={(e) => { const st = steps.find((x) => x.id === e.target.value); if (st) void move('sop', '', { step: { id: st.id, title: st.title } }); }} className={sel}>
                  {!steps.some((x) => x.id === m.step_id) && <option value={m.step_id}>选一步</option>}
                  {steps.map((st, i) => <option key={st.id} value={st.id}>{i + 1}. {st.title}</option>)}
                </select>
              )}
            </>
          )}
          {target === 'skill' && (
            <>
              <select
                aria-label="写进哪个 Skill"
                value={creatingSkill ? NEW_SKILL_OPTION : existingSkillHit ? m.target_ref : ''}
                disabled={!!busy}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === NEW_SKILL_OPTION) {
                    setCreatingSkill(true);
                    const suggested = newSkillName.trim() || rule.trim().replace(/[，。！？：；].*$/, '').slice(0, 24);
                    setNewSkillName(suggested);
                    void move('skill', makeNewSkillRef(suggested));
                  } else if (v) {
                    setCreatingSkill(false);
                    void move('skill', v);
                  }
                }}
                className={sel}
              >
                {!creatingSkill && !existingSkillHit && <option value="">{skills.length ? '选存量 Skill 或新建' : '选择新建增量 Skill'}</option>}
                {skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                <option value={NEW_SKILL_OPTION}>+ 新建为增量 Skill…</option>
              </select>
              {creatingSkill && (
                <Input
                  aria-label="新 Skill 名称"
                  value={newSkillName}
                  maxLength={60}
                  disabled={!!busy}
                  onChange={(e) => setNewSkillName(e.target.value)}
                  onBlur={() => { if (newSkillName.trim()) void move('skill', makeNewSkillRef(newSkillName)); }}
                  placeholder="输入新 Skill 名称"
                  className="h-8 w-44 rounded-lg text-xs"
                />
              )}
            </>
          )}
          {target === 'knowledge' && (() => {
            const defaultFolder = '业务口径';
            const fallbackFolder = `调优沉淀/${m.playbook_title || '通用'}`;
            const curFolder = m.target_ref || defaultFolder;
            const folderChoices = [...new Set([curFolder, defaultFolder, fallbackFolder, ...wb.kbPaths.filter(Boolean)])];
            return (
              <select
                aria-label="存进哪个文件夹"
                data-testid="tuning-kb-folder-select"
                value={curFolder}
                disabled={!!busy}
                onChange={(e) => void move('knowledge', e.target.value)}
                className={sel}
              >
                {folderChoices.map((folder) => <option key={folder} value={folder}>{folder}</option>)}
              </select>
            );
          })()}
          {isIncrementalNew && <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-medium text-primary" data-testid="tuning-incremental-badge">增量新建</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button size="sm" className="h-8 rounded-lg" disabled={!!busy || needsPick} onClick={() => void adopt()} data-testid="tuning-adopt"><Check className="size-3.5" />{busy || adoptLabel}</Button>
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
