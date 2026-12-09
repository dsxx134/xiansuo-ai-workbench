// 知识库冲突的服务端函数：检查（AI 只指出来）和对齐（只有机主点了才算）。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';
import { kbShape } from './settings-shape';
import { addMutedPair, conflictPairKey, removeMutedPair, settleConflict } from './knowledge-conflict';
import type { Json } from '@/integrations/supabase/types';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export const scanKnowledgeConflicts = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ force: z.boolean().default(false) }).parse(d ?? {})).handler(async ({ data, context }) => {
  const { scanConflicts } = await import('./knowledge-conflict.server');
  try { return await scanConflicts(context.supabase, context.userId, data.force); }
  catch (e) {
    const { log } = await import('./log.server');
    log('warn', 'kb.conflict_scan_failed', { error: e instanceof Error ? e.message.slice(0, 200) : 'unknown' });
    throw new Error('这次没有查成功，稍后可以在知识库里再点一次“查冲突”');
  }
});

// 机主对齐一处冲突：以 a / b 为准，两句都对，忽略，这两份以后不再提醒，或重新打开。
export const settleKnowledgeConflict = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().min(1).max(40), verdict: z.enum(['a', 'b', 'both', 'ignore', 'mute_pair', 'reopen']), note: z.string().max(300).default('') }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  if (st.error) throw new Error('没有保存成功，请重试');
  const kb = kbShape.parse(st.data?.kb ?? {});
  const hit = kb.conflicts.find((c) => c.id === data.id);
  const conflicts = settleConflict(kb.conflicts, data.id, data.verdict, data.note, new Date().toISOString());
  const conflictMutedPairs = data.verdict === 'mute_pair' && hit
    ? addMutedPair(kb.conflictMutedPairs, hit)
    : data.verdict === 'reopen' && hit
      ? removeMutedPair(kb.conflictMutedPairs, conflictPairKey(hit))
      : kb.conflictMutedPairs;
  const r = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, conflicts, conflictMutedPairs }), updated_at: new Date().toISOString() });
  if (r.error) throw new Error('没有保存成功，请重试');
  return { ok: true };
});
