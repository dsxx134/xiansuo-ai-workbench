// 3 套「工作台默认 SOP」的幂等初始化、恢复默认步骤（留存新版本）以及右侧对话栏规则加载。
import type { Json } from '@/integrations/supabase/types';
import type { Db } from './caller.server';
import { kbShape } from './settings-shape';
import {
  SYSTEM_SOP_DEFS,
  freshDefaultSteps,
  systemSopDefByKey,
  systemSopKeyForPlaybook,
  type SystemSopDef,
  type SystemSopKey,
  type SystemSopMap,
} from './system-default-sops';
import { normalizeSteps, stepSchema, type WorkflowStep } from './workbench-engine';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export function systemDefaultSopIdSet(rawKb: unknown): Set<string> {
  const kb = kbShape.parse(rawKb ?? {});
  return new Set(Object.values(kb.systemDefaultSops ?? {}).filter((id): id is string => Boolean(id)));
}

export function isSystemDefaultSopId(playbookId: string, rawKb: unknown): boolean {
  if (!playbookId) return false;
  const kb = kbShape.parse(rawKb ?? {});
  return systemSopKeyForPlaybook(playbookId, kb.systemDefaultSops) !== null;
}

export interface PlaybookLite {
  id: string;
  owner_id: string;
  title: string;
  purpose: string;
  status: string;
  current_version: number;
  revision: number;
  created_at: string;
}

export interface VersionLite {
  id: string;
  owner_id: string;
  playbook_id: string;
  version: number;
  steps: unknown;
  change_note: string;
  created_at: string;
}

export async function ensureSystemDefaultSops(
  db: Db,
  userId: string,
  playbooks: PlaybookLite[],
  rawKb: unknown,
): Promise<{
  map: SystemSopMap;
  createdPlaybooks: PlaybookLite[];
  createdVersions: VersionLite[];
  updatedKb: ReturnType<typeof kbShape.parse>;
}> {
  const kb = kbShape.parse(rawKb ?? {});
  const nextMap: SystemSopMap = { ...kb.systemDefaultSops };
  const byId = new Map(playbooks.map((p) => [p.id, p]));
  const createdPlaybooks: PlaybookLite[] = [];
  const createdVersions: VersionLite[] = [];
  let changed = false;

  for (const def of SYSTEM_SOP_DEFS) {
    const existingId = nextMap[def.key];
    if (existingId && byId.has(existingId)) continue;

    const byTitle = playbooks.find((p) => p.title === def.title);
    if (byTitle) {
      nextMap[def.key] = byTitle.id;
      changed = true;
      continue;
    }

    const steps = normalizeSteps(freshDefaultSteps(def.key));
    const pRes = await db
      .from('workbench_playbooks')
      .insert({ owner_id: userId, title: def.title, purpose: def.purpose })
      .select()
      .single();
    if (pRes.error || !pRes.data) continue;
    const pb = pRes.data as PlaybookLite;

    const vRes = await db
      .from('workbench_versions')
      .insert({
        owner_id: userId,
        playbook_id: pb.id,
        version: 1,
        steps: json(steps),
        change_note: '工作台预装默认流程',
      })
      .select()
      .single();
    if (!vRes.error && vRes.data) {
      createdVersions.push(vRes.data as VersionLite);
    }
    createdPlaybooks.push(pb);
    nextMap[def.key] = pb.id;
    changed = true;
  }

  let updatedKb = kbShape.parse({ ...kb, systemDefaultSops: nextMap });
  if (changed) {
    const { patchKb } = await import('./kb-settings.server');
    updatedKb = await patchKb(db, userId, { systemDefaultSops: nextMap });
  }

  return { map: nextMap, createdPlaybooks, createdVersions, updatedKb };
}

export async function restoreSystemDefaultSop(
  db: Db,
  userId: string,
  key: SystemSopKey,
): Promise<{ id: string; version: number; title: string }> {
  const def = systemSopDefByKey(key);
  const [stRes, pbRes] = await Promise.all([
    db.from('workbench_settings').select('kb').maybeSingle(),
    db.from('workbench_playbooks').select('*').order('created_at', { ascending: false }).limit(80),
  ]);
  if (pbRes.error) throw new Error('读取 SOP 列表失败，请重试');
  const ensured = await ensureSystemDefaultSops(
    db,
    userId,
    (pbRes.data ?? []) as PlaybookLite[],
    stRes.data?.kb,
  );
  const id = ensured.map[key];
  if (!id) throw new Error('没有找到对应的工作台默认 SOP');

  const pbRow = await db.from('workbench_playbooks').select('id,revision,title').eq('id', id).single();
  if (pbRow.error || !pbRow.data) throw new Error('工作台默认 SOP 读取失败');

  const steps = normalizeSteps(freshDefaultSteps(key));
  const pub = await db.rpc('publish_workbench_version', {
    p_id: id,
    p_revision: pbRow.data.revision,
    p_steps: json(steps),
    p_note: '恢复为工作台默认步骤（历史版本已保留）',
  });
  if (pub.error) throw new Error(pub.error.message || '恢复默认步骤失败，请重试');
  return { id, version: Number(pub.data ?? 1), title: pbRow.data.title || def.title };
}

export async function loadActiveSystemSopForSurface(
  db: Db,
  surface: SystemSopKey,
): Promise<{ def: SystemSopDef; id: string; title: string; version: number; steps: WorkflowStep[] }> {
  const def = systemSopDefByKey(surface);
  try {
    const stRes = await db.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(stRes.data?.kb ?? {});
    const targetId = kb.systemDefaultSops[surface];
    if (!targetId) {
      return { def, id: '', title: def.title, version: 1, steps: freshDefaultSteps(surface) };
    }
    const pbRes = await db
      .from('workbench_playbooks')
      .select('id,title,current_version')
      .eq('id', targetId)
      .maybeSingle();
    if (!pbRes.data) {
      return { def, id: '', title: def.title, version: 1, steps: freshDefaultSteps(surface) };
    }
    const verRes = await db
      .from('workbench_versions')
      .select('steps')
      .eq('playbook_id', pbRes.data.id)
      .eq('version', pbRes.data.current_version)
      .maybeSingle();
    const parsed = stepSchema.array().safeParse(verRes.data?.steps);
    return {
      def,
      id: pbRes.data.id,
      title: pbRes.data.title || def.title,
      version: pbRes.data.current_version,
      steps: parsed.success && parsed.data.length ? parsed.data : freshDefaultSteps(surface),
    };
  } catch {
    return { def, id: '', title: def.title, version: 1, steps: freshDefaultSteps(surface) };
  }
}
