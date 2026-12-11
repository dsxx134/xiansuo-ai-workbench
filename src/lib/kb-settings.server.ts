// 原子读写 workbench_settings.kb 的唯一服务端入口：
// - 自托管 PostgreSQL / 本机 PGlite：通过 selfhost-db.server.ts 的 SELECT ... FOR UPDATE 事务原地合并目标切片；
// - 云端 Supabase 或单元测试假库：通过每用户串行锁 + 最新读取合并目标切片；
// 任何调用方只声明要改的切片（Partial<KbSettings>），绝不拿着几秒前的旧整行去覆盖兄弟板块状态。
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/integrations/supabase/types';
import { kbShape, type KbSettings } from './settings-shape';
import { mutateSelfDbSettingsKb, selfDbUserId } from './selfhost-db.server';

type Db = SupabaseClient<Database>;
const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

const kbUserLocks = new Map<string, Promise<unknown>>();

async function withKbUserLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const prev = kbUserLocks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => undefined).then(() => gate);
  kbUserLocks.set(userId, tail);
  await prev.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (kbUserLocks.get(userId) === tail) kbUserLocks.delete(userId);
  }
}

export async function readKb(db: Db): Promise<KbSettings> {
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  if (st.error) throw new Error(st.error.message);
  return kbShape.parse(st.data?.kb ?? {});
}

export type KbMutateOutcome<T> = {
  patch?: Partial<KbSettings>;
  result: T;
  touchUpdatedAt?: boolean;
};

export async function mutateKb<T>(
  db: Db,
  userId: string,
  mutator: (kb: KbSettings) => Promise<KbMutateOutcome<T>> | KbMutateOutcome<T>,
  opts?: { errorMessage?: string },
): Promise<T> {
  const selfUid = selfDbUserId(db);
  if (selfUid) {
    return withKbUserLock(selfUid, () =>
      mutateSelfDbSettingsKb(selfUid, async (rawKb) => {
        const current = kbShape.parse(rawKb ?? {});
        const out = await mutator(current);
        if (!out.patch || Object.keys(out.patch).length === 0) {
          return { result: out.result };
        }
        return {
          nextKb: asJson({ ...current, ...out.patch }) as Record<string, unknown>,
          result: out.result,
          ...(out.touchUpdatedAt ? { touchUpdatedAt: true } : {}),
        };
      }),
    );
  }

  return withKbUserLock(userId, async () => {
    const st = await db.from('workbench_settings').select('kb').maybeSingle();
    if (st.error) throw new Error(opts?.errorMessage || st.error.message);
    const current = kbShape.parse(st.data?.kb ?? {});
    const out = await mutator(current);
    if (!out.patch || Object.keys(out.patch).length === 0) {
      return out.result;
    }
    const row: { owner_id: string; kb: NonNullable<Json>; updated_at?: string } = {
      owner_id: userId,
      kb: asJson({ ...current, ...out.patch }),
      ...(out.touchUpdatedAt ? { updated_at: new Date().toISOString() } : {}),
    };
    const up = await db.from('workbench_settings').upsert(row, { onConflict: 'owner_id' });
    if (up.error) throw new Error(opts?.errorMessage || up.error.message);
    return out.result;
  });
}

export async function patchKb(
  db: Db,
  userId: string,
  patch: Partial<KbSettings>,
  opts?: { touchUpdatedAt?: boolean; errorMessage?: string },
): Promise<KbSettings> {
  return mutateKb(
    db,
    userId,
    (kb) => ({
      patch,
      result: { ...kb, ...patch },
      ...(opts?.touchUpdatedAt ? { touchUpdatedAt: true } : {}),
    }),
    opts,
  );
}
