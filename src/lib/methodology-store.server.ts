// 方法论仓库（Deep Module）：统一收口 SOP 与 Skill 的读写、版本演化、试跑固化门禁、采纳、查重与云同步通知。
// 关键不变量：
// 1. 3 套工作台默认 SOP（kb.systemDefaultSops）严格从业务 SOP 候选池（understand / similarSops / sopMatch）隔离；
// 2. 按 playbook_id 分片分页拉取 workbench_versions，彻底消除全局 .limit(200) 截断老 SOP 步骤的问题；
// 3. 固化门禁（cleanRuns >= 1）与 sopDirty 清除只在服务端执行；Skill/SOP 写入与删除统一记墓碑并触发本机云同步。
import { z } from 'zod';
import type { Database, Json } from '@/integrations/supabase/types';
import type { Db } from './caller.server';
import { serverCapabilities } from './edition';
import { type MemoryCategory, mergePreferenceIntoSteps } from './memory-preferences';
import {
  SAVED_SKILL_LIMIT,
  SKILL_MAX_CHARS,
  savedSkillFields,
  savedSkillInput,
  type SkillRef,
} from './skills';
import { buildSkillMarkdownFromSop, generalizeSopName, stepSkillsOf } from './sop-skill';
import {
  ensureSystemDefaultSops,
  systemDefaultSopIdSet,
  type PlaybookLite,
} from './system-default-sops.server';
import { appendToSkill, buildNewSopSteps, isNewSopRef, newSopNameFromRef } from './tuning';
import {
  applyAction,
  cleanRuns,
  normalizeSteps,
  similarSops,
  stepSchema,
  upgradeState,
  type WorkflowStep,
} from './workbench-engine';
import { recordSyncTombstones } from './workspace-bundle.server';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export interface PlaybookRow {
  id: string;
  owner_id: string;
  title: string;
  purpose: string;
  status: string;
  current_version: number;
  revision: number;
  created_at: string;
}

export interface PlaybookVersionRow {
  id: string;
  owner_id: string;
  playbook_id: string;
  version: number;
  steps: Json;
  change_note: string;
  created_at: string;
}

export interface CurrentPlaybookSteps {
  version: number;
  steps: WorkflowStep[];
  createdAt: string;
}

export interface LoadedBusinessPlaybooks {
  /** 仅业务 SOP（已剔除 kb.systemDefaultSops 的 3 套工作台默认 SOP） */
  playbooks: PlaybookRow[];
  /** 按 playbookId 映射其当前版本的已解析步骤 */
  versionMap: Map<string, CurrentPlaybookSteps>;
  /** 按 playbookId 映射其全部已加载版本 */
  versionsByPlaybook: Map<string, PlaybookVersionRow[]>;
  /** 被隔离的 3 套工作台默认 SOP 的 ID 集合 */
  systemSopIds: Set<string>;
  /** 全量 SOP（含系统默认 SOP，供工作台看板与编辑页展示） */
  allPlaybooks: PlaybookRow[];
  /** 已加载的版本平铺数组（按版本降序） */
  versions: PlaybookVersionRow[];
}

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  chars: number;
  updatedAt: string;
}

export interface SkillDetail {
  id: string;
  name: string;
  description: string;
  content: string;
  updatedAt: string;
}

export interface UpsertSkillInput {
  id?: string | undefined;
  name?: string | undefined;
  content?: string | undefined;
  appendRule?: string | undefined;
  matchByName?: boolean | undefined;
  overwrite?: boolean | undefined;
}

export interface UpsertSkillResult {
  id: string;
  name: string;
  description: string;
  created: boolean;
  changed: boolean;
}

export interface CreatePlaybookInput {
  title: string;
  purpose?: string | undefined;
  steps: WorkflowStep[];
  note?: string | undefined;
  allowSimilar?: boolean | undefined;
}

export type CreatePlaybookResult =
  | { created: true; playbook: PlaybookRow; version: number }
  | { created: false; similar: { id: string; title: string }[] };

export interface SaveDraftStepsInput {
  playbookId: string;
  revision: number;
  steps: WorkflowStep[];
  note?: string | undefined;
  purpose?: string | undefined;
}

export interface SaveSkillProposalItem {
  proposalId?: string | undefined;
  name: string;
  content: string;
  stepIds: string[];
}

export interface AdoptSopInput {
  taskId: string;
  revision: number;
  mode: 'new' | 'version' | 'original' | 'skill' | 'save_skills';
  title?: string | undefined;
  targetId?: string | undefined;
  force?: boolean | undefined;
  saveSkills?: SaveSkillProposalItem[] | undefined;
}

export interface AdoptSopResult {
  similar: { id: string; title: string }[];
  row: {
    id: string;
    state: Json;
    revision: number;
    [k: string]: unknown;
  } | null;
}

export interface ConvertPlaybookToSkillInput {
  playbookId: string;
  skillName?: string | undefined;
  removeSop?: boolean | undefined;
  overwrite?: boolean | undefined;
}

export interface AdoptMemoryToSopInput {
  id: string;
  playbookId?: string | undefined;
  newSopTitle?: string | undefined;
  rule?: string | undefined;
  category?: MemoryCategory | undefined;
}

export function scheduleLocalCloudSync(db: Db, userId: string): void {
  if (!serverCapabilities().cloudSyncEnabled || process.env['VITEST']) return;
  void import('./local-cloud-sync.server')
    .then(({ runBidirectionalSync }) => runBidirectionalSync({ db, userId }, { respectAutoFlag: true }))
    .catch(() => undefined);
}

async function safeReadRawKb(db: Db): Promise<unknown> {
  try {
    const query = db.from('workbench_settings').select('kb') as unknown as {
      maybeSingle?: () => Promise<{ data?: { kb?: unknown } | null; error?: unknown }>;
    };
    if (typeof query.maybeSingle !== 'function') return {};
    const res = await query.maybeSingle();
    return res?.error ? {} : (res?.data?.kb ?? {});
  } catch {
    return {};
  }
}

// 按 playbook_id 分片分页读取版本记录，彻底解除全局 .limit(200) 截断。
export async function loadPlaybookVersions(
  db: Db,
  playbookIds: readonly string[],
  opts: { pageSize?: number } = {},
): Promise<PlaybookVersionRow[]> {
  const uniqueIds = [...new Set(playbookIds.filter(Boolean))];
  if (!uniqueIds.length) return [];
  const pageSize = Math.min(Math.max(opts.pageSize ?? 500, 50), 1000);
  const out: PlaybookVersionRow[] = [];

  for (let i = 0; i < uniqueIds.length; i += 25) {
    const chunk = uniqueIds.slice(i, i + 25);
    let offset = 0;
    while (true) {
      const base = db.from('workbench_versions').select('*') as unknown as {
        in?: (col: string, vals: string[]) => unknown;
        order: (col: string, opts?: { ascending?: boolean }) => unknown;
        limit: (n: number) => Promise<{ data: unknown[] | null; error: { message: string } | null }>;
        range?: (from: number, to: number) => Promise<{ data: unknown[] | null; error: { message: string } | null }>;
      };
      // 兼容单测最小 mock（可能未实现 .in / .range）：page 0 优先走 .limit，仅在命中页上限且支持 .range 时翻页。
      let cursor: unknown = base;
      if (typeof (cursor as { in?: unknown }).in === 'function') {
        cursor = (cursor as { in: (c: string, v: string[]) => unknown }).in('playbook_id', chunk);
      }
      cursor = (cursor as { order: (c: string, o?: { ascending?: boolean }) => unknown }).order('version', { ascending: false });
      let res: { data: unknown[] | null; error: { message: string } | null };
      if (offset > 0 && typeof (cursor as { range?: unknown }).range === 'function') {
        res = await (cursor as { range: (a: number, b: number) => Promise<{ data: unknown[] | null; error: { message: string } | null }> }).range(
          offset,
          offset + pageSize - 1,
        );
      } else {
        res = await (cursor as { limit: (n: number) => Promise<{ data: unknown[] | null; error: { message: string } | null }> }).limit(pageSize);
      }
      if (res.error) throw new Error(res.error.message || '读取 SOP 版本失败');
      const rows = (res.data ?? []) as PlaybookVersionRow[];
      const chunkSet = new Set(chunk);
      for (const row of rows) {
        if (chunkSet.has(row.playbook_id)) out.push(row);
      }
      if (rows.length < pageSize || typeof (cursor as { range?: unknown }).range !== 'function' || typeof base.in !== 'function') {
        break;
      }
      offset += pageSize;
    }
  }
  return out;
}

// 读取业务 SOP 及当前版本步骤：自动过滤 3 套工作台默认 SOP，并确保每套 SOP 当前版本都不会被全局版本上限截断。
export async function loadBusinessPlaybooksWithSteps(
  db: Db,
  _userId?: string,
  opts: { includeSystemVersions?: boolean; limit?: number } = {},
): Promise<LoadedBusinessPlaybooks> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const [pbRes, rawKb] = await Promise.all([
    db
      .from('workbench_playbooks')
      .select('id,owner_id,title,purpose,status,current_version,revision,created_at')
      .order('created_at', { ascending: false })
      .limit(limit),
    safeReadRawKb(db),
  ]);
  if (pbRes.error) throw new Error(pbRes.error.message || '读取 SOP 列表失败，请重试');

  const systemSopIds = systemDefaultSopIdSet(rawKb);
  const allPlaybooks = (pbRes.data ?? []) as PlaybookRow[];
  const playbooks = allPlaybooks.filter((p) => !systemSopIds.has(p.id));
  const versionTargetPlaybooks = opts.includeSystemVersions ? allPlaybooks : playbooks;

  const versions = await loadPlaybookVersions(
    db,
    versionTargetPlaybooks.map((p) => p.id),
  );

  // 若单个 SOP 历史版本极多导致当页未命中 current_version，按 (playbook_id, version) 定向补齐当前版。
  const versionsByPlaybook = new Map<string, PlaybookVersionRow[]>();
  for (const v of versions) {
    const list = versionsByPlaybook.get(v.playbook_id) ?? [];
    list.push(v);
    versionsByPlaybook.set(v.playbook_id, list);
  }

  for (const pb of versionTargetPlaybooks) {
    const existingList = versionsByPlaybook.get(pb.id) ?? [];
    if (existingList.some((v) => v.version === pb.current_version)) continue;
    try {
      const q = db.from('workbench_versions').select('*') as unknown as {
        eq?: (c: string, v: unknown) => unknown;
        limit: (n: number) => Promise<{ data: unknown[] | null; error: unknown }>;
      };
      if (typeof q.eq !== 'function') continue;
      let cur: unknown = q.eq('playbook_id', pb.id);
      if (typeof (cur as { eq?: unknown }).eq === 'function') {
        cur = (cur as { eq: (c: string, v: unknown) => unknown }).eq('version', pb.current_version);
      }
      const targeted = await (cur as { limit: (n: number) => Promise<{ data: unknown[] | null; error: unknown }> }).limit(1);
      const hit = (targeted.data?.[0] ?? null) as PlaybookVersionRow | null;
      if (hit && hit.playbook_id === pb.id && hit.version === pb.current_version) {
        existingList.push(hit);
        versionsByPlaybook.set(pb.id, existingList);
        versions.push(hit);
      }
    } catch {
      // 忽略单条定向补查失败
    }
  }

  const versionMap = new Map<string, CurrentPlaybookSteps>();
  for (const pb of versionTargetPlaybooks) {
    const pbVersions = versionsByPlaybook.get(pb.id) ?? [];
    const cur = pbVersions.find((v) => v.version === pb.current_version) ?? pbVersions[0];
    if (!cur) continue;
    const parsed = stepSchema.array().safeParse(cur.steps);
    if (parsed.success && parsed.data.length) {
      versionMap.set(pb.id, {
        version: cur.version,
        steps: parsed.data,
        createdAt: cur.created_at ?? pb.created_at,
      });
    }
  }

  return {
    playbooks,
    versionMap,
    versionsByPlaybook,
    systemSopIds,
    allPlaybooks,
    versions,
  };
}

export async function seedSystemDefaults(
  db: Db,
  userId: string,
  playbooks?: PlaybookLite[],
  rawKb?: unknown,
) {
  let pbList = playbooks;
  let kbRaw = rawKb;
  if (!pbList || kbRaw === undefined) {
    const [pbRes, fetchedKb] = await Promise.all([
      pbList
        ? Promise.resolve({ data: pbList, error: null })
        : db.from('workbench_playbooks').select('*').order('created_at', { ascending: false }).limit(80),
      kbRaw !== undefined ? Promise.resolve(kbRaw) : safeReadRawKb(db),
    ]);
    if (pbRes.error) throw new Error('读取 SOP 列表失败，请重试');
    pbList = (pbRes.data ?? []) as PlaybookLite[];
    kbRaw = fetchedKb;
  }
  return ensureSystemDefaultSops(db, userId, pbList, kbRaw);
}

export async function createPlaybook(
  db: Db,
  userId: string,
  input: CreatePlaybookInput,
): Promise<CreatePlaybookResult> {
  const title = input.title.trim().slice(0, 120);
  if (!title) throw new Error('请填写 SOP 名称');
  const steps = normalizeSteps(input.steps);
  const purpose = (input.purpose ?? '').trim().slice(0, 500);
  const note = (input.note ?? '').trim().slice(0, 2000) || '新建，待试跑';

  if (!input.allowSimilar) {
    const existing = await loadBusinessPlaybooksWithSteps(db, userId);
    const candidates = existing.playbooks.map((p) => ({
      id: p.id,
      title: p.title,
      steps: existing.versionMap.get(p.id)?.steps ?? [],
    }));
    const similar = similarSops(title, steps, candidates);
    if (similar.length) {
      return { created: false, similar: similar.map((x) => ({ id: x.id, title: x.title })) };
    }
  }

  const p = await db
    .from('workbench_playbooks')
    .insert({ owner_id: userId, title, purpose, status: 'trial' })
    .select('*')
    .single();
  if (p.error || !p.data) throw new Error(p.error?.message || 'SOP 没有存成功，请重试');

  const v = await db.from('workbench_versions').insert({
    owner_id: userId,
    playbook_id: p.data.id,
    version: 1,
    steps: asJson(steps),
    change_note: note,
  });
  if (v.error) throw new Error(v.error.message || '保存 SOP 步骤失败，请重试');

  scheduleLocalCloudSync(db, userId);
  return { created: true, playbook: p.data as PlaybookRow, version: 1 };
}

export async function saveDraftSteps(
  db: Db,
  userId: string,
  input: SaveDraftStepsInput,
): Promise<{ id: string; title: string; version: number; status: 'trial' }> {
  const steps = normalizeSteps(input.steps);
  const note = (input.note ?? '').trim().slice(0, 2000) || '调整了步骤';
  const pub = await db.rpc('publish_workbench_version', {
    p_id: input.playbookId,
    p_revision: input.revision,
    p_steps: asJson(steps),
    p_note: note,
  });
  if (pub.error) throw new Error(pub.error.message || '发布新版本失败，请刷新后重试');

  if (input.purpose !== undefined) {
    await db
      .from('workbench_playbooks')
      .update({ purpose: input.purpose.trim().slice(0, 500) })
      .eq('id', input.playbookId);
  }
  const pbRes = await db.from('workbench_playbooks').select('title').eq('id', input.playbookId).maybeSingle();
  scheduleLocalCloudSync(db, userId);
  return {
    id: input.playbookId,
    title: pbRes.data?.title ?? '',
    version: Number(pub.data ?? 1),
    status: 'trial',
  };
}

export async function fixPlaybookVersion(
  db: Db,
  userId: string,
  playbookId: string,
  revision: number,
): Promise<PlaybookRow> {
  const p = await db.from('workbench_playbooks').select('id,current_version').eq('id', playbookId).single();
  if (p.error || !p.data) throw new Error('没找到这套 SOP');
  const ts = await db.from('workbench_tasks').select('state').eq('state->>playbookId', playbookId).limit(500);
  if (ts.error) throw new Error(ts.error.message);
  if (!cleanRuns(ts.data.map((t) => upgradeState(t.state)), playbookId, p.data.current_version)) {
    throw new Error('这一版还没有完整跑完过一件事，先试跑一次再固化');
  }
  const r = await db
    .from('workbench_playbooks')
    .update({ status: 'fixed', revision: revision + 1 })
    .eq('id', playbookId)
    .eq('revision', revision)
    .select('*')
    .single();
  if (r.error || !r.data) throw new Error('SOP 已变化，请刷新后重试');
  scheduleLocalCloudSync(db, userId);
  return r.data as PlaybookRow;
}

export async function rollbackPlaybookVersion(
  db: Db,
  userId: string,
  playbookId: string,
  revision: number,
  targetVersion: number,
): Promise<PlaybookRow> {
  const v = await db
    .from('workbench_versions')
    .select('id')
    .eq('playbook_id', playbookId)
    .eq('version', targetVersion)
    .single();
  if (v.error || !v.data) throw new Error('没找到旧版本');
  const r = await db
    .from('workbench_playbooks')
    .update({ current_version: targetVersion, revision: revision + 1, status: 'trial' })
    .eq('id', playbookId)
    .eq('revision', revision)
    .select('*')
    .single();
  if (r.error || !r.data) throw new Error('SOP 已变化，请刷新后重试');
  scheduleLocalCloudSync(db, userId);
  return r.data as PlaybookRow;
}

export async function deletePlaybook(
  db: Db,
  userId: string,
  playbookId: string,
): Promise<{ ok: true; id: string; title: string }> {
  const r = await db.from('workbench_playbooks').delete().eq('id', playbookId).select('id,title');
  if (r.error) throw new Error('没有删除成功，请重试');
  const row = r.data?.[0];
  if (row) {
    await recordSyncTombstones(db, userId, [
      { kind: 'playbook', id: row.id, key: row.title, deletedAt: new Date().toISOString() },
    ]);
    scheduleLocalCloudSync(db, userId);
  }
  return { ok: true, id: row?.id ?? playbookId, title: row?.title ?? '' };
}

export async function listSkills(db: Db): Promise<SkillSummary[]> {
  const r = await db
    .from('workbench_skills')
    .select('id,name,description,content,updated_at')
    .order('created_at', { ascending: false })
    .limit(SAVED_SKILL_LIMIT);
  if (r.error) throw new Error('没有读到 Skill，请刷新重试');
  return (r.data ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    chars: s.content.length,
    updatedAt: s.updated_at,
  }));
}

export async function getSkill(db: Db, id: string): Promise<SkillDetail | null> {
  const r = await db
    .from('workbench_skills')
    .select('id,name,description,content,updated_at')
    .eq('id', id)
    .maybeSingle();
  if (r.error) throw new Error('读取 Skill 失败，请重试');
  if (!r.data) return null;
  return {
    id: r.data.id,
    name: r.data.name,
    description: r.data.description,
    content: r.data.content,
    updatedAt: r.data.updated_at,
  };
}

export async function upsertSkill(
  db: Db,
  userId: string,
  input: UpsertSkillInput,
): Promise<UpsertSkillResult> {
  const now = new Date().toISOString();

  if (input.id) {
    if (input.appendRule !== undefined) {
      const cur = await db
        .from('workbench_skills')
        .select('id,name,description,content')
        .eq('id', input.id)
        .maybeSingle();
      if (cur.error) throw new Error('读取 Skill 失败，请重试');
      if (!cur.data) throw new Error('这个 Skill 已经不在了');
      const next = appendToSkill(cur.data.content, input.appendRule);
      if (next.content.length > SKILL_MAX_CHARS) {
        throw new Error('这个 Skill 的说明太长了，写不进去，请先精简');
      }
      if (!next.changed) {
        return {
          id: cur.data.id,
          name: cur.data.name,
          description: cur.data.description,
          created: false,
          changed: false,
        };
      }
      const upd = await db
        .from('workbench_skills')
        .update({ content: next.content, updated_at: now })
        .eq('id', cur.data.id)
        .select('id,name,description')
        .single();
      if (upd.error || !upd.data) throw new Error('没有写进 Skill，请重试');
      scheduleLocalCloudSync(db, userId);
      return {
        id: upd.data.id,
        name: upd.data.name,
        description: upd.data.description,
        created: false,
        changed: true,
      };
    }

    const parsed = savedSkillInput.parse({
      id: input.id,
      name: input.name ?? '',
      content: input.content ?? '',
    });
    const fields = savedSkillFields(parsed);
    const r = await db
      .from('workbench_skills')
      .update({ ...fields, updated_at: now })
      .eq('id', input.id)
      .select('id,name,description')
      .maybeSingle();
    if (r.error) throw new Error('没有保存成功，请重试');
    if (!r.data) throw new Error('这个 Skill 已经不在了');
    scheduleLocalCloudSync(db, userId);
    return {
      id: r.data.id,
      name: r.data.name,
      description: r.data.description,
      created: false,
      changed: true,
    };
  }

  const parsed = savedSkillInput.parse({
    name: input.name ?? '',
    content: input.content ?? '',
  });
  const fields = savedSkillFields(parsed);
  const existingRes = await db
    .from('workbench_skills')
    .select('id,name,description,content')
    .limit(SAVED_SKILL_LIMIT + 10);
  if (existingRes.error) throw new Error('读取现有 Skill 列表失败，请重试');
  const existing = existingRes.data ?? [];

  if (input.matchByName) {
    const hit = existing.find((s) => s.name.trim().toLowerCase() === fields.name.trim().toLowerCase());
    if (hit) {
      if (input.appendRule !== undefined) {
        return upsertSkill(db, userId, { id: hit.id, appendRule: input.appendRule });
      }
      if (!input.overwrite) {
        throw new Error(`已存在同名 Skill「${hit.name}」，请换个名字，或勾选「覆盖已有同名 Skill」后再保存`);
      }
      const upd = await db
        .from('workbench_skills')
        .update({ description: fields.description, content: fields.content, updated_at: now })
        .eq('id', hit.id)
        .select('id,name,description')
        .single();
      if (upd.error || !upd.data) throw new Error('更新同名 Skill 失败');
      scheduleLocalCloudSync(db, userId);
      return {
        id: upd.data.id,
        name: upd.data.name,
        description: upd.data.description,
        created: false,
        changed: true,
      };
    }
  }

  if (existing.length >= SAVED_SKILL_LIMIT) {
    throw new Error(`最多保存 ${SAVED_SKILL_LIMIT} 个 Skill，请先删掉不用的`);
  }
  const ins = await db
    .from('workbench_skills')
    .insert({ owner_id: userId, ...fields })
    .select('id,name,description')
    .single();
  if (ins.error || !ins.data) throw new Error('没有保存成功，请重试');
  scheduleLocalCloudSync(db, userId);
  return {
    id: ins.data.id,
    name: ins.data.name,
    description: ins.data.description,
    created: true,
    changed: true,
  };
}

export async function deleteSkill(
  db: Db,
  userId: string,
  skillId: string,
): Promise<{ ok: true; id: string; name: string }> {
  const r = await db.from('workbench_skills').delete().eq('id', skillId).select('id,name');
  if (r.error) throw new Error('没有删除成功，请重试');
  const row = r.data?.[0];
  if (row) {
    await recordSyncTombstones(
      db,
      userId,
      r.data!.map((s) => ({ kind: 'skill', id: s.id, key: s.name, deletedAt: new Date().toISOString() })),
    );
    scheduleLocalCloudSync(db, userId);
  }
  return { ok: true, id: row?.id ?? skillId, name: row?.name ?? '' };
}

export async function adoptSop(
  db: Db,
  userId: string,
  input: AdoptSopInput,
): Promise<AdoptSopResult> {
  const r = await db.from('workbench_tasks').select('*').eq('id', input.taskId).single();
  if (r.error || !r.data) throw new Error('没找到这件事');
  if (r.data.revision !== input.revision) throw new Error('这件事已在其他页面变化，请刷新后重试');
  const prev = upgradeState(r.data.state);
  if (prev.sample || prev.status !== 'confirming' || !prev.understanding.ready || !prev.steps.length) {
    throw new Error('现在不能调整执行方式');
  }
  let steps = normalizeSteps(z.array(stepSchema).parse(prev.steps));
  let nextSkillProposals = prev.skillProposals ? [...prev.skillProposals] : undefined;

  let loaded: LoadedBusinessPlaybooks | null = null;
  if (input.mode === 'new' || input.mode === 'version' || input.mode === 'original') {
    loaded = await loadBusinessPlaybooksWithSteps(db, userId, { includeSystemVersions: true });
    if (input.mode === 'new') {
      const title = (input.title ?? '').trim();
      if (!title) throw new Error('给这套 SOP 起个名字');
      if (!input.force) {
        // 查重严格只看业务 SOP，排除 3 套工作台默认 SOP
        const similar = similarSops(
          title,
          steps,
          loaded.playbooks.map((p) => ({
            id: p.id,
            title: p.title,
            steps: loaded!.versionMap.get(p.id)?.steps ?? [],
          })),
        );
        if (similar.length) {
          return { similar: similar.map((x) => ({ id: x.id, title: x.title })), row: null };
        }
      }
    }
  }

  const saveSkills = input.saveSkills ?? [];
  if (saveSkills.length > 0 && input.mode !== 'original') {
    const existingSkillsRes = await db.from('workbench_skills').select('id,name').limit(SAVED_SKILL_LIMIT + 10);
    if (existingSkillsRes.error) throw new Error('读取 Skill 库失败，请重试');
    const existingSkills = [...(existingSkillsRes.data ?? [])];
    const savedByStep = new Map<string, SkillRef[]>();
    const savedProposalIdMap = new Map<string, string>();

    for (const item of saveSkills) {
      const fields = savedSkillFields({
        name: generalizeSopName(item.name).suggested || item.name,
        content: item.content,
      });
      const hit = existingSkills.find((s) => s.name.trim().toLowerCase() === fields.name.trim().toLowerCase());
      let skillRef: SkillRef;
      if (hit) {
        skillRef = { id: hit.id, name: hit.name };
      } else {
        const up = await upsertSkill(db, userId, {
          name: fields.name,
          content: fields.content,
          matchByName: true,
          overwrite: false,
        });
        skillRef = { id: up.id, name: up.name };
        existingSkills.push({ id: up.id, name: up.name });
      }
      if (item.proposalId) savedProposalIdMap.set(item.proposalId, skillRef.id);
      const firstWork = steps.find((st) => st.kind === 'work');
      const targetSteps = item.stepIds.length ? item.stepIds : firstWork ? [firstWork.id] : [];
      for (const sid of targetSteps) {
        const list = savedByStep.get(sid) ?? [];
        list.push(skillRef);
        savedByStep.set(sid, list);
      }
    }

    steps = normalizeSteps(
      steps.map((st) => {
        const extra = savedByStep.get(st.id);
        if (!extra?.length || st.kind !== 'work') return st;
        const merged = stepSkillsOf({ skill: st.skill, skills: [...(st.skills ?? []), ...extra] }).slice(0, 6);
        return { ...st, skill: merged[0] ?? null, skills: merged };
      }),
    );
    if (nextSkillProposals && savedProposalIdMap.size > 0) {
      nextSkillProposals = nextSkillProposals.map((p) => {
        const sid = savedProposalIdMap.get(p.id);
        return sid ? { ...p, savedSkillId: sid } : p;
      });
    }
  }

  if (input.mode === 'save_skills') {
    if (!prev.playbookId) {
      const state = applyAction(prev, {
        type: 'skillRun',
        steps,
        ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}),
      });
      const applied = await db.rpc('apply_workbench_task', {
        p_id: input.taskId,
        p_revision: input.revision,
        p_state: asJson(state),
        p_action: 'skillRun',
        p_results: [],
      });
      if (applied.error) throw new Error(applied.error.message);
      scheduleLocalCloudSync(db, userId);
      return { similar: [], row: { ...r.data, state: asJson(state), revision: Number(applied.data) } };
    }
    const state = applyAction(prev, {
      type: 'sop',
      playbookId: prev.playbookId,
      version: prev.playbookVersion,
      title: prev.playbookTitle || '我的 SOP',
      steps,
      ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}),
    });
    const applied = await db.rpc('apply_workbench_task', {
      p_id: input.taskId,
      p_revision: input.revision,
      p_state: asJson(state),
      p_action: 'sop',
      p_results: [],
    });
    if (applied.error) throw new Error(applied.error.message);
    scheduleLocalCloudSync(db, userId);
    return { similar: [], row: { ...r.data, state: asJson(state), revision: Number(applied.data) } };
  }

  if (input.mode === 'skill') {
    const state = applyAction(prev, {
      type: 'skillRun',
      steps,
      ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}),
    });
    const applied = await db.rpc('apply_workbench_task', {
      p_id: input.taskId,
      p_revision: input.revision,
      p_state: asJson(state),
      p_action: 'skillRun',
      p_results: [],
    });
    if (applied.error) throw new Error(applied.error.message);
    scheduleLocalCloudSync(db, userId);
    return { similar: [], row: { ...r.data, state: asJson(state), revision: Number(applied.data) } };
  }

  let sop: { playbookId: string; version: number; title: string; steps?: WorkflowStep[] };
  if (input.mode === 'new') {
    const title = (input.title ?? '').trim();
    const created = await createPlaybook(db, userId, {
      title,
      purpose: prev.understanding.goal.slice(0, 500),
      steps,
      note: `从任务「${r.data.title}」新建`,
      allowSimilar: true,
    });
    if (!created.created) throw new Error('SOP 没有存成功，请重试');
    sop = { playbookId: created.playbook.id, version: created.version, title, steps };
  } else {
    const id = input.targetId ?? prev.playbookId;
    const p = loaded!.allPlaybooks.find((x) => x.id === id);
    if (!p) throw new Error('没找到这套 SOP');
    if (input.mode === 'original') {
      const pbVersions = loaded!.versionsByPlaybook.get(p.id) ?? [];
      const curVer = pbVersions.find((v) => v.version === p.current_version);
      const parsed = stepSchema.array().safeParse(curVer?.steps);
      const original = parsed.success ? parsed.data : [];
      if (!original.length) throw new Error('这套 SOP 现在的步骤读不出来');
      sop = { playbookId: p.id, version: p.current_version, title: p.title, steps: original };
    } else {
      const saved = await saveDraftSteps(db, userId, {
        playbookId: p.id,
        revision: p.revision,
        steps,
        note: `在任务「${r.data.title}」里调整`,
      });
      sop = { playbookId: p.id, version: saved.version, title: p.title, steps };
    }
  }

  const state = applyAction(prev, {
    type: 'sop',
    ...sop,
    ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}),
  });
  const applied = await db.rpc('apply_workbench_task', {
    p_id: input.taskId,
    p_revision: input.revision,
    p_state: asJson(state),
    p_action: 'sop',
    p_results: [],
  });
  if (applied.error) throw new Error(applied.error.message);
  scheduleLocalCloudSync(db, userId);
  return { similar: [], row: { ...r.data, state: asJson(state), revision: Number(applied.data) } };
}

export async function convertPlaybookToSkill(
  db: Db,
  userId: string,
  input: ConvertPlaybookToSkillInput,
): Promise<{ skillId: string; skillName: string; removedSop: boolean }> {
  const pb = await db
    .from('workbench_playbooks')
    .select('id,title,purpose,current_version')
    .eq('id', input.playbookId)
    .single();
  if (pb.error || !pb.data) throw new Error('没找到这套 SOP');

  const ver = await db
    .from('workbench_versions')
    .select('steps')
    .eq('playbook_id', pb.data.id)
    .eq('version', pb.data.current_version)
    .single();
  if (ver.error || !ver.data) throw new Error('读取 SOP 步骤失败');

  const steps = z.array(stepSchema).parse(ver.data.steps);
  const built = buildSkillMarkdownFromSop({
    title: input.skillName?.trim() || pb.data.title,
    purpose: pb.data.purpose,
    steps,
  });

  const saved = await upsertSkill(db, userId, {
    name: built.name,
    content: built.content,
    matchByName: true,
    overwrite: !!input.overwrite,
  });

  if (input.removeSop) {
    try {
      await deletePlaybook(db, userId, pb.data.id);
    } catch {
      throw new Error('Skill 已保存，但移除原 SOP 失败，请手动删除');
    }
  }

  scheduleLocalCloudSync(db, userId);
  return { skillId: saved.id, skillName: saved.name, removedSop: !!input.removeSop };
}

export async function adoptMemoryToSop(
  db: Db,
  userId: string,
  input: AdoptMemoryToSopInput,
): Promise<{
  memory: Database['public']['Tables']['workbench_memories']['Row'];
  playbookTitle: string;
  version: number;
  stepTitle: string;
  changed: boolean;
  created: boolean;
}> {
  const memRes = await db.from('workbench_memories').select('*').eq('id', input.id).single();
  if (memRes.error || !memRes.data) throw new Error('没找到这条偏好记忆');
  const mem = memRes.data;
  const finalRule = (input.rule ?? mem.rule).trim();
  const now = new Date().toISOString();

  const createNew = isNewSopRef(mem.target_ref) || Boolean(input.newSopTitle?.trim());
  if (createNew && !input.playbookId) {
    const title = (input.newSopTitle?.trim() || newSopNameFromRef(mem.target_ref)).slice(0, 120);
    if (!title) throw new Error('请先填写新 SOP 的名称');
    const steps = normalizeSteps(buildNewSopSteps({ name: title, rule: finalRule, said: mem.said, rationale: mem.rationale }));
    const purpose = (mem.rationale || finalRule).slice(0, 500);
    const created = await createPlaybook(db, userId, {
      title,
      purpose,
      steps,
      note: '从调优意见新建增量 SOP',
      allowSimilar: true,
    });
    if (!created.created) throw new Error('没有新建增量 SOP 成功，请重试');
    const updated = await db
      .from('workbench_memories')
      .update({
        target: 'sop',
        playbook_id: created.playbook.id,
        playbook_title: created.playbook.title,
        step_id: steps[0]!.id,
        step_title: steps[0]!.title,
        target_ref: created.playbook.id,
        rule: finalRule,
        ...(input.category ? { category: input.category } : {}),
        status: 'adopted',
        enabled: true,
        confirmed_at: now,
        updated_at: now,
      })
      .eq('id', mem.id)
      .select('*')
      .single();
    if (updated.error || !updated.data) {
      throw new Error('增量 SOP 已建好，但偏好状态记录失败，请刷新查看');
    }
    return {
      memory: updated.data,
      playbookTitle: created.playbook.title,
      version: 1,
      stepTitle: steps[0]!.title,
      changed: true,
      created: true,
    };
  }

  const targetPlaybookId = input.playbookId ?? mem.playbook_id;
  if (!targetPlaybookId) throw new Error('请先为这条偏好选定要写入哪套业务 SOP，或切到新建增量 SOP');
  const pb = await db.from('workbench_playbooks').select('*').eq('id', targetPlaybookId).single();
  if (pb.error || !pb.data) throw new Error('没找到对应的业务 SOP');
  const ver = await db
    .from('workbench_versions')
    .select('steps')
    .eq('playbook_id', pb.data.id)
    .eq('version', pb.data.current_version)
    .single();
  if (ver.error || !ver.data) throw new Error('读取 SOP 当前版本失败');

  const currentSteps = z.array(stepSchema).parse(ver.data.steps);
  const merged = mergePreferenceIntoSteps(currentSteps, mem.step_id, mem.step_title, finalRule);
  let nextVersion = pb.data.current_version;
  if (merged.changed) {
    const saved = await saveDraftSteps(db, userId, {
      playbookId: pb.data.id,
      revision: pb.data.revision,
      steps: merged.steps,
      note: `从记忆偏好库采纳：${finalRule.slice(0, 60)}`,
    });
    nextVersion = saved.version;
  }

  const updated = await db
    .from('workbench_memories')
    .update({
      target: 'sop',
      playbook_id: pb.data.id,
      playbook_title: pb.data.title,
      step_title: merged.stepTitle || mem.step_title,
      target_ref: '',
      rule: finalRule,
      ...(input.category ? { category: input.category } : {}),
      status: 'adopted',
      enabled: true,
      confirmed_at: now,
      updated_at: now,
    })
    .eq('id', mem.id)
    .select('*')
    .single();
  if (updated.error || !updated.data) {
    throw new Error('SOP 已更新，但偏好状态记录失败，请刷新查看');
  }
  return {
    memory: updated.data,
    playbookTitle: pb.data.title,
    version: nextVersion,
    stepTitle: merged.stepTitle,
    changed: merged.changed,
    created: false,
  };
}
