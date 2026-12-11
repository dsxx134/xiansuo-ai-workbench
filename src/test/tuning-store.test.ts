import { describe, expect, it } from 'vitest';
import { agentSyncWorkbenchDelta } from '@/lib/agent-api.server';
import {
  collectPreferenceEvidence,
  loadActivePreferences,
  proposeTuningNote,
} from '@/lib/tuning-store.server';

const USER = '00000000-0000-4000-8000-000000000088';

function createTuningDb(seed: Partial<Record<string, Record<string, unknown>[]>> = {}) {
  const tables: Record<string, Record<string, unknown>[]> = {
    workbench_memories: [],
    workbench_skills: [],
    workbench_playbooks: [],
    workbench_versions: [],
    workbench_tasks: [],
    workbench_materials: [],
    workbench_remarks: [],
    workbench_settings: [{ owner_id: USER, kb: { folders: [] } }],
    ...seed,
  };
  let seq = 1;
  const nextId = () => `20000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

  function query(table: string) {
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: unknown = null;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];
    let lim: number | null = null;

    const run = () => {
      const store = tables[table] ?? [];
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const row = {
            id: nextId(),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            used_in: [],
            evidence: [],
            ...((item as Record<string, unknown>) ?? {}),
          };
          store.push(row);
          return row;
        });
        return inserted;
      }
      if (op === 'update') {
        const patch = payload as Record<string, unknown>;
        const matched = store.filter((r) => filters.every((fn) => fn(r)));
        for (const r of matched) Object.assign(r, patch);
        return matched;
      }
      const filtered = store.filter((r) => filters.every((fn) => fn(r)));
      return lim !== null ? filtered.slice(0, lim) : filtered;
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: unknown) => {
        op = 'insert';
        payload = v;
        return chain;
      },
      update: (v: unknown) => {
        op = 'update';
        payload = v;
        return chain;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return chain;
      },
      neq: (col: string, val: unknown) => {
        filters.push((r) => r[col] !== val);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) === val);
        return chain;
      },
      order: () => chain,
      limit: (n: number) => {
        lim = n;
        return chain;
      },
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) =>
        resolve({ data: run(), error: null }),
    };
    return chain;
  }

  return {
    db: { from: (t: string) => query(t) } as never,
    caller: { db: { from: (t: string) => query(t) } as never, userId: USER },
    tables,
  };
}

describe('TuningStore (proposeTuningNote / loadActivePreferences / collectPreferenceEvidence)', () => {
  it('proposeTuningNote coerces misrouted target and returns settledTarget, reflected in agentSyncWorkbenchDelta', async () => {
    const { db, caller, tables } = createTuningDb({
      workbench_playbooks: [{ id: '30000000-0000-4000-8000-000000000001', title: '闲鱼长尾获客 SOP', current_version: 1 }],
      workbench_versions: [
        {
          playbook_id: '30000000-0000-4000-8000-000000000001',
          version: 1,
          steps: [],
        },
      ],
    });

    const direct = await proposeTuningNote(db, USER, {
      rule: '闲鱼选品必须用 GT 开发机上的闲鱼采集工具直接采集',
      target: 'sop',
      playbookId: '30000000-0000-4000-8000-000000000001',
      said: '下次选品记得直接用开发机采集工具',
    });

    expect(direct.duplicate).toBe(false);
    if (!direct.duplicate) {
      expect(direct.target).toBe('preference');
      expect(direct.settledTarget).toBe('preference');
      expect(direct.reroutedFrom).toBe('sop');
      expect(tables['workbench_memories']![0]!['target']).toBe('preference');
    }

    const synced = await agentSyncWorkbenchDelta(caller, {
      tuning_notes: [
        {
          rule: '每条回复绝对禁止使用感叹号和空洞过渡词',
          target: 'sop',
          said: '写得克制一点，不要用感叹号',
        },
      ],
    });

    expect(synced.ok).toBe(true);
    expect(synced.applied.tuning).toHaveLength(1);
    expect(synced.applied.tuning[0]).toMatchObject({
      target: 'preference',
      settledTarget: 'preference',
      coerced: true,
    });
  });

  it('loadActivePreferences strictly filters target=preference + confirmed/adopted + enabled=true without SOP/Skill starvation', async () => {
    const sopFlood = Array.from({ length: 50 }, (_, i) => ({
      id: `sop-${i}`,
      playbook_id: null,
      target: 'sop',
      category: '流程',
      rule: `SOP 规则 ${i}`,
      status: 'confirmed',
      enabled: true,
      used_in: [],
      evidence: [],
    }));
    const { db } = createTuningDb({
      workbench_memories: [
        ...sopFlood,
        {
          id: 'pref-disabled',
          playbook_id: null,
          target: 'preference',
          category: '表达语气',
          rule: '已停用偏好',
          status: 'confirmed',
          enabled: false,
          used_in: [],
          evidence: [],
        },
        {
          id: 'pref-pending',
          playbook_id: null,
          target: 'preference',
          category: '表达语气',
          rule: '待确认偏好',
          status: 'pending',
          enabled: true,
          used_in: [],
          evidence: [],
        },
        {
          id: 'pref-active',
          playbook_id: null,
          target: 'preference',
          category: '表达语气',
          rule: '首段直接给结论',
          status: 'confirmed',
          enabled: true,
          used_in: [],
          evidence: [],
        },
      ],
    });

    const prefs = await loadActivePreferences(db, USER, 40);
    expect(prefs.map((p) => p.id)).toEqual(['pref-active']);
  });

  it('collectPreferenceEvidence merges raw workbench_remarks into collected evidence & remarkIds', async () => {
    const now = new Date('2026-12-09T12:00:00Z');
    const { db } = createTuningDb({
      workbench_remarks: [
        {
          id: 'rem-raw-1',
          task_id: 'task-1',
          step_id: 's1',
          step_title: '写初稿',
          kind: 'revise',
          said: '不要用专业术语，用大白话跟老板沟通',
          asked: '这版语气可以吗？',
          parent_id: null,
          status: 'raw',
          created_at: '2026-12-09T10:00:00Z',
        },
        {
          id: 'rem-sorted-ignored',
          task_id: 'task-1',
          step_id: 's1',
          step_title: '写初稿',
          kind: 'revise',
          said: '已整理过的原话',
          asked: '',
          parent_id: null,
          status: 'sorted',
          created_at: '2026-12-09T10:05:00Z',
        },
      ],
    });

    const out = await collectPreferenceEvidence(db, USER, { windowDays: 7, now });
    expect(out.collected.remarkIds).toEqual(['rem-raw-1']);
    expect(out.collected.stats.noteCount).toBe(1);
    expect(out.collected.evidence.some((e) => e.remarkId === 'rem-raw-1' && e.snippet.includes('用大白话跟老板沟通'))).toBe(true);
  });
});
