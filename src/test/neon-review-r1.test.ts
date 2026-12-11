import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mirrorMock, searchGetnoteMock, listGetnoteMock, detailGetnoteMock, executeStepDirectMock } = vi.hoisted(() => ({
  mirrorMock: vi.fn(async () => undefined),
  searchGetnoteMock: vi.fn(async () => [
    { title: '测试得到笔记', content: '来自得到大脑的检索片段' },
  ]),
  listGetnoteMock: vi.fn(async () => ({
    snippets: [{ title: '得到最新笔记', content: '最新笔记内容' }],
  })),
  detailGetnoteMock: vi.fn(async () => ({
    title: '得到笔记详情',
    content: '详情正文',
  })),
  executeStepDirectMock: vi.fn(async () => true),
}));

vi.mock('@/lib/kb-mirror.server', () => ({
  mirrorIfLocal: mirrorMock,
}));

vi.mock('@/lib/connectors/getnote-client.server', () => ({
  searchGetnoteNotes: searchGetnoteMock,
  listGetnoteNotes: listGetnoteMock,
  getGetnoteNoteDetail: detailGetnoteMock,
}));

vi.mock('@/lib/workbench-ai.server', () => ({
  STEP_SYSTEM_PROMPT: 'mock-step-system-prompt',
  executeStepDirect: executeStepDirectMock,
  executeUnderstandDirect: vi.fn(async () => true),
}));

import { AgentError } from '@/lib/agent-errors';
import { agentClaimStep, agentClaimUnderstanding, agentFailTaskWork } from '@/lib/agent-task-exec.server';
import { applyWorkbenchDeltas } from '@/lib/chat-proposals.server';
import { runBeforeStepTools } from '@/lib/connectors/step-tools.server';
import { UNSORTED } from '@/lib/knowledge';
import { moveOrRenamePath, saveBatch, writeKnowledgeDoc } from '@/lib/knowledge-store.server';
import { updateJsonAtomic } from '@/lib/local-json-store.server';
import { loadBusinessPlaybooksWithSteps } from '@/lib/methodology-store.server';
import { tickTaskToRest } from '@/lib/task-execution.server';
import {
  collectPreferenceEvidence,
  loadActivePreferences,
  proposeTuningNote,
  settleTuningItem,
} from '@/lib/tuning-store.server';
import { cleanupStaleTasks, runWorkbenchAudit } from '@/lib/workbench-audit.server';
import { applyAction, initialTask, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';

const USER = '00000000-0000-4000-8000-000000000091';
const TASK_ID = '11111111-1111-4111-8111-111111111191';
const SOP_BIZ = '22222222-2222-4222-8222-222222222201';
const SOP_SYS = '22222222-2222-4222-8222-222222222299';
const MAT_ID = '33333333-3333-4333-8333-333333333301';
const MISSING_MAT_ID = '33333333-3333-4333-8333-333333333399';
const MEM_ID = '44444444-4444-4444-8444-444444444401';

const makeStep = (id: string, overrides: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  title: `步骤${id}`,
  detail: '按标准执行',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '',
  outputPath: '',
  skill: null,
  ...overrides,
});

function createDb(seed?: {
  tasks?: Record<string, unknown>[];
  materials?: Record<string, unknown>[];
  playbooks?: Record<string, unknown>[];
  versions?: Record<string, unknown>[];
  skills?: Record<string, unknown>[];
  memories?: Record<string, unknown>[];
  remarks?: Record<string, unknown>[];
  kb?: Record<string, unknown>;
  failTableOnSelect?: string;
}) {
  const tables: Record<string, Record<string, unknown>[]> = {
    workbench_tasks: (seed?.tasks ?? []).map((r) => ({ ...r })),
    workbench_materials: (seed?.materials ?? []).map((r) => ({ deleted_at: null, ...r })),
    workbench_playbooks: (seed?.playbooks ?? []).map((r) => ({ ...r })),
    workbench_versions: (seed?.versions ?? []).map((r) => ({ ...r })),
    workbench_skills: (seed?.skills ?? []).map((r) => ({ ...r })),
    workbench_memories: (seed?.memories ?? []).map((r) => ({ ...r })),
    workbench_remarks: (seed?.remarks ?? []).map((r) => ({ ...r })),
    workbench_settings: [{ owner_id: USER, kb: seed?.kb ?? { folders: [] }, updated_at: '2026-12-09T00:00:00Z' }],
    workbench_task_layout_backups: [],
    workbench_chat_messages: [],
    workbench_results: [],
    workbench_events: [],
  };
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const queryLog: { table: string; eqs: Record<string, unknown>; orders: [string, boolean][] }[] = [];
  let seq = 1;
  const nextId = () => `55555555-5555-4555-8555-${String(seq++).padStart(12, '0')}`;

  function query(table: string) {
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: unknown = null;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];
    const eqs: Record<string, unknown> = {};
    const orders: [string, boolean][] = [];
    let lim: number | null = null;
    let rangeFrom = 0;

    const run = () => {
      if (op === 'select') {
        queryLog.push({ table, eqs: { ...eqs }, orders: [...orders] });
        if (seed?.failTableOnSelect === table) {
          return { data: null, error: { message: `injected failure on ${table}` } };
        }
      }
      const store = (tables[table] ??= []);
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const row = {
            id: nextId(),
            deleted_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...(item as Record<string, unknown>),
          };
          store.push(row);
          return row;
        });
        return { data: inserted, error: null };
      }
      if (op === 'update') {
        const patch = payload as Record<string, unknown>;
        const matched = store.filter((r) => filters.every((fn) => fn(r)));
        for (const r of matched) Object.assign(r, patch);
        return { data: matched, error: null };
      }
      if (op === 'upsert') {
        const row = payload as Record<string, unknown>;
        if (store.length) Object.assign(store[0]!, row);
        else store.push({ ...row });
        return { data: store, error: null };
      }
      if (op === 'delete') {
        const kept: Record<string, unknown>[] = [];
        const removed: Record<string, unknown>[] = [];
        for (const r of store) {
          if (filters.every((fn) => fn(r))) removed.push(r);
          else kept.push(r);
        }
        tables[table] = kept;
        return { data: removed, error: null };
      }
      let rows = store.filter((r) => filters.every((fn) => fn(r)));
      for (const [col, asc] of orders) {
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return asc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      const sliced = lim !== null ? rows.slice(rangeFrom, rangeFrom + lim) : rows.slice(rangeFrom);
      return { data: sliced, error: null, count: rows.length };
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: unknown) => { op = 'insert'; payload = v; return chain; },
      update: (v: unknown) => { op = 'update'; payload = v; return chain; },
      upsert: (v: unknown) => { op = 'upsert'; payload = v; return chain; },
      delete: () => { op = 'delete'; return chain; },
      eq: (col: string, val: unknown) => { eqs[col] = val; filters.push((r) => r[col] === val); return chain; },
      neq: (col: string, val: unknown) => { filters.push((r) => r[col] !== val); return chain; },
      in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return chain; },
      is: (col: string, val: unknown) => { filters.push((r) => (r[col] ?? null) === val); return chain; },
      not: (col: string, _op: string, val: unknown) => { filters.push((r) => (r[col] ?? null) !== val); return chain; },
      order: (col: string, o?: { ascending?: boolean }) => { orders.push([col, o?.ascending !== false]); return chain; },
      limit: (n: number) => { rangeFrom = 0; lim = n; return chain; },
      range: (from: number, to: number) => { rangeFrom = from; lim = to - from + 1; return chain; },
      single: async () => {
        const res = run();
        if (res.error) return { data: null, error: res.error };
        const row = res.data?.[0] ?? null;
        return row ? { data: row, error: null } : { data: null, error: { message: 'not found' } };
      },
      maybeSingle: async () => {
        const res = run();
        if (res.error) return { data: null, error: res.error };
        return { data: res.data?.[0] ?? null, error: null };
      },
      then: (resolve: (v: unknown) => void) => resolve(run()),
    };
    return chain;
  }

  const db = {
    from: (table: string) => query(table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === 'apply_workbench_task') {
        const row = tables['workbench_tasks']!.find((t) => t['id'] === args['p_id']);
        if (!row) return { data: null, error: { message: '没找到这件事' } };
        if (row['revision'] !== args['p_revision']) {
          return { data: null, error: { message: '这件事已在其他页面变化，请刷新后重试' } };
        }
        row['state'] = args['p_state'];
        row['revision'] = Number(row['revision']) + 1;
        row['updated_at'] = new Date().toISOString();
        return { data: row['revision'], error: null };
      }
      return { data: null, error: null };
    },
  };

  return { db: db as never, caller: { db: db as never, userId: USER }, tables, rpcCalls, queryLog };
}

beforeEach(() => {
  mirrorMock.mockClear();
  searchGetnoteMock.mockClear();
  listGetnoteMock.mockClear();
  detailGetnoteMock.mockClear();
  executeStepDirectMock.mockClear();
});

describe('Neon Review R-1 Remediation Regression Suite', () => {
  it('[P0-1] withPathLock: rejected updater propagates to caller without emitting unhandledRejection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xiansuo-lock-'));
    const file = join(dir, 'state.json');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        updateJsonAtomic(file, { count: 0 }, async () => {
          throw new Error('simulated updater crash');
        }),
      ).rejects.toThrow('simulated updater crash');

      // Flush macrotask & microtask queues so any detached rejection surfaces
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);

      // Subsequent write on same path still succeeds cleanly (lock released)
      const saved = await updateJsonAtomic(file, { count: 0 }, (cur) => ({ count: cur.count + 1 }));
      expect(saved.count).toBe(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('[P0-2] saveBatch with preserveTitleOnPathMatch preserves existing category and user-renamed title on re-sync', async () => {
    const { db, tables } = createDb({
      materials: [
        {
          id: MAT_ID,
          owner_id: USER,
          kind: 'knowledge',
          title: '机主改过的报价标题',
          category: '产品/定价',
          content: '旧报价内容',
          source: 'local-ws',
          path: 'price.md',
        },
      ],
    });

    const res = await saveBatch(
      db,
      USER,
      [
        {
          kind: 'knowledge',
          path: 'price.md',
          title: 'price',
          content: '更新后的报价内容',
          category: '',
          source: 'local-ws',
        },
      ],
      { onPathConflict: 'update', preserveTitleOnPathMatch: true, recordFolders: false },
    );

    expect(res.updated).toBe(1);
    expect(tables['workbench_materials']![0]!['category']).toBe('产品/定价');
    expect(tables['workbench_materials']![0]!['title']).toBe('机主改过的报价标题');
    expect(tables['workbench_materials']![0]!['content']).toBe('更新后的报价内容');
  });

  it('[P0-3] agentClaimStep does NOT persist tick or mark finished running task done; wraps engine conflicts in AgentError', async () => {
    const doneStepsState: TaskState = {
      ...initialTask('全部做完但还没 tick 的任务'),
      status: 'running',
      paused: false,
      working: null,
      steps: [{ ...makeStep('s1'), status: 'done' }],
      outputs: [
        {
          stepId: 's1',
          title: '已完成成果',
          summary: '摘要',
          questions: [],
          content: '正文',
          items: [{ id: 's1-1', title: '项 1', body: '正文', edited: false, ok: true }],
          edited: false,
        },
      ],
    };

    const { caller, tables, rpcCalls } = createDb({
      tasks: [{ id: TASK_ID, owner_id: USER, title: '已完成任务', project: '', priority: 'medium', horizon: 'short', revision: 3, state: doneStepsState }],
    });

    await expect(agentClaimStep(caller, { taskId: TASK_ID, revision: 3 })).rejects.toThrow(AgentError);
    // Must not have persisted any tick RPC or flipped status to done
    expect(rpcCalls).toHaveLength(0);
    expect((tables['workbench_tasks']![0]!['state'] as TaskState).status).toBe('running');
    expect(tables['workbench_tasks']![0]!['revision']).toBe(3);

    // agentFailTaskWork wraps optimistic-lock conflict into AgentError
    const workingState: TaskState = {
      ...initialTask('正在执行的任务'),
      status: 'running',
      working: 's1',
      steps: [{ ...makeStep('s1'), status: 'doing' }],
    };
    const conflictEnv = createDb({
      tasks: [{ id: TASK_ID, owner_id: USER, title: '锁冲突任务', project: '', priority: 'medium', horizon: 'short', revision: 5, state: workingState }],
    });
    const origRpc = (conflictEnv.db as unknown as { rpc: (...args: unknown[]) => Promise<unknown> }).rpc;
    (conflictEnv.db as unknown as { rpc: (...args: unknown[]) => Promise<unknown> }).rpc = async (fn, args) => {
      if (fn === 'apply_workbench_task') {
        return { data: null, error: { message: '这件事已在其他页面变化，请刷新后重试' } };
      }
      return origRpc(fn, args);
    };
    await expect(
      agentFailTaskWork(conflictEnv.caller, { taskId: TASK_ID, revision: 5, message: '中断' }),
    ).rejects.toThrow(AgentError);
  });

  it('[P1-2] agentClaimUnderstanding rolls back working lock if context assembly throws after claim', async () => {
    const rawState = initialTask('需要理解的任务');
    const { caller, tables, rpcCalls } = createDb({
      tasks: [{ id: TASK_ID, owner_id: USER, title: '待理解', project: '', priority: 'medium', horizon: 'short', revision: 1, state: rawState }],
      failTableOnSelect: 'workbench_materials',
    });

    await expect(agentClaimUnderstanding(caller, { taskId: TASK_ID, revision: 1 })).rejects.toThrow(AgentError);
    const actions = rpcCalls.map((c) => c.args['p_action']);
    expect(actions).toEqual(['claim', 'fail']);
    expect((tables['workbench_tasks']![0]!['state'] as TaskState).working).toBeNull();
  });

  it('[P0-4] runBeforeStepTools blocks Dedao OpenAPI for unauthorized non-local users', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    const prevOwners = process.env['CONNECTOR_OWNER_IDS'];
    process.env['AUTH_MODE'] = 'cloud';
    process.env['CONNECTOR_OWNER_IDS'] = 'allowed-owner-uuid';
    try {
      const step = makeStep('s1', {
        tools: [{ connectorId: 'dedao', actionId: 'recall', timing: 'before_step', inputHint: '' }],
      });
      const denied = await runBeforeStepTools({
        db: createDb().db,
        userId: 'unauthorized-user-uuid',
        step,
        taskTitle: 'AI 商业化',
        taskInput: '检索得到笔记',
      });
      expect(denied.blocks).toHaveLength(0);
      expect(denied.calls[0]?.ok).toBe(false);
      expect(searchGetnoteMock).not.toHaveBeenCalled();

      const allowed = await runBeforeStepTools({
        db: createDb().db,
        userId: 'allowed-owner-uuid',
        step,
        taskTitle: 'AI 商业化',
        taskInput: '检索得到笔记',
      });
      expect(allowed.calls[0]?.ok).toBe(true);
      expect(allowed.blocks).toHaveLength(1);
      expect(searchGetnoteMock).toHaveBeenCalledTimes(1);
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
      if (prevOwners === undefined) delete process.env['CONNECTOR_OWNER_IDS'];
      else process.env['CONNECTOR_OWNER_IDS'] = prevOwners;
    }
  });

  it('[P1-1] loadBusinessPlaybooksWithSteps includes system default SOPs in versionMap when includeSystemVersions is true', async () => {
    const bizSteps = [makeStep('b1', { title: '业务步骤 1' })];
    const sysSteps = [makeStep('sys1', { title: '系统整理步骤 1' })];
    const { db } = createDb({
      playbooks: [
        { id: SOP_BIZ, owner_id: USER, title: '业务 SOP', purpose: '获客', status: 'fixed', current_version: 1, revision: 1, created_at: '2026-12-09T00:00:00Z' },
        { id: SOP_SYS, owner_id: USER, title: '整理知识库', purpose: '系统默认', status: 'fixed', current_version: 2, revision: 2, created_at: '2026-12-09T00:00:00Z' },
      ],
      versions: [
        { id: 'v1', owner_id: USER, playbook_id: SOP_BIZ, version: 1, steps: bizSteps, change_note: '', created_at: '2026-12-09T00:00:00Z' },
        { id: 'v2', owner_id: USER, playbook_id: SOP_SYS, version: 2, steps: sysSteps, change_note: '', created_at: '2026-12-09T00:00:00Z' },
      ],
      kb: { systemDefaultSops: { knowledge: SOP_SYS } },
    });

    const withoutSys = await loadBusinessPlaybooksWithSteps(db, USER);
    expect(withoutSys.playbooks.map((p) => p.id)).toEqual([SOP_BIZ]);
    expect(withoutSys.versionMap.has(SOP_BIZ)).toBe(true);
    expect(withoutSys.versionMap.has(SOP_SYS)).toBe(false);

    const withSys = await loadBusinessPlaybooksWithSteps(db, USER, { includeSystemVersions: true });
    expect(withSys.playbooks.map((p) => p.id)).toEqual([SOP_BIZ]);
    expect(withSys.versionMap.get(SOP_SYS)?.steps.map((s) => s.title)).toEqual(['系统整理步骤 1']);
  });

  it('[P1-3] tickTaskToRest returns pending_work and never falls back to builtin when primary Antigravity device is unmatched', async () => {
    let st = applyAction(initialTask('主引擎直连测试'), {
      type: 'understood',
      payload: {
        goal: '测试主引擎不降级',
        materials: [],
        deliverables: ['文档'],
        question: null,
        questionWhy: '',
        options: [],
        basis: '测试',
        materialIds: [],
        playbookId: SOP_BIZ,
        playbookTitle: '测试 SOP',
        sopSource: 'own',
        steps: [makeStep('s1')],
      },
    });
    st = applyAction(st, { type: 'start' });

    const { caller } = createDb({
      tasks: [{ id: TASK_ID, owner_id: USER, title: '主引擎测试', project: '', priority: 'medium', horizon: 'short', revision: 1, state: st }],
      kb: {
        bridge: {
          primaryEngine: { mode: 'device', deviceId: 'missing-device', agentId: 'agy-app', model: 'gemini-4-neon-xhigh' },
          devices: [],
        },
      },
    });

    const res = await tickTaskToRest(caller, TASK_ID, { allowBuiltinBackground: true, dispatchDevice: true });
    expect(res.restingAt).toBe('pending_work');
    expect(res.pendingStep?.id).toBe('s1');
    expect(executeStepDirectMock).not.toHaveBeenCalled();
  });

  it('[P1-4 & P2-3] writeKnowledgeDoc preserves alias/real_name/raw + allowEmptyContent, and move_file falls back to UNSORTED', async () => {
    const { db, tables } = createDb({
      materials: [
        {
          id: MAT_ID,
          owner_id: USER,
          kind: 'client',
          title: '客户甲',
          category: '客户',
          content: '旧资料',
          source: 'manual',
          path: 'clients/a.md',
          alias: '老称呼',
          real_name: '旧真名',
        },
      ],
    });

    await writeKnowledgeDoc(
      db,
      USER,
      {
        kind: 'client',
        title: '客户甲',
        category: '客户',
        content: '',
        path: 'clients/a.md',
        alias: 'A总',
        real_name: '张三',
        raw: { industry: '教育' },
      },
      { onPathConflict: 'update', allowEmptyContent: true },
    );
    expect(tables['workbench_materials']![0]!['alias']).toBe('A总');
    expect(tables['workbench_materials']![0]!['real_name']).toBe('张三');
    expect(tables['workbench_materials']![0]!['raw']).toEqual({ industry: '教育' });
    expect(tables['workbench_materials']![0]!['content']).toBe('');

    // P2-3: move_file with empty category restores UNSORTED
    tables['workbench_materials']!.push({
      id: '33333333-3333-4333-8333-333333333302',
      owner_id: USER,
      kind: 'knowledge',
      title: '测试知识',
      category: '产品',
      content: '正文',
      deleted_at: null,
    });
    const moved = await moveOrRenamePath(db, USER, {
      kind: 'move_file',
      id: '33333333-3333-4333-8333-333333333302',
      category: '   ',
      proposal: false,
    });
    expect(moved.ok).toBe(true);
    if (moved.ok && 'category' in moved) expect(moved.category).toBe(UNSORTED);
  });

  it('[P2-1] cleanupStaleTasks(mode=archive) writes layout backup snapshot via changeTaskLayout & runWorkbenchAudit uses deep modules', async () => {
    const staleState = initialTask('长期未开工草稿');
    const { caller, tables } = createDb({
      tasks: [
        { id: TASK_ID, owner_id: USER, title: '长期未开工草稿', project: '', priority: 'medium', horizon: 'short', revision: 1, state: staleState, updated_at: '2026-11-01T00:00:00Z' },
      ],
      playbooks: [
        { id: SOP_SYS, owner_id: USER, title: '整理知识库', purpose: '默认', status: 'fixed', current_version: 1, revision: 1, created_at: '2026-12-09T00:00:00Z' },
      ],
      versions: [
        { id: 'v1', owner_id: USER, playbook_id: SOP_SYS, version: 1, steps: [makeStep('s1')], change_note: '', created_at: '2026-12-09T00:00:00Z' },
      ],
      kb: { systemDefaultSops: { knowledge: SOP_SYS }, taskMeta: {} },
    });

    const audit = await runWorkbenchAudit(caller);
    expect(audit.sop.singleStepSops).toHaveLength(0);

    const res = await cleanupStaleTasks(caller, { ids: [TASK_ID], mode: 'archive' });
    expect(res.archivedIds).toEqual([TASK_ID]);
    expect(tables['workbench_task_layout_backups']).toHaveLength(1);
  });

  it('[P2-2 & P2-4] tuning-store guards (ordering, system SOP exclusion, matchByName, playbook_id filter) & chat-proposals delta resilience', async () => {
    const { db, caller, tables, queryLog } = createDb({
      playbooks: [
        { id: SOP_SYS, owner_id: USER, title: '整理知识库', current_version: 1 },
        { id: SOP_BIZ, owner_id: USER, title: '朋友圈日更', current_version: 1 },
      ],
      versions: [
        { playbook_id: SOP_BIZ, version: 1, steps: [makeStep('s1', { title: '起草' })] },
      ],
      skills: [
        { id: '66666666-6666-4666-8666-666666666601', owner_id: USER, name: '大白话写作', description: 'desc', content: 'body' },
      ],
      memories: [
        { id: MEM_ID, owner_id: USER, target: 'skill', target_ref: 'new:大白话写作', rule: '写大白话不要套话', status: 'pending', enabled: true, said: '', rationale: '', used_in: [], evidence: [] },
        { id: '44444444-4444-4444-8444-444444444402', owner_id: USER, target: 'preference', rule: '旧偏好', status: 'confirmed', enabled: true, updated_at: '2026-12-01T00:00:00Z', used_in: [], evidence: [] },
        { id: '44444444-4444-4444-8444-444444444403', owner_id: USER, target: 'preference', rule: '新偏好', status: 'confirmed', enabled: true, updated_at: '2026-12-09T00:00:00Z', used_in: [], evidence: [] },
      ],
      tasks: [
        { id: TASK_ID, owner_id: USER, title: '待改状态任务', project: '', priority: 'medium', horizon: 'short', revision: 1, state: initialTask('待改状态任务') },
      ],
      kb: { systemDefaultSops: { knowledge: SOP_SYS }, folders: [], taskMeta: {} },
    });

    // loadActivePreferences orders by updated_at desc
    const prefs = await loadActivePreferences(db, USER, 10);
    expect(prefs.map((p) => p.rule)).toEqual(['新偏好', '旧偏好']);

    // proposeTuningNote excludes systemDefaultSops from business SOP matching
    const proposed = await proposeTuningNote(db, USER, {
      rule: '整理知识库时把客户案例单独分一个目录，以后每次都要照这个流程核对',
      target: 'sop',
      targetRef: '整理知识库',
    });
    expect(proposed.duplicate).toBe(false);
    if (!proposed.duplicate) {
      expect(proposed.row.playbook_id).not.toBe(SOP_SYS);
    }

    // settleTuningItem(apply, skill, createNew) enforces matchByName: true and rejects duplicate skill name
    await expect(
      settleTuningItem(db, USER, { id: MEM_ID, action: 'apply' }),
    ).rejects.toThrow(/同名 Skill/);

    // collectPreferenceEvidence filters workbench_versions by playbook_id
    queryLog.length = 0;
    await collectPreferenceEvidence(db, USER, { playbookId: SOP_BIZ });
    const verQuery = queryLog.find((q) => q.table === 'workbench_versions');
    expect(verQuery?.eqs['playbook_id']).toBe(SOP_BIZ);

    // P2-4: applyWorkbenchDeltas keeps applied.tasks when material_ids invalid and populates settledTarget/coerced
    const deltaRes = await applyWorkbenchDeltas(caller, {
      knowledge_updates: [],
      tuning_notes: [
        {
          rule: '所有对外回复禁止用感叹号和官腔',
          target: 'sop',
          category: '表达语气',
          rationale: '',
          said: '别用感叹号',
          step_title: '',
          target_ref: '',
          signal: 'negative',
          exemplar_ref: '',
          exemplar_snippet: '',
        },
      ],
      task_updates: [
        {
          mode: 'update',
          task_id: TASK_ID,
          workflow_status: 'testing',
          note: '本地已完成，待机主验收',
          material_ids: [MISSING_MAT_ID],
        },
      ],
    });
    expect(deltaRes.ok).toBe(true);
    expect(deltaRes.applied.tasks).toHaveLength(1);
    expect(deltaRes.applied.tasks[0]?.workflow_status).toBe('testing');
    expect(tables['workbench_chat_messages']?.length).toBe(1);
    expect(deltaRes.applied.tuning[0]).toMatchObject({
      target: 'preference',
      settledTarget: 'preference',
      coerced: true,
    });
  });
});
