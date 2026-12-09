// 仅在 local 本机模式下维护轻量热点快照（~/.config/xiansuo-workbench/agent-snapshot.json），
// 让 Antigravity SessionStart 钩子无需联网等待即可毫秒级注入当前活跃任务、待确认调优与常见目录。
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/integrations/supabase/types';
import { waitingFor } from './agent-errors';
import { serverAuthMode } from './hosting';
import { knownPaths, PRESET_CATEGORIES } from './knowledge';
import { localConfigDir } from './local-model-config.server';
import { kbShape } from './settings-shape';
import { upgradeState } from './workbench-engine';

const SNAPSHOT_FILE = 'agent-snapshot.json';

export function localAgentSnapshotPath(): string {
  return join(localConfigDir(), SNAPSHOT_FILE);
}

export async function refreshLocalAgentSnapshotSafe(db: SupabaseClient<Database>): Promise<void> {
  if (serverAuthMode() !== 'local') return;
  try {
    const [tasksRes, pbsRes, memRes, matsRes, stRes] = await Promise.all([
      db.from('workbench_tasks').select('id,title,state,updated_at').order('updated_at', { ascending: false }).limit(20),
      db.from('workbench_playbooks').select('id,title,status').order('created_at', { ascending: false }).limit(30),
      db.from('workbench_memories').select('id').eq('status', 'pending').limit(200),
      db.from('workbench_materials').select('category').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(400),
      db.from('workbench_settings').select('kb').maybeSingle(),
    ]);
    if (tasksRes.error || pbsRes.error || memRes.error) return;

    const kb = kbShape.parse(stRes.data?.kb ?? {});
    const sysIds = new Set(Object.values(kb.systemDefaultSops ?? {}).filter((x): x is string => !!x));

    const activeTasks = (tasksRes.data ?? [])
      .filter((t) => upgradeState(t.state).status !== 'done')
      .slice(0, 5)
      .map((t) => ({ title: t.title, waitingFor: waitingFor(upgradeState(t.state)) }));

    const sops = (pbsRes.data ?? [])
      .filter((p) => !sysIds.has(p.id))
      .slice(0, 8)
      .map((p) => ({ title: p.title, status: p.status === 'fixed' ? 'fixed' : 'trial' }));

    const cats = (matsRes.data ?? []).map((m) => m.category);
    const folders = knownPaths(cats, kb.folders).filter((f) => f && f !== '未分类').slice(0, 12);
    const snapshot = {
      version: 1,
      updatedAt: new Date().toISOString(),
      activeTasksCount: (tasksRes.data ?? []).filter((t) => upgradeState(t.state).status !== 'done').length,
      activeTasks,
      pendingTuningCount: (memRes.data ?? []).length,
      sops,
      folders: folders.length ? folders : [...PRESET_CATEGORIES],
    };

    const target = localAgentSnapshotPath();
    const dir = dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, target);
  } catch {
    // 快照写入失败不影响主链路
  }
}
