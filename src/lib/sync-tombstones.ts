// 跨端删除墓碑（纯规则）：记录 SOP / Skill / 任务 / 记忆 / 彻底删除资料的跨端删除事实与时间戳，
// 用于在双向状态收敛同步时防止已清理记录从另一端复活；超过 90 天或超出上限自动裁剪。
import { z } from 'zod';

export const SYNC_TOMBSTONE_KINDS = ['playbook', 'skill', 'task', 'memory', 'material'] as const;
export type SyncTombstoneKind = (typeof SYNC_TOMBSTONE_KINDS)[number];
export const SYNC_TOMBSTONE_LIMIT = 500;
export const SYNC_TOMBSTONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export const syncTombstoneSchema = z.object({
  kind: z.enum(SYNC_TOMBSTONE_KINDS),
  id: z.string().max(80).default(''),
  key: z.string().max(300).default(''),
  deletedAt: z.string().max(64),
});

export type SyncTombstone = z.infer<typeof syncTombstoneSchema>;

const normKey = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

function parseMs(iso?: string | null): number {
  if (!iso) return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeTombstoneKey(raw: string): string {
  return normKey(raw).slice(0, 300);
}

export function mergeSyncTombstones(
  existing: readonly SyncTombstone[],
  incoming: readonly SyncTombstone[],
  nowIso = new Date().toISOString(),
): SyncTombstone[] {
  const nowMs = parseMs(nowIso) || Date.now();
  const cutoff = nowMs - SYNC_TOMBSTONE_MAX_AGE_MS;
  const byIdentity = new Map<string, SyncTombstone>();

  const accept = (raw: SyncTombstone) => {
    const id = raw.id.trim();
    const key = normalizeTombstoneKey(raw.key);
    if (!id && !key) return;
    const deletedMs = parseMs(raw.deletedAt);
    if (deletedMs <= 0 || deletedMs < cutoff) return;
    const identity = id ? `${raw.kind}:id:${id}` : `${raw.kind}:k:${key}`;
    const prev = byIdentity.get(identity);
    if (!prev || deletedMs > parseMs(prev.deletedAt)) {
      byIdentity.set(identity, {
        kind: raw.kind,
        id,
        key: key || prev?.key || '',
        deletedAt: raw.deletedAt,
      });
    } else if (key && !prev.key) {
      byIdentity.set(identity, { ...prev, key });
    }
  };

  for (const t of existing) accept(t);
  for (const t of incoming) accept(t);

  return [...byIdentity.values()]
    .sort((a, b) => parseMs(b.deletedAt) - parseMs(a.deletedAt))
    .slice(0, SYNC_TOMBSTONE_LIMIT);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuidStr = (s: string) => UUID_RE.test(s);

export function findMatchingTombstone(
  tombstones: readonly SyncTombstone[],
  kind: SyncTombstoneKind,
  id: string | null | undefined,
  key: string | null | undefined,
): SyncTombstone | null {
  const cleanId = (id ?? '').trim();
  const cleanKey = normalizeTombstoneKey(key ?? '');
  let best: SyncTombstone | null = null;
  let bestMs = 0;
  for (const t of tombstones) {
    if (t.kind !== kind) continue;
    const hitId = Boolean(cleanId && t.id && t.id === cleanId);
    // 任务和资料允许同名不同记录：若双方均有有效 UUID 且不相等，绝不靠标题误杀无关记录。
    const bothDistinctUuids =
      (kind === 'task' || kind === 'material')
      && isUuidStr(cleanId)
      && isUuidStr(t.id)
      && cleanId !== t.id;
    const hitKey = !bothDistinctUuids && Boolean(cleanKey && t.key && normalizeTombstoneKey(t.key) === cleanKey);
    if (!hitId && !hitKey) continue;
    const ms = parseMs(t.deletedAt);
    if (ms > bestMs) {
      best = t;
      bestMs = ms;
    }
  }
  return best;
}
