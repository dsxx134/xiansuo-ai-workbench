// AI 选做法时的纯规则：以它交出的步骤为准，不以它的说法为准。
// 说“要补一步”却没把这一步写进步骤，算不合格：先让它改一次，仍不一致就不展示这句说法。
import { skillRefKey } from './skills';
import { stepSkillsOf } from './sop-skill';
import { executorKey } from './device-bridge';
import type { WorkflowStep } from './workbench-engine';

export type DraftStep = Omit<WorkflowStep, 'id'>;
export interface SopCandidate { id: string; uuid: string | null; title: string; version: number; steps: WorkflowStep[]; basis: string }
export interface SopPick { playbook: string | null; adapt: boolean; sop_why: string; steps: DraftStep[] }
export interface StepDiff { added: string[]; changed: string[]; removed: string[] }

// 给模型看的步骤说明最多这么长；它原样交回的截断文字要换回完整原文。
export const DETAIL_SHOWN = 400;
const FIELDS = ['detail', 'kind', 'requiresConfirmation', 'pauseOnQuestion', 'output', 'ask', 'outputName', 'outputPath'] as const;
const key = (s: { title: string }) => s.title.trim();
const skillKey = (s: DraftStep) => stepSkillsOf(s).map(skillRefKey).join('|');
const execKey = (s: DraftStep) => executorKey(s.executor);
const fanOutKey = (s: DraftStep) => (s.fanOut?.enabled ? JSON.stringify(s.fanOut) : '');
const same = (a: DraftStep, b: DraftStep) => FIELDS.every((f) => String(a[f]).trim() === String(b[f]).trim()) && [...a.needs].sort().join() === [...b.needs].sort().join() && skillKey(a) === skillKey(b) && execKey(a) === execKey(b) && fanOutKey(a) === fanOutKey(b);

// 没被改动的步骤换回原文（模型只看到了说明的开头）。
export function restoreSteps(before: DraftStep[], after: DraftStep[]): DraftStep[] {
  return after.map((s) => {
    const o = before.find((b) => key(b) === key(s));
    // 模型看不到也不改多 Skill、远程设备执行器、产前外部工具与子任务扇出配置：同名步骤沿用原来的配置。
    if (o) {
      const hasNewSkills = stepSkillsOf(s).length > 0;
      const oldSkills = stepSkillsOf(o);
      if (!hasNewSkills && oldSkills.length) s = { ...s, skill: oldSkills[0] ?? null, skills: oldSkills };
      if (o.executor && s.executor === undefined) s = { ...s, executor: o.executor };
      if (o.tools?.length && !s.tools?.length) s = { ...s, tools: o.tools };
      if (o.fanOut?.enabled && !s.fanOut) s = { ...s, fanOut: o.fanOut };
    }
    return o && o.detail.length > DETAIL_SHOWN && o.detail.slice(0, DETAIL_SHOWN).trim() === s.detail.trim() ? { ...s, detail: o.detail } : s;
  });
}

export function diffSteps(before: DraftStep[], after: DraftStep[]): StepDiff {
  const next = restoreSteps(before, after);
  const order = (list: DraftStep[]) => list.map(key).join('\n');
  const added = next.filter((s) => !before.some((b) => key(b) === key(s))).map(key);
  const removed = before.filter((b) => !next.some((s) => key(b) === key(s))).map(key);
  const changed = next.filter((s) => { const o = before.find((b) => key(b) === key(s)); return !!o && !same(o, s); }).map(key);
  // 只调了先后顺序也算改动。
  if (!added.length && !removed.length && !changed.length && order(before) !== order(next)) changed.push('步骤顺序');
  return { added, changed, removed };
}

export const hasDiff = (d: StepDiff) => d.added.length + d.changed.length + d.removed.length > 0;
export function describeDiff(d: StepDiff): string {
  const part = (label: string, list: string[]) => (list.length ? `${label}${list.slice(0, 6).map((t) => `「${t}」`).join('、')}` : '');
  return [part('新加', d.added), part('改了', d.changed), part('去掉', d.removed)].filter(Boolean).join('；');
}

// 说法里是否声称要增改步骤。
export function claimsChange(why: string): boolean {
  const step = '(?:第?[一二三四五六七八九十两\\d]+步|步骤|环节)';
  return new RegExp(`(补|加|增|添|插入|调整|修改|删|去掉)[^，。；,.;]{0,10}${step}|${step}[^，。；,.;]{0,8}(补上|加上|增加|新增|调整|修改|改成|改为|删掉|去掉)`).test(why);
}

// hard：结构上自相矛盾，必须改；soft：说法和步骤对不上，改一次仍不行就以步骤为准。
// keepOwn：选中的是机主自己的 SOP 时原样用，这一步不改它，所以它的增改说法和步骤都不用核对。
export function checkPick(pick: SopPick, candidates: SopCandidate[], opts: { keepOwn?: boolean } = {}): { hard?: string; soft?: string } {
  if (pick.playbook === null) return pick.steps.length ? {} : { hard: 'playbook 为 null 时必须在 steps 里新拟步骤' };
  const chosen = candidates.find((c) => c.id === pick.playbook);
  if (!chosen) return { hard: 'playbook 必须是“可用做法”里某一套的 id，或者 null' };
  if (opts.keepOwn && chosen.uuid) return {};
  const changed = pick.steps.length > 0 && hasDiff(diffSteps(chosen.steps, pick.steps));
  if (pick.adapt && !pick.steps.length) return { hard: 'adapt 为 true 时 steps 必须是改好之后的完整步骤，不能为空' };
  if (pick.adapt && !changed) return { hard: 'adapt 为 true，但 steps 和这套做法原来的步骤完全一样。把要增改的那一步真的写进 steps；确实不用改就把 adapt 填 false、steps 填空数组，sop_why 里不要提增改' };
  if (!changed && claimsChange(pick.sop_why)) return { soft: 'sop_why 里说要增改步骤，但 steps 里没有体现。要增改就把 adapt 填 true，并在 steps 里写出改好之后的完整步骤；不用增改就在 sop_why 里只写为什么贴合' };
  return {};
}

export interface SettledSop { chosen: SopCandidate | null; adapted: boolean; steps: DraftStep[]; why: string; mismatch: boolean }

// 以步骤为准定下来：步骤有变化才算改动，并把实际改动写明；说法和步骤对不上时不展示这句说法。
// keepOwn：能匹配上机主自己的 SOP 就原样用，不在这一步推荐改出新版；模型交回的增改一律不采用，提增改的说法也不展示。
export function settleSop(pick: SopPick, candidates: SopCandidate[], opts: { keepOwn?: boolean } = {}): SettledSop {
  const chosen = pick.playbook === null ? null : candidates.find((c) => c.id === pick.playbook) ?? null;
  const why = pick.sop_why.trim();
  if (!chosen) return { chosen: null, adapted: false, steps: pick.steps, why, mismatch: false };
  if (opts.keepOwn && chosen.uuid) return { chosen, adapted: false, steps: [], why: claimsChange(why) ? '' : why, mismatch: false };
  const diff = pick.steps.length ? diffSteps(chosen.steps, pick.steps) : { added: [], changed: [], removed: [] };
  if (hasDiff(diff)) return { chosen, adapted: true, steps: restoreSteps(chosen.steps, pick.steps), why: `${why}${why && !/[。！？.!?]$/.test(why) ? '。' : ''}实际改动：${describeDiff(diff)}。`, mismatch: false };
  const mismatch = claimsChange(why);
  return { chosen, adapted: false, steps: [], why: mismatch ? '' : why, mismatch };
}
