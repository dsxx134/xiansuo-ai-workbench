import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/integrations/supabase/types';
import { kbShape, syncedKbSignature } from '@/lib/settings-shape';
import { mutateKb, patchKb } from '@/lib/kb-settings.server';

function makeAsyncSlowDb(initialKb: Record<string, unknown> = {}) {
  let storedKb: Record<string, unknown> = structuredClone(initialKb);
  let writes = 0;

  const db = {
    from(table: string) {
      if (table !== 'workbench_settings') throw new Error(`unexpected table ${table}`);
      return {
        select() {
          return {
            async maybeSingle() {
              await new Promise((r) => setTimeout(r, 15));
              return { data: { kb: structuredClone(storedKb), updated_at: '2026-12-09T00:00:00Z' }, error: null };
            },
          };
        },
        async upsert(row: { kb?: Record<string, unknown> }) {
          await new Promise((r) => setTimeout(r, 15));
          writes += 1;
          if (row.kb) storedKb = structuredClone(row.kb);
          return { data: null, error: null };
        },
      };
    },
  } as unknown as SupabaseClient<Database>;

  return { db, getKb: () => storedKb, getWrites: () => writes };
}

describe('kbShape per-field resilience & watermark isolation', () => {
  it('preserves bridge, taskMeta, conflicts, and tombstones when any legacy field is corrupt', () => {
    const raw = {
      roots: 'not-an-array',
      folders: 12345,
      workspace: { bad: true },
      chat: [{ role: 'unknown', text: 99 }],
      fixedAt: 42,
      skillDirs: 'bad',
      dupOk: { wrong: true },
      taskMeta: {
        '00000000-0000-4000-8000-000000000010': {
          startAt: '2026-12-09',
          dueDate: '2026-12-10',
        },
      },
      syncTombstones: [
        {
          kind: 'task',
          id: '00000000-0000-4000-8000-000000000011',
          deletedAt: '2026-12-09T01:00:00.000Z',
        },
      ],
      bridge: {
        devices: [],
        jobs: [],
        primaryEngine: { mode: 'device', deviceId: 'dev-1', model: 'gemini-4-neon-xhigh' },
      },
    };

    const parsed = kbShape.parse(raw);
    expect(parsed.roots).toEqual([]);
    expect(parsed.folders).toEqual([]);
    expect(parsed.workspace).toBe('');
    expect(parsed.chat).toEqual([]);
    expect(parsed.fixedAt).toBeNull();
    expect(parsed.skillDirs).toEqual([]);
    expect(parsed.dupOk).toEqual([]);
    expect(parsed.taskMeta['00000000-0000-4000-8000-000000000010']?.startAt).toBe('2026-12-09');
    expect(parsed.syncTombstones).toHaveLength(1);
    expect(parsed.bridge.primaryEngine.mode).toBe('device');
    expect(parsed.bridge.primaryEngine.deviceId).toBe('dev-1');
  });

  it('keeps syncedKbSignature stable when ephemeral slices change and changes when synced slices or primaryEngine change', () => {
    const base = kbShape.parse({});
    const sigBase = syncedKbSignature(base);

    const withEphemeral = kbShape.parse({
      ...base,
      mirrorSyncedAt: '2026-12-09T12:00:00.000Z',
      viewPrefs: { tasks: { mode: 'gantt' } },
      bridge: {
        ...base.bridge,
        devices: [
          {
            id: '00000000-0000-4000-8000-000000000077',
            name: 'Mac',
            lastSeenAt: '2026-12-09T12:00:00.000Z',
          },
        ],
      },
    });
    expect(syncedKbSignature(withEphemeral)).toBe(sigBase);

    const withPrimaryEngine = kbShape.parse({
      ...base,
      bridge: {
        ...base.bridge,
        primaryEngine: {
          mode: 'device',
          deviceId: 'dev-9',
          deviceHostname: 'mac-pro.local',
          model: 'gemini-4-neon-xhigh',
          strictNoFallback: true,
          updatedAt: '2026-12-09T12:01:00.000Z',
        },
      },
    });
    expect(syncedKbSignature(withPrimaryEngine)).not.toBe(sigBase);

    const withFolder = kbShape.parse({ ...base, folders: ['课程资料'] });
    expect(syncedKbSignature(withFolder)).not.toBe(sigBase);

    const withMeta = kbShape.parse({
      ...base,
      taskMeta: { '00000000-0000-4000-8000-000000000099': { dueDate: '2026-12-12' } },
    });
    expect(syncedKbSignature(withMeta)).not.toBe(sigBase);
  });
});

describe('kb-settings atomic slice mutations', () => {
  it('serializes concurrent disjoint slice patches without losing updates', async () => {
    const { db, getKb, getWrites } = makeAsyncSlowDb();
    const uid = '00000000-0000-4000-8000-000000000001';

    await Promise.all([
      patchKb(db, uid, { folders: ['我的业务/课程'] }),
      mutateKb(db, uid, (kb) => ({
        patch: {
          taskMeta: {
            ...kb.taskMeta,
            '00000000-0000-4000-8000-000000000020': { dueDate: '2026-12-15' },
          },
        },
        result: true,
      })),
      mutateKb(db, uid, (kb) => ({
        patch: {
          syncTombstones: [
            ...kb.syncTombstones,
            { kind: 'skill', id: '00000000-0000-4000-8000-000000000030', key: 'skill-30', deletedAt: '2026-12-09T02:00:00.000Z' },
          ],
        },
        result: true,
      })),
    ]);

    const finalKb = kbShape.parse(getKb());
    expect(finalKb.folders).toEqual(['我的业务/课程']);
    expect(finalKb.taskMeta['00000000-0000-4000-8000-000000000020']?.dueDate).toBe('2026-12-15');
    expect(finalKb.syncTombstones).toHaveLength(1);
    expect(getWrites()).toBe(3);
  });

  it('skips DB write when mutator returns no patch', async () => {
    const { db, getWrites } = makeAsyncSlowDb({ folders: ['A'] });
    const uid = '00000000-0000-4000-8000-000000000001';

    const out = await mutateKb(db, uid, (kb) => ({ result: kb.folders.length }));
    expect(out).toBe(1);
    expect(getWrites()).toBe(0);
  });
});
