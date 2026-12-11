// 调优与记忆偏好的服务端唯一深模块（TuningStore）：
// 统一收口活跃偏好读取（强过滤 target='preference'）、调优提议落库（含 settleTarget + 四象限护栏纠正）、
// 审定结算（确认 / 忽略 / 写进知识库 / 写进 Skill / 写进 SOP / 转成 Skill）以及 remarks -> 证据聚合。
import { z } from 'zod';
import type { WorkbenchDatabase, WorkbenchDb } from './caller.server';
import type { Json } from '@/integrations/supabase/types';
import { cleanCategory } from './knowledge';
import { log } from './log.server';
import {
  buildPositiveEvidence,
  collectPreferenceEvidence as collectEvidencePure,
  dedupeRuleKey,
  normalizeCategory,
  type CollectedEvidence,
  type MemoryCategory,
  type MemoryEvidenceItem,
} from './memory-preferences';
import { loadActiveRemarks } from './remarks.server';
import { systemDefaultSopIdSet } from './system-default-sops.server';
import { recordServerTrajectoryEvent } from './telemetry.server';
import {
  buildNewSkillContent,
  findSupersededPreferences,
  isNewSkillRef,
  isNewSopRef,
  newSkillNameFromRef,
  recordUse,
  resolveTuningDestination,
  tuneTarget,
  type TuneTarget,
  type UsedIn,
} from './tuning';
import { stepSchema, upgradeState, type WorkflowStep } from './workbench-engine';

type Db = WorkbenchDb;
type MemoryRow = WorkbenchDatabase['public']['Tables']['workbench_memories']['Row'];
type MemoryUpdate = WorkbenchDatabase['public']['Tables']['workbench_memories']['Update'];

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FACTS_TITLE = '业务口径';

export interface ActivePreferenceRow {
  id: string;
  playbook_id: string | null;
  target: string;
  category: string;
  rule: string;
  status: string;
  enabled: boolean;
  used_in: unknown;
  evidence: unknown;
}

// 运行时唯一活跃偏好查询：强制过滤 target='preference'、已确认/已采纳且启用中，防止 SOP/Skill/知识库/待审条抢占配额。
export async function loadActivePreferences(
  db: Db,
  _userId: string,
  limit = 40,
): Promise<ActivePreferenceRow[]> {
  const res = await db
    .from('workbench_memories')
    .select('id,playbook_id,target,category,rule,status,enabled,used_in,evidence')
    .eq('target', 'preference')
    .in('status', ['confirmed', 'adopted'])
    .eq('enabled', true)
    .order('updated_at', { ascending: false })
    .limit(limit);
  if (res.error || !res.data) return [];
  return res.data as ActivePreferenceRow[];
}

export async function recordPreferencesUsed(
  db: Db,
  rows: readonly { id: string; used_in: unknown }[],
  use: UsedIn,
): Promise<void> {
  if (!rows.length) return;
  try {
    const rs = await Promise.all(
      rows.map((m) =>
        db
          .from('workbench_memories')
          .update({ used_in: asJson(recordUse(m.used_in, use)) })
          .eq('id', m.id),
      ),
    );
    log('info', 'memory.used', { count: rows.length, failed: rs.filter((r) => r.error).length });
  } catch {
    log('warn', 'memory.used', { count: rows.length, failed: rows.length });
  }
}

export interface ProposeTuningInput {
  rule: string;
  target: TuneTarget;
  category?: string | undefined;
  rationale?: string | undefined;
  said?: string | undefined;
  taskId?: string | null | undefined;
  playbookId?: string | null | undefined;
  stepTitle?: string | undefined;
  targetRef?: string | undefined;
  signal?: 'positive' | 'negative' | undefined;
  exemplarRef?: string | undefined;
  exemplarSnippet?: string | undefined;
  source?: string | undefined;
  status?: 'pending' | 'confirmed' | undefined;
  evidence?: MemoryEvidenceItem[] | undefined;
  evidenceCount?: number | undefined;
  windowDays?: number | undefined;
  remarkId?: string | null | undefined;
}

export type ProposeTuningResult =
  | {
      duplicate: true;
      existing_id: string;
      rule: string;
      target: TuneTarget;
      settledTarget: TuneTarget;
      note: string;
    }
  | {
      duplicate: false;
      id: string;
      rule: string;
      status: string;
      target: TuneTarget;
      settledTarget: TuneTarget;
      target_ref: string;
      reroutedFrom?: TuneTarget;
      note: string;
      row: MemoryRow;
    };

export async function proposeTuningNote(
  db: Db,
  userId: string,
  input: ProposeTuningInput,
): Promise<ProposeTuningResult> {
  const rule = input.rule.trim().slice(0, 600);
  if (rule.length < 2) throw new Error('调优规则至少需要 2 个字');
  const key = dedupeRuleKey(rule);
  if (!key) throw new Error('调优规则内容不能为空');

  const taskId = input.taskId ? (UUID_RE.test(input.taskId) ? input.taskId : null) : null;
  if (input.taskId && !taskId) throw new Error('任务编号不对');
  const playbookId = input.playbookId ? (UUID_RE.test(input.playbookId) ? input.playbookId : null) : null;
  if (input.playbookId && !playbookId) throw new Error('SOP 编号不对');

  const [memRes, skillRes, allPbsRes, stRes, pbRes, verRes] = await Promise.all([
    db.from('workbench_memories').select('id,rule,target,playbook_id').neq('status', 'dismissed').limit(200),
    db.from('workbench_skills').select('id,name').limit(100),
    db.from('workbench_playbooks').select('id,title').order('created_at', { ascending: false }).limit(50),
    db.from('workbench_settings').select('kb').maybeSingle(),
    playbookId
      ? db.from('workbench_playbooks').select('id,title,current_version').eq('id', playbookId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    playbookId
      ? db.from('workbench_versions').select('playbook_id,version,steps').eq('playbook_id', playbookId).order('version', { ascending: false }).limit(20)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (memRes.error) throw new Error('检查已有调优意见失败');
  if (playbookId && (pbRes.error || !pbRes.data)) throw new Error('没找到对应的 SOP');

  const dup = (memRes.data ?? []).find(
    (m) => (m.playbook_id === null || m.playbook_id === playbookId) && dedupeRuleKey(m.rule) === key,
  );
  if (dup) {
    const settled = tuneTarget(dup.target);
    return {
      duplicate: true,
      existing_id: dup.id,
      rule: dup.rule,
      target: settled,
      settledTarget: settled,
      note: '已存在相同意思的调优意见，未重复写入',
    };
  }

  const sysSopIds = systemDefaultSopIdSet(stRes.error ? {} : stRes.data?.kb);
  const playbook = pbRes.data ?? null;
  const allPlaybooks = (allPbsRes.data ?? [])
    .filter((p) => !sysSopIds.has(p.id))
    .map((p) => ({ id: p.id, title: p.title }));
  const version = playbook ? (verRes.data ?? []).find((v) => v.version === playbook.current_version) : null;
  const steps = version ? z.array(stepSchema).catch([]).parse(version.steps) : [];
  const skills = (skillRes.data ?? []).map((s) => ({ id: s.id, name: s.name }));

  const dest = resolveTuningDestination({
    rule,
    said: input.said,
    target: input.target,
    targetRef: input.targetRef,
    stepTitle: input.stepTitle,
    currentPlaybook: playbook ? { id: playbook.id, title: playbook.title } : null,
    playbooks: allPlaybooks,
    steps,
    skills,
  });

  const now = new Date().toISOString();
  const signal = input.signal === 'positive' ? 'positive' : 'negative';
  const evidence = input.evidence ?? (
    signal === 'positive'
      ? buildPositiveEvidence({
          exemplarRef: input.exemplarRef || (taskId ? `task:${taskId}` : ''),
          exemplarSnippet: input.exemplarSnippet,
          title: (input.stepTitle || dest.playbookTitle || '标杆样张').trim(),
        })
      : []
  );
  const status = input.status === 'confirmed' ? 'confirmed' : 'pending';

  const ins = await db
    .from('workbench_memories')
    .insert({
      owner_id: userId,
      playbook_id: dest.playbookId,
      playbook_title: dest.playbookTitle,
      step_id: dest.stepId,
      step_title: dest.stepTitle,
      category: normalizeCategory(input.category ?? '其他'),
      rule,
      rationale: (input.rationale ?? '').trim().slice(0, 600),
      status,
      enabled: true,
      source: input.source ?? (taskId ? 'task_tune' : 'chat'),
      evidence_count: Math.max(1, input.evidenceCount ?? (evidence.length || 1)),
      evidence: asJson(evidence),
      window_days: input.windowDays ?? 7,
      target: dest.target,
      target_ref: dest.targetRef,
      task_id: taskId,
      ...(input.remarkId ? { remark_id: input.remarkId } : {}),
      said: (input.said ?? '').trim().slice(0, 2000),
      ...(status === 'confirmed' ? { confirmed_at: now } : {}),
      created_at: now,
      updated_at: now,
    })
    .select('*')
    .single();

  if (ins.error || !ins.data) throw new Error('保存调优建议失败');
  const settledTarget = tuneTarget(ins.data.target);
  return {
    duplicate: false,
    id: ins.data.id,
    rule: ins.data.rule,
    status: ins.data.status,
    target: settledTarget,
    settledTarget,
    target_ref: ins.data.target_ref,
    ...(dest.reroutedFrom ? { reroutedFrom: dest.reroutedFrom } : {}),
    note: '已记入待确认调优意见（pending），需机主在工作台点头采纳后才生效',
    row: ins.data,
  };
}

export interface ProposeTuningBatchResult {
  created: MemoryRow[];
  skippedDuplicate: number;
  settledTargets: { id: string; rule: string; target: TuneTarget; settledTarget: TuneTarget }[];
}

export async function proposeTuningBatch(
  db: Db,
  userId: string,
  inputs: readonly ProposeTuningInput[],
  opts?: { playbookId?: string | null | undefined; taskId?: string | null | undefined },
): Promise<ProposeTuningBatchResult> {
  if (!inputs.length) return { created: [], skippedDuplicate: 0, settledTargets: [] };
  const scopePbId = opts?.playbookId ?? inputs.find((i) => i.playbookId)?.playbookId ?? null;
  const [memRes, skillRes, allPbsRes, stRes, pbRes, verRes] = await Promise.all([
    db.from('workbench_memories').select('id,rule,target,playbook_id').neq('status', 'dismissed').limit(200),
    db.from('workbench_skills').select('id,name').limit(100),
    db.from('workbench_playbooks').select('id,title').order('created_at', { ascending: false }).limit(50),
    db.from('workbench_settings').select('kb').maybeSingle(),
    scopePbId
      ? db.from('workbench_playbooks').select('id,title,current_version').eq('id', scopePbId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    scopePbId
      ? db.from('workbench_versions').select('playbook_id,version,steps').eq('playbook_id', scopePbId).order('version', { ascending: false }).limit(20)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (memRes.error) throw new Error('检查已有调优意见失败');

  const sysSopIds = systemDefaultSopIdSet(stRes.error ? {} : stRes.data?.kb);
  const playbook = pbRes.data ?? null;
  const allPlaybooks = (allPbsRes.data ?? [])
    .filter((p) => !sysSopIds.has(p.id))
    .map((p) => ({ id: p.id, title: p.title }));
  const version = playbook ? (verRes.data ?? []).find((v) => v.version === playbook.current_version) : null;
  const steps = version ? z.array(stepSchema).catch([]).parse(version.steps) : [];
  const skills = (skillRes.data ?? []).map((s) => ({ id: s.id, name: s.name }));

  const seen = new Set(
    (memRes.data ?? [])
      .filter((m) => m.playbook_id === null || m.playbook_id === scopePbId)
      .map((m) => dedupeRuleKey(m.rule))
      .filter(Boolean),
  );

  const now = new Date().toISOString();
  const rows: WorkbenchDatabase['public']['Tables']['workbench_memories']['Insert'][] = [];
  let skippedDuplicate = 0;

  for (const input of inputs) {
    const rule = input.rule.trim().slice(0, 600);
    const key = dedupeRuleKey(rule);
    if (rule.length < 2 || !key || seen.has(key)) {
      skippedDuplicate += 1;
      continue;
    }
    seen.add(key);

    const taskId = input.taskId ?? opts?.taskId ?? null;
    const dest = resolveTuningDestination({
      rule,
      said: input.said,
      target: input.target,
      targetRef: input.targetRef,
      stepTitle: input.stepTitle,
      currentPlaybook: playbook ? { id: playbook.id, title: playbook.title } : null,
      playbooks: allPlaybooks,
      steps,
      skills,
    });
    const evidence = input.evidence ?? (
      input.signal === 'positive'
        ? buildPositiveEvidence({
            exemplarRef: input.exemplarRef || (taskId ? `task:${taskId}` : ''),
            exemplarSnippet: input.exemplarSnippet,
            title: (input.stepTitle || dest.playbookTitle || '标杆样张').trim(),
          })
        : []
    );
    const status = input.status === 'confirmed' ? 'confirmed' : 'pending';
    rows.push({
      owner_id: userId,
      playbook_id: dest.playbookId,
      playbook_title: dest.playbookTitle,
      step_id: dest.stepId,
      step_title: dest.stepTitle,
      category: normalizeCategory(input.category ?? '其他'),
      rule,
      rationale: (input.rationale ?? '').trim().slice(0, 600),
      status,
      enabled: true,
      source: input.source ?? (taskId ? 'task_tune' : 'chat'),
      evidence_count: Math.max(1, input.evidenceCount ?? (evidence.length || 1)),
      evidence: asJson(evidence),
      window_days: input.windowDays ?? 7,
      target: dest.target,
      target_ref: dest.targetRef,
      task_id: taskId,
      ...(input.remarkId ? { remark_id: input.remarkId } : {}),
      said: (input.said ?? '').trim().slice(0, 2000),
      ...(status === 'confirmed' ? { confirmed_at: now } : {}),
      created_at: now,
      updated_at: now,
    });
  }

  if (!rows.length) return { created: [], skippedDuplicate, settledTargets: [] };
  const ins = await db.from('workbench_memories').insert(rows).select('*');
  if (ins.error) throw new Error('保存调优建议失败');
  const created = ins.data ?? [];
  return {
    created,
    skippedDuplicate,
    settledTargets: created.map((r) => {
      const t = tuneTarget(r.target);
      return { id: r.id, rule: r.rule, target: t, settledTarget: t };
    }),
  };
}

export type SettleTuningInput =
  | {
      id: string;
      action: 'confirm';
      rule?: string | undefined;
      category?: MemoryCategory | undefined;
    }
  | {
      id: string;
      action: 'dismiss';
    }
  | {
      id: string;
      action: 'restore';
    }
  | {
      id: string;
      action: 'toggle';
      enabled: boolean;
    }
  | {
      id: string;
      action: 'retarget';
      target: TuneTarget;
      targetRef?: string | undefined;
      rule?: string | undefined;
      stepId?: string | undefined;
      stepTitle?: string | undefined;
      playbookId?: string | null | undefined;
      playbookTitle?: string | undefined;
    }
  | {
      id: string;
      action: 'apply';
      rule?: string | undefined;
      newSkillName?: string | undefined;
      knowledgeCategory?: string | undefined;
    }
  | {
      id: string;
      action: 'adopt_to_sop';
      playbookId?: string | undefined;
      newSopTitle?: string | undefined;
      rule?: string | undefined;
      category?: MemoryCategory | undefined;
    }
  | {
      id: string;
      action: 'convert_to_skill';
      skillName?: string | undefined;
      rule?: string | undefined;
      overwrite?: boolean | undefined;
    };

export interface SettleTuningResult {
  memory: MemoryRow;
  where?: string;
  playbookTitle?: string;
  version?: number;
  stepTitle?: string;
  changed?: boolean;
  created?: boolean;
  skillId?: string;
  skillName?: string;
  supersededIds?: string[];
}

function mergeSupersededEvidence(
  prevEvidence: unknown,
  supersededBy: string,
  validUntil: string,
): Record<string, unknown> {
  if (prevEvidence && typeof prevEvidence === 'object' && !Array.isArray(prevEvidence)) {
    return {
      ...(prevEvidence as Record<string, unknown>),
      supersededBy,
      validUntil,
    };
  }
  return {
    items: Array.isArray(prevEvidence) ? prevEvidence : [],
    supersededBy,
    validUntil,
  };
}

// 单一调优结算接缝：统一处理确认/忽略/恢复/启停/改去向/写回知识库/写回 Skill/写回 SOP/转为 Skill。
export async function settleTuningItem(
  db: Db,
  userId: string,
  input: SettleTuningInput,
): Promise<SettleTuningResult> {
  const now = new Date().toISOString();

  if (input.action === 'retarget') {
    const patch: MemoryUpdate = {
      target: input.target,
      target_ref: input.targetRef ?? '',
      updated_at: now,
      ...(input.rule !== undefined ? { rule: input.rule.trim() } : {}),
      ...(input.stepId !== undefined ? { step_id: input.stepId } : {}),
      ...(input.stepTitle !== undefined ? { step_title: input.stepTitle } : {}),
      ...(input.playbookId !== undefined ? { playbook_id: input.playbookId } : {}),
      ...(input.playbookTitle !== undefined ? { playbook_title: input.playbookTitle } : {}),
    };
    const r = await db.from('workbench_memories').update(patch).eq('id', input.id).select('*').single();
    if (r.error || !r.data) throw new Error('没有改成功，请重试');
    return { memory: r.data };
  }

  if (input.action === 'confirm') {
    const patch: MemoryUpdate = {
      status: 'confirmed',
      enabled: true,
      confirmed_at: now,
      updated_at: now,
      ...(input.rule !== undefined ? { rule: input.rule.trim() } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
    };
    const r = await db.from('workbench_memories').update(patch).eq('id', input.id).select('*').single();
    if (r.error || !r.data) throw new Error('没有更新成功，请重试');
    const confirmedRow = r.data;
    const supersededIds: string[] = [];
    if (tuneTarget(confirmedRow.target) === 'preference') {
      try {
        const activePrefs = await loadActivePreferences(db, userId, 100);
        const superseded = findSupersededPreferences(
          { id: confirmedRow.id, rule: confirmedRow.rule, playbook_id: confirmedRow.playbook_id },
          activePrefs,
        );
        for (const old of superseded) {
          const nextEvidence = mergeSupersededEvidence(old.evidence, confirmedRow.id, now);
          const upd = await db
            .from('workbench_memories')
            .update({
              enabled: false,
              evidence: asJson(nextEvidence),
              updated_at: now,
            })
            .eq('id', old.id);
          if (!upd.error) {
            supersededIds.push(old.id);
          }
        }
        if (supersededIds.length > 0) {
          void recordServerTrajectoryEvent({
            event: 'memory.preference_superseded',
            ok: true,
            meta: { count: supersededIds.length, superseded: supersededIds.length },
          });
        }
      } catch {
        // 时序失效为 best-effort，不阻塞主偏好确认
      }
    }
    return { memory: confirmedRow, where: '记忆偏好', supersededIds };
  }

  if (input.action === 'dismiss') {
    const r = await db
      .from('workbench_memories')
      .update({ status: 'dismissed', enabled: false, updated_at: now })
      .eq('id', input.id)
      .select('*')
      .single();
    if (r.error || !r.data) throw new Error('没有更新成功，请重试');
    return { memory: r.data };
  }

  if (input.action === 'restore') {
    const r = await db
      .from('workbench_memories')
      .update({ status: 'pending', enabled: true, updated_at: now })
      .eq('id', input.id)
      .select('*')
      .single();
    if (r.error || !r.data) throw new Error('没有更新成功，请重试');
    return { memory: r.data };
  }

  if (input.action === 'toggle') {
    const r = await db
      .from('workbench_memories')
      .update({ enabled: input.enabled, updated_at: now })
      .eq('id', input.id)
      .select('*')
      .single();
    if (r.error || !r.data) throw new Error('没有更新成功，请重试');
    return { memory: r.data };
  }

  if (input.action === 'adopt_to_sop') {
    const { adoptMemoryToSop } = await import('./methodology-store.server');
    const res = await adoptMemoryToSop(db, userId, {
      id: input.id,
      ...(input.playbookId ? { playbookId: input.playbookId } : {}),
      ...(input.newSopTitle ? { newSopTitle: input.newSopTitle } : {}),
      ...(input.rule ? { rule: input.rule } : {}),
      ...(input.category ? { category: input.category } : {}),
    });
    return {
      memory: res.memory,
      where: `SOP「${res.playbookTitle}」`,
      playbookTitle: res.playbookTitle,
      version: res.version,
      stepTitle: res.stepTitle,
      changed: res.changed,
      created: res.created,
    };
  }

  // 读取目标调优行以完成 apply / convert_to_skill
  const mem = await db.from('workbench_memories').select('*').eq('id', input.id).single();
  if (mem.error || !mem.data) throw new Error('没找到这条意见');
  const m = mem.data;
  const rule = (input.rule ?? m.rule).trim();
  if (rule.length < 2) throw new Error('先把这一条写清楚');

  if (input.action === 'convert_to_skill') {
    const skillName = (input.skillName?.trim() || newSkillNameFromRef(m.target_ref) || rule.replace(/[，。！？：；].*$/, '').slice(0, 32)).slice(0, 60);
    if (!skillName) throw new Error('先填写这个 Skill 的名称');
    const { upsertSkill } = await import('./methodology-store.server');
    const skill = await upsertSkill(db, userId, {
      name: skillName,
      content: buildNewSkillContent({ name: skillName, rule, said: m.said, rationale: m.rationale }),
      matchByName: true,
      overwrite: Boolean(input.overwrite),
    });
    const done = await db
      .from('workbench_memories')
      .update({
        target: 'skill',
        target_ref: skill.id,
        rule,
        status: 'adopted',
        enabled: true,
        confirmed_at: now,
        updated_at: now,
      })
      .eq('id', m.id)
      .select('*')
      .single();
    if (done.error || !done.data) throw new Error('已转为 Skill，但原意见状态更新失败，请刷新');
    log('info', 'tune.converted_to_skill', { skillId: skill.id });
    return {
      memory: done.data,
      where: `Skill「${skill.name}」`,
      skillId: skill.id,
      skillName: skill.name,
      created: skill.created,
      changed: skill.changed,
    };
  }

  // action === 'apply'
  if (m.target === 'preference') {
    return settleTuningItem(db, userId, { id: m.id, action: 'confirm', rule });
  }
  if (m.target === 'sop') {
    return settleTuningItem(db, userId, { id: m.id, action: 'adopt_to_sop', rule });
  }

  let where = '';
  let nextTargetRef: string | undefined;

  if (m.target === 'knowledge') {
    const { writeKnowledgeDoc } = await import('./knowledge-store.server');
    const chosenCat = cleanCategory(input.knowledgeCategory ?? m.target_ref ?? '');
    if (!chosenCat || chosenCat === FACTS_TITLE) {
      const line = `- ${rule}`;
      const cur = await db
        .from('workbench_materials')
        .select('id,content')
        .eq('kind', 'knowledge')
        .eq('title', FACTS_TITLE)
        .is('deleted_at', null)
        .limit(1);
      const file = cur.data?.[0];
      if (file) {
        if (!file.content.includes(line)) {
          await writeKnowledgeDoc(db, userId, {
            id: file.id,
            kind: 'knowledge',
            title: FACTS_TITLE,
            category: FACTS_TITLE,
            content: `${file.content.trimEnd()}\n${line}\n`,
            mode: 'supersede',
          });
        }
      } else {
        await writeKnowledgeDoc(db, userId, {
          kind: 'knowledge',
          title: FACTS_TITLE,
          category: FACTS_TITLE,
          content: `# ${FACTS_TITLE}\n\n你在做事时回答过、并确认要记下来的业务事实和对外口径。AI 提问前会先查这里。\n\n${line}\n`,
          source: '调优沉淀',
          mode: 'supersede',
        });
      }
      where = `知识库《${FACTS_TITLE}》`;
      nextTargetRef = FACTS_TITLE;
    } else {
      const content = [
        rule,
        m.said && m.said !== rule ? `当时的原话：${m.said}` : '',
        m.rationale ? `依据：${m.rationale}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      await writeKnowledgeDoc(db, userId, {
        kind: 'knowledge',
        category: chosenCat,
        title: rule.slice(0, 40),
        content,
        source: '调优沉淀',
        mode: 'supersede',
      });
      where = `知识库「${chosenCat}」`;
      nextTargetRef = chosenCat;
    }
  } else if (m.target === 'skill') {
    const { upsertSkill } = await import('./methodology-store.server');
    const createNew = isNewSkillRef(m.target_ref) || Boolean(input.newSkillName?.trim());
    if (createNew) {
      const skillName = (input.newSkillName?.trim() || newSkillNameFromRef(m.target_ref)).slice(0, 60);
      if (!skillName) throw new Error('先填写这个增量 Skill 的名称');
      const sk = await upsertSkill(db, userId, {
        name: skillName,
        content: buildNewSkillContent({ name: skillName, rule, said: m.said, rationale: m.rationale }),
        matchByName: true,
      });
      nextTargetRef = sk.id;
      where = `新 Skill「${sk.name}」`;
    } else {
      if (!UUID_RE.test(m.target_ref)) throw new Error('还没选要写进哪个 Skill，或切到新建增量 Skill');
      const sk = await upsertSkill(db, userId, {
        id: m.target_ref,
        appendRule: rule,
      });
      where = `Skill「${sk.name}」`;
    }
  } else {
    throw new Error('这条意见的去向不是知识库或 Skill');
  }

  const done = await db
    .from('workbench_memories')
    .update({
      rule,
      status: 'adopted',
      enabled: true,
      confirmed_at: now,
      updated_at: now,
      ...(nextTargetRef ? { target_ref: nextTargetRef } : {}),
    })
    .eq('id', m.id)
    .select('*')
    .single();
  if (done.error || !done.data) throw new Error('已经写进去了，但状态没有更新，请刷新');
  log('info', 'tune.applied', { target: m.target });
  return { memory: done.data, where };
}

export async function deleteTuningItem(db: Db, userId: string, id: string): Promise<{ ok: true }> {
  const r = await db.from('workbench_memories').delete().eq('id', id).select('id,target,rule');
  if (r.error || !r.data?.length) throw new Error('删除失败，请重试');
  const now = new Date().toISOString();
  const { recordSyncTombstones } = await import('./workspace-bundle.server');
  await recordSyncTombstones(
    db,
    userId,
    r.data.map((m) => ({ kind: 'memory', id: m.id, key: `${m.target}::${m.rule}`, deletedAt: now })),
  );
  return { ok: true };
}

export interface SaveManualMemoryInput {
  id?: string | undefined;
  playbookId?: string | null | undefined;
  playbookTitle?: string | undefined;
  stepId?: string | undefined;
  stepTitle?: string | undefined;
  category?: string | undefined;
  rule: string;
  rationale?: string | undefined;
  enabled?: boolean | undefined;
  signal?: 'positive' | 'negative' | undefined;
  exemplarRef?: string | undefined;
  exemplarSnippet?: string | undefined;
  taskId?: string | null | undefined;
  target?: TuneTarget | undefined;
  status?: 'pending' | 'confirmed' | undefined;
  said?: string | undefined;
}

export async function saveManualMemory(db: Db, userId: string, data: SaveManualMemoryInput): Promise<MemoryRow> {
  const category = normalizeCategory(data.category ?? '表达语气');
  const now = new Date().toISOString();
  let playbookTitle = (data.playbookTitle ?? '').trim();
  if (data.playbookId && !playbookTitle) {
    const p = await db.from('workbench_playbooks').select('title').eq('id', data.playbookId).maybeSingle();
    if (p.data?.title) playbookTitle = p.data.title;
  }
  if (data.id) {
    const patch: MemoryUpdate = {
      category,
      rule: data.rule.trim(),
      updated_at: now,
      ...(data.rationale !== undefined ? { rationale: data.rationale.trim() } : {}),
      ...(data.playbookId !== undefined ? { playbook_id: data.playbookId, playbook_title: data.playbookId ? playbookTitle : '' } : {}),
      ...(data.stepId !== undefined ? { step_id: data.stepId } : {}),
      ...(data.stepTitle !== undefined ? { step_title: data.stepTitle.trim() } : {}),
      ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
    };
    const r = await db.from('workbench_memories').update(patch).eq('id', data.id).select('*').single();
    if (r.error || !r.data) throw new Error('这条偏好没有保存成功，请重试');
    return r.data;
  }
  const status = data.status === 'pending' ? 'pending' : 'confirmed';
  const evidencePayload = data.signal === 'positive'
    ? buildPositiveEvidence({
        exemplarRef: data.exemplarRef,
        exemplarSnippet: data.exemplarSnippet,
        title: (data.stepTitle || playbookTitle || '标杆样张').trim(),
      })
    : [];
  const r = await db
    .from('workbench_memories')
    .insert({
      owner_id: userId,
      playbook_id: data.playbookId ?? null,
      playbook_title: data.playbookId ? playbookTitle : '',
      step_id: data.stepId ?? '',
      step_title: (data.stepTitle ?? '').trim(),
      category,
      rule: data.rule.trim(),
      rationale: (data.rationale ?? '').trim(),
      status,
      enabled: data.enabled ?? true,
      source: 'manual',
      evidence_count: 1,
      evidence: asJson(evidencePayload),
      window_days: 7,
      ...(data.target ? { target: data.target } : {}),
      ...(data.taskId !== undefined ? { task_id: data.taskId } : {}),
      ...(data.said !== undefined ? { said: data.said.trim().slice(0, 2000) } : {}),
      ...(status === 'confirmed' ? { confirmed_at: now } : {}),
      updated_at: now,
    })
    .select('*')
    .single();
  if (r.error || !r.data) throw new Error('新增偏好失败，请重试');
  return r.data;
}

export interface ServerPreferenceEvidenceResult {
  collected: CollectedEvidence;
  targetPlaybook: { id: string; title: string; current_version: number } | null;
  targetSteps: WorkflowStep[];
  existingMemories: { id: string; rule: string; status: string; playbook_id: string | null }[];
}

// 统一汇总偏好证据：合并近 N 天任务改稿/补充、知识库台账文件，以及 workbench_remarks 里未消化的机主原话（status='raw'）。
export async function collectPreferenceEvidence(
  db: Db,
  _userId: string,
  opts?: { playbookId?: string | null | undefined; windowDays?: number | undefined; now?: Date | undefined },
): Promise<ServerPreferenceEvidenceResult> {
  const playbookId = opts?.playbookId ?? null;
  const windowDays = opts?.windowDays ?? 7;

  const [tasksRes, pbRes, verRes, matsRes, memRes, rawRemarks] = await Promise.all([
    db.from('workbench_tasks').select('id,title,state,updated_at').order('updated_at', { ascending: false }).limit(120),
    db.from('workbench_playbooks').select('id,title,current_version').limit(100),
    playbookId
      ? db
          .from('workbench_versions')
          .select('playbook_id,version,steps')
          .eq('playbook_id', playbookId)
          .order('version', { ascending: false })
          .limit(300)
      : Promise.resolve({ data: [] as { playbook_id: string; version: number; steps: Json }[], error: null }),
    db
      .from('workbench_materials')
      .select('id,kind,category,title,path,content,updated_at')
      .eq('kind', 'knowledge')
      .is('deleted_at', null)
      .order('updated_at', { ascending: false })
      .limit(200),
    db.from('workbench_memories').select('id,rule,status,playbook_id').neq('status', 'dismissed').limit(200),
    loadActiveRemarks(db, 300),
  ]);

  for (const r of [tasksRes, pbRes, verRes, matsRes, memRes]) {
    if (r.error) throw new Error('读取工作台记录失败，请稍后再试');
  }

  const targetPlaybook = playbookId ? (pbRes.data ?? []).find((p) => p.id === playbookId) ?? null : null;
  if (playbookId && !targetPlaybook) throw new Error('没找到指定的业务 SOP');

  const targetVersion = targetPlaybook
    ? (verRes.data ?? []).find((v) => v.playbook_id === targetPlaybook.id && v.version === targetPlaybook.current_version)
    : null;
  const targetSteps = targetVersion ? z.array(stepSchema).catch([]).parse(targetVersion.steps) : [];
  const sopOutputPaths = targetSteps.map((s) => s.outputPath).filter(Boolean);

  const tasks = (tasksRes.data ?? []).map((t) => ({
    id: t.id,
    title: t.title,
    updated_at: t.updated_at,
    state: upgradeState(t.state),
  }));

  const collected = collectEvidencePure({
    tasks,
    materials: matsRes.data ?? [],
    remarks: rawRemarks,
    playbookId: targetPlaybook?.id ?? null,
    sopOutputPaths,
    windowDays,
    ...(opts?.now ? { now: opts.now } : {}),
  });

  const existingMemories = (memRes.data ?? []).filter(
    (m) => !targetPlaybook || m.playbook_id === null || m.playbook_id === targetPlaybook.id,
  );

  return { collected, targetPlaybook, targetSteps, existingMemories };
}
