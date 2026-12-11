import { afterEach, describe, expect, it } from 'vitest';
import {
  extractOAuthTokensFromUrl,
  isSyncRedirectUri,
  parseManualCloudSyncCallback,
  verifyOAuthCallbackState,
} from '@/lib/oauth-callback';
import { SYNC_ENTITY_ADAPTERS, applyAllSyncEntities, planAllSyncEntities } from '@/lib/sync/registry';
import { SyncConflictError, workspaceBundleSchema, type SyncApplyContext } from '@/lib/sync/types';
import { initialTask } from '@/lib/workbench-engine';
import { applyWorkspaceBundleImport, SyncConflictError as ServerSyncConflictError } from '@/lib/workspace-bundle.server';

const ORIG_AUTH_MODE = process.env['AUTH_MODE'];

describe('oauth-callback & SYNC_ENTITY_ADAPTERS & SyncConflictError', () => {
  afterEach(() => {
    if (ORIG_AUTH_MODE === undefined) delete process.env['AUTH_MODE'];
    else process.env['AUTH_MODE'] = ORIG_AUTH_MODE;
  });
  it('oauth-callback validates loopback redirect URIs, extracts code/state, and enforces state/expiry', () => {
    expect(isSyncRedirectUri('http://localhost:3300/api/sync/oauth-callback')).toBe(true);
    expect(isSyncRedirectUri('http://127.0.0.1:8080/api/sync/oauth-callback')).toBe(true);
    expect(isSyncRedirectUri('http://[::1]:3300/api/sync/oauth-callback')).toBe(true);
    expect(isSyncRedirectUri('https://localhost:3300/api/sync/oauth-callback')).toBe(false);
    expect(isSyncRedirectUri('http://evil.example/api/sync/oauth-callback')).toBe(false);
    expect(isSyncRedirectUri('http://localhost:3300/other')).toBe(false);
    expect(isSyncRedirectUri('not-a-url')).toBe(false);

    expect(
      extractOAuthTokensFromUrl('http://localhost:3300/api/sync/oauth-callback?code=c_123&state=s_456&iss=https%3A%2F%2Fwork.xiansuoai.com'),
    ).toEqual({
      code: 'c_123',
      state: 's_456',
      iss: 'https://work.xiansuoai.com',
    });
    expect(parseManualCloudSyncCallback('?code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz' });
    expect(() => parseManualCloudSyncCallback('http://localhost:3300/api/sync/oauth-callback?error=access_denied')).toThrow(/取消/);
    expect(() => parseManualCloudSyncCallback('http://localhost:3300/api/sync/oauth-callback?code=only')).toThrow(/缺少/);

    expect(verifyOAuthCallbackState('st-1', 'st-1')).toBe(true);
    expect(verifyOAuthCallbackState('st-1', 'st-2')).toBe(false);
    expect(verifyOAuthCallbackState('', '')).toBe(false);
    expect(
      verifyOAuthCallbackState('st-1', 'st-1', {
        createdAtMs: 1_000,
        maxAgeMs: 5_000,
        nowMs: 5_500,
      }),
    ).toBe(true);
    expect(
      verifyOAuthCallbackState('st-1', 'st-1', {
        createdAtMs: 1_000,
        maxAgeMs: 5_000,
        nowMs: 7_000,
      }),
    ).toBe(false);
  });

  it('SYNC_ENTITY_ADAPTERS maintains dependency order (skills before playbooks, tasks before results) and memories preserves target/step_id & cleared strings', () => {
    const kinds = SYNC_ENTITY_ADAPTERS.map((a) => a.kind);
    expect(kinds.indexOf('skills')).toBeLessThan(kinds.indexOf('playbooks'));
    expect(kinds.indexOf('playbooks')).toBeLessThan(kinds.indexOf('tasks'));
    expect(kinds.indexOf('tasks')).toBeLessThan(kinds.indexOf('results'));
    expect(kinds.indexOf('tasks')).toBeLessThan(kinds.indexOf('kb_slices'));

    const memId = '77777777-7777-4777-8777-777777777777';
    const remote = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T19:00:00Z',
      sourceEdition: 'local',
      folders: [],
      materials: [],
      playbooks: [],
      skills: [],
      memories: [
        {
          id: memId,
          rule: '首段先给结论',
          said: '',
          rationale: '',
          status: 'adopted',
          enabled: true,
          target: 'sop',
          category: '表达语气',
          playbook_title: '',
          step_id: 'step-3',
          step_title: '',
          target_ref: '',
          source: 'owner',
          evidence: null,
          updated_at: '2026-12-09T19:00:00Z',
        },
      ],
      tasks: [],
      results: [],
      conflicts: [],
    });

    const plan = planAllSyncEntities(
      {
        folders: [],
        materials: [],
        playbooks: [],
        skills: [],
        memories: [
          {
            id: memId,
            rule: '首段先给结论',
            said: '旧原话',
            rationale: '旧理由',
            status: 'pending',
            enabled: true,
            target: 'preference',
            category: '其他',
            playbook_title: '旧 SOP',
            step_id: 'step-old',
            step_title: '旧步骤',
            target_ref: 'old-ref',
            updated_at: '2026-12-09T10:00:00Z',
          },
        ],
        tasks: [],
        results: [],
        conflicts: [],
      },
      remote,
      { mode: 'converge' },
    );

    expect(plan.memoriesToUpdate).toHaveLength(1);
    expect(plan.memoriesToUpdate[0]).toMatchObject({
      id: memId,
      target: 'sop',
      step_id: 'step-3',
      said: '',
      rationale: '',
      playbook_title: '',
      step_title: '',
      target_ref: '',
    });
  });

  it('applyAllSyncEntities and applyWorkspaceBundleImport throw SyncConflictError when optimistic-lock update affects 0 rows', async () => {
    expect(ServerSyncConflictError).toBe(SyncConflictError);

    const taskId = '88888888-8888-4888-8888-888888888888';
    const remoteTaskState = initialTask('并发冲突测试任务', {});

    // 1. Direct applyAllSyncEntities test with a 0-row optimistic lock update
    const zeroRowDb = {
      from: () => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          update: () => chain,
          eq: () => chain,
          then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
        };
        return chain;
      },
    } as never;

    const bundle = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T19:00:00Z',
      sourceEdition: 'local',
      folders: [],
      materials: [],
      playbooks: [],
      skills: [],
      memories: [],
      tasks: [
        {
          id: taskId,
          title: '并发冲突测试任务',
          state: remoteTaskState,
          revision: 2,
          project: '',
          priority: 'medium',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-09T10:00:00Z',
          updated_at: '2026-12-09T19:00:00Z',
        },
      ],
      results: [],
      conflicts: [],
    });

    const ctx: SyncApplyContext = {
      db: zeroRowDb,
      userId: 'u1',
      bundle,
      mutateKb: async (_db, _uid, mutator) => {
        const out = await mutator({
          folders: [],
          conflicts: [],
          conflictMutedPairs: [],
          dupOk: [],
          taskMeta: {},
          syncTombstones: [],
        } as never);
        return out.result;
      },
      takenPaths: new Set(),
      materialIdByOldId: new Map(),
      knownMaterialIds: new Set(),
      skillIdByOldId: new Map(),
      skillIdByNormName: new Map(),
      pbIdByOldId: new Map(),
      pbIdByNormTitle: new Map(),
      taskIdByOldId: new Map(),
      taskIdByNormTitle: new Map([[taskId, taskId]]),
      settingsDirty: false,
      loaded: {
        allMaterials: [],
        rawMaterials: [],
        trashedRawMaterials: [],
        playbooks: [],
        skills: [],
        memories: [],
        tasks: [],
        results: [],
        existing: {
          folders: [],
          materials: [],
          playbooks: [],
          skills: [],
          memories: [],
          tasks: [],
          results: [],
          conflicts: [],
        },
        kb: {
          folders: [],
          conflicts: [],
          conflictMutedPairs: [],
          dupOk: [],
          taskMeta: {},
          syncTombstones: [],
        } as never,
        pbTitleById: new Map(),
        taskTitleById: new Map([[taskId, '并发冲突测试任务']]),
      },
    };

    const directPlan = planAllSyncEntities(
      {
        folders: [],
        materials: [],
        playbooks: [],
        skills: [],
        memories: [],
        tasks: [
          {
            id: taskId,
            title: '并发冲突测试任务',
            fingerprint: '',
            revision: 1,
            updated_at: '2026-12-09T10:00:00Z',
          },
        ],
        results: [],
        conflicts: [],
      },
      bundle,
      { mode: 'converge' },
    );

    await expect(applyAllSyncEntities(ctx, directPlan)).rejects.toBeInstanceOf(SyncConflictError);

    // 2. End-to-end applyWorkspaceBundleImport test when another writer bumped revision in DB
    process.env['AUTH_MODE'] = 'wechat';
    const staleTaskRow = {
      id: taskId,
      owner_id: 'u1',
      title: '并发冲突测试任务',
      state: remoteTaskState,
      revision: 1,
      project: '',
      priority: 'medium',
      horizon: 'short',
      created_at: '2026-12-09T10:00:00Z',
      updated_at: '2026-12-09T10:00:00Z',
    };
    const conflictCaller = {
      userId: 'u1',
      db: {
        from: (table: string) => {
          let op: 'select' | 'update' = 'select';
          const eqs: Record<string, unknown> = {};
          const chain: Record<string, unknown> = {
            select: () => chain,
            update: () => {
              op = 'update';
              return chain;
            },
            eq: (col: string, val: unknown) => {
              eqs[col] = val;
              return chain;
            },
            order: () => chain,
            limit: () => chain,
            maybeSingle: async () =>
              table === 'workbench_settings'
                ? { data: { kb: { folders: [], conflicts: [] } }, error: null }
                : { data: null, error: null },
            then: (resolve: (v: { data: unknown[]; error: null }) => void) => {
              if (op === 'update' && table === 'workbench_tasks') {
                // Simulate DB revision already bumped to 99 so eq('revision', 1) matches 0 rows
                resolve({ data: [], error: null });
                return;
              }
              if (table === 'workbench_tasks') {
                resolve({ data: [staleTaskRow], error: null });
                return;
              }
              resolve({ data: [], error: null });
            },
          };
          return chain;
        },
      },
    } as never;

    const incoming = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T19:00:00Z',
      sourceEdition: 'local',
      folders: [],
      materials: [],
      playbooks: [],
      skills: [],
      memories: [],
      tasks: [
        {
          id: taskId,
          title: '并发冲突测试任务',
          state: remoteTaskState,
          revision: 2,
          project: '',
          priority: 'medium',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-09T10:00:00Z',
          updated_at: '2026-12-09T19:00:00Z',
        },
      ],
      results: [],
      conflicts: [],
    });

    await expect(applyWorkspaceBundleImport(conflictCaller, incoming, { mode: 'converge' })).rejects.toMatchObject({
      name: 'SyncConflictError',
      status: 409,
      code: 'SYNC_CONFLICT',
      entity: 'task',
      entityId: taskId,
    });
  });
});
