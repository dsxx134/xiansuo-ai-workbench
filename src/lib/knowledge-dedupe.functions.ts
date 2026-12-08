import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';
import { kbShape } from './settings-shape';
import { findDuplicates, pairKey, type DupDoc } from './knowledge-dedupe';
import type { Json } from '@/integrations/supabase/types';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const SCAN_LIMIT = 1000;
type Row = { id: string; title: string; category: string; path: string; content: string; created_at: string; updated_at: string };
export interface DupFile { id: string; title: string; category: string; path: string; updatedAt: string; chars: number; opening: string }
export interface DupGroupView { kind: 'same' | 'similar'; keepId: string; reason: string; files: DupFile[] }

// 找出知识库里重复的文件。只返回每份的开头，正文留在服务端。给了 ids 就只看和这几份有关的。
export const findKnowledgeDuplicates = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).max(50).optional() }).parse(d ?? {})).handler(async ({ data, context }): Promise<DupGroupView[]> => {
  const db = context.supabase;
  const [ms, st] = await Promise.all([
    db.from('workbench_materials').select('id,title,category,path,content,created_at,updated_at').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(SCAN_LIMIT),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (ms.error) throw new Error('查重没有成功，请重试');
  const rows = ms.data as unknown as Row[];
  const docs: DupDoc[] = rows.map((m) => ({ id: m.id, title: m.title, content: m.content, category: m.category, path: m.path, createdAt: m.created_at, updatedAt: m.updated_at }));
  const byId = new Map(rows.map((m) => [m.id, m]));
  const only = data.ids?.length ? new Set(data.ids) : null;
  return findDuplicates(docs, kbShape.parse(st.data?.kb ?? {}).dupOk)
    .filter((g) => !only || g.ids.some((id) => only.has(id)))
    .slice(0, 50)
    .map((g) => ({
      kind: g.kind, keepId: g.keepId, reason: g.reason,
      files: g.ids.flatMap((id) => { const m = byId.get(id); return m ? [{ id, title: m.title, category: m.category, path: m.path, updatedAt: m.updated_at, chars: m.content.length, opening: m.content.replace(/\s+/g, ' ').slice(0, 140) }] : []; }),
    }));
});

// 机主说“这几份都留着”：记下来，以后不再提这一组。
export const keepKnowledgeDuplicates = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(2).max(20) }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const pairs = data.ids.flatMap((a, i) => data.ids.slice(i + 1).map((b) => pairKey(a, b)));
  const dupOk = [...new Set([...kb.dupOk, ...pairs])].slice(-500);
  const r = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, dupOk }) });
  if (r.error) throw new Error('没有记下来，请重试');
  return { ok: true };
});
