import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentSubmitStepOutput, agentSubmitUnderstanding } from '@/lib/agent-task-exec.server';
import {
  cancelBridgeJob,
  claimNextJobForDevice,
  clearFinishedBridgeJobs,
  completeBridgeJob,
  dispatchChatTurnToDevice,
  dispatchTaskReviseToDevice,
  dispatchTaskStepToDevice,
  dispatchTaskUnderstandToDevice,
  getPublicBridgeState,
  postWorkbenchReply,
  reapStaleBridgeJobs,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  reportBridgeProgress,
  scanAndDispatchDueTasks,
  updatePrimaryEngine,
} from '@/lib/bridge.server';
import {
  BRIDGE_MCP_ASYNC_TIMEOUT_MS,
  DEFAULT_PRIMARY_ENGINE_MODEL,
} from '@/lib/device-bridge';
import { readKb } from '@/lib/kb-settings.server';
import {
  auditScopeKey,
  chatAnchorKey,
  findActiveGovernanceTask,
  markSessionAnchorStatus,
  resolveSessionCascade,
  taskAnchorKey,
} from '@/lib/session-cascade';
import { kbShape } from '@/lib/settings-shape';
import { createAuditRepairTask } from '@/lib/workbench-audit.server';
import { applyAction, initialTask, upgradeState, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';

const USER = '00000000-0000-4000-8000-000000000077';
const SOP_ID = '11111111-1111-4111-8111-111111111177';
const AUDIT_PB_ID = '44444444-4444-4444-8444-444444444477';
const TASK_1 = '33333333-3333-4333-8333-333333333301';
const TASK_2 = '33333333-3333-4333-8333-333333333302';
const TASK_L1 = '33333333-3333-4333-8333-333333333310';
const TASK_L2_A = '33333333-3333-4333-8333-333333333311';
const TASK_L2_B = '33333333-3333-4333-8333-333333333312';

const prevAuthMode = process.env['AUTH_MODE'];

beforeEach(() => {
  process.env['AUTH_MODE'] = 'local';
});

afterEach(() => {
  if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = prevAuthMode;
});

function makeWorkStep(id: string, title: string): WorkflowStep {
  return {
    id,
    title,
    detail: `执行 ${title}`,
    kind: 'work',
    requiresConfirmation: true,
    pauseOnQuestion: false,
    needs: [],
    ask: '',
    output: '文档',
    outputName: title,
    outputPath: '',
    skill: null,
    executor: null,
  };
}

function makeRunningTask(title: string, steps: WorkflowStep[]): TaskState {
  let st = initialTask(title);
  st = applyAction(st, {
    type: 'understood',
    payload: {
      goal: `${title}目标`,
      materials: [],
      deliverables: ['交付物'],
      question: null,
      questionWhy: '',
      options: [],
      basis: 'SOP',
      materialIds: [],
      steps,
      playbookId: SOP_ID,
      playbookVersion: 1,
      playbookTitle: '标准 SOP',
      sopSource: 'own',
    },
  });
  st = applyAction(st, { type: 'start' });
  st = applyAction(st, { type: 'tick' });
  return st;
}

function makeConfirmingTask(title: string): TaskState {
  return {
    ...initialTask(title),
    status: 'confirming',
    working: null,
    error: null,
    steps: [],
  };
}

interface MockTaskRow {
  id: string;
  owner_id: string;
  title: string;
  project: string;
  priority: string;
  horizon: string;
  revision: number;
  state: TaskState;
  updated_at: string;
}

function makeStatefulMockDb(opts: {
  initialKb?: Record<string, unknown>;
  tasks?: MockTaskRow[];
  skills?: { id: string; name: string }[];
} = {}) {
  let kbRow: Record<string, unknown> = {
    owner_id: USER,
    kb: opts.initialKb ?? {},
    updated_at: '2026-12-10T00:00:00.000Z',
  };
  const taskRows: MockTaskRow[] = [...(opts.tasks ?? [])];
  const chatRows: { id: string; surface: string; role: string; content: string; task_id: string | null; created_at: string }[] = [];
  const playbooks: Record<string, unknown>[] = [];
  const versions: Record<string, unknown>[] = [];
  let skills = [...(opts.skills ?? [])];
  let seq = 0;

  const from = (table: string) => {
    if (table === 'workbench_settings') {
      return {
        select: () => ({
          maybeSingle: async () => ({ data: { kb: structuredClone(kbRow['kb']) }, error: null }),
        }),
        upsert: async (patch: Record<string, unknown>) => {
          kbRow = { ...kbRow, ...patch, kb: structuredClone(patch['kb'] ?? kbRow['kb']) };
          return { data: kbRow, error: null };
        },
      };
    }

    if (table === 'workbench_tasks') {
      let filterId: string | null = null;
      let filterInIds: string[] | null = null;
      let wantSingle = false;
      const chain: Record<string, unknown> = {
        select: () => chain,
        order: () => chain,
        limit: () => chain,
        neq: () => chain,
        is: () => chain,
        update: (patch: Record<string, unknown>) => {
          if (filterId !== null) {
            const hit = taskRows.find((t) => t.id === filterId);
            if (hit) Object.assign(hit, patch);
          }
          return chain;
        },
        eq: (col: string, val: unknown) => {
          if (col === 'id') filterId = String(val);
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          if (col === 'id') filterInIds = vals.map(String);
          return chain;
        },
        maybeSingle: () => {
          wantSingle = true;
          return chain;
        },
        single: () => {
          wantSingle = true;
          return chain;
        },
        insert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              seq += 1;
              const id = `55555555-5555-4555-8555-${String(seq).padStart(12, '0')}`;
              const created: MockTaskRow = {
                id,
                owner_id: USER,
                title: String(row['title'] ?? '新任务'),
                project: String(row['project'] ?? ''),
                priority: String(row['priority'] ?? 'medium'),
                horizon: String(row['horizon'] ?? 'short'),
                revision: 1,
                state: structuredClone(row['state'] as TaskState),
                updated_at: new Date(Date.parse('2026-12-10T10:00:00.000Z') + seq * 1000).toISOString(),
              };
              taskRows.unshift(created);
              return { data: structuredClone(created), error: null };
            },
          }),
        }),
        then: (resolve: (v: unknown) => void) => {
          let list = taskRows;
          if (filterId !== null) list = list.filter((t) => t.id === filterId);
          if (filterInIds !== null) list = list.filter((t) => filterInIds!.includes(t.id));
          if (wantSingle) {
            return resolve({ data: list[0] ? structuredClone(list[0]) : null, error: null });
          }
          return resolve({ data: structuredClone(list), error: null });
        },
      };
      return chain;
    }

    if (table === 'workbench_chat_messages') {
      let eqTaskId: string | null = null;
      let isNullTask = false;
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          if (col === 'task_id') eqTaskId = String(val);
          return chain;
        },
        is: (col: string, val: unknown) => {
          if (col === 'task_id' && val === null) isNullTask = true;
          return chain;
        },
        order: () => chain,
        limit: async () => {
          let list = [...chatRows];
          if (eqTaskId !== null) list = list.filter((c) => c.task_id === eqTaskId);
          if (isNullTask) list = list.filter((c) => c.task_id === null);
          return { data: list, error: null };
        },
        insert: (rows: Record<string, unknown> | Record<string, unknown>[]) => {
          const arr = Array.isArray(rows) ? rows : [rows];
          const saved = arr.map((r, i) => ({
            id: `chat-${chatRows.length + i + 1}`,
            surface: String(r['surface'] ?? 'tasks'),
            role: String(r['role'] ?? 'user'),
            content: String(r['content'] ?? ''),
            task_id: (r['task_id'] as string | null | undefined) ?? null,
            created_at: String(r['created_at'] ?? new Date().toISOString()),
          }));
          chatRows.push(...saved);
          return {
            select: () => ({
              single: async () => ({ data: saved[0], error: null }),
            }),
          };
        },
      };
      return chain;
    }

    if (table === 'workbench_playbooks') {
      let eqId = '';
      const chain: Record<string, unknown> = {
        select: () => chain,
        order: () => chain,
        limit: () => chain,
        in: () => chain,
        neq: () => chain,
        is: () => chain,
        eq: (_col: string, val: string) => {
          eqId = val;
          return chain;
        },
        single: async () => ({
          data: playbooks.find((p) => p['id'] === eqId) ?? playbooks[0] ?? null,
          error: null,
        }),
        maybeSingle: async () => ({
          data: playbooks.find((p) => p['id'] === eqId) ?? null,
          error: null,
        }),
        insert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              seq += 1;
              const id =
                row['title'] === '工作台健康治理与提分'
                  ? AUDIT_PB_ID
                  : `44444444-4444-4444-8444-${String(seq).padStart(12, '0')}`;
              const created = {
                id,
                status: 'trial',
                current_version: 1,
                revision: 1,
                created_at: '2026-12-10T00:00:00Z',
                ...row,
              };
              playbooks.push(created);
              return { data: created, error: null };
            },
          }),
        }),
        then: (resolve: (v: unknown) => void) => resolve({ data: [...playbooks], error: null }),
      };
      return chain;
    }

    if (table === 'workbench_versions') {
      let eqPb = '';
      const chain: Record<string, unknown> = {
        select: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        eq: (col: string, val: unknown) => {
          if (col === 'playbook_id') eqPb = String(val);
          return chain;
        },
        single: async () => ({
          data: versions.find((v) => v['playbook_id'] === eqPb) ?? versions[0] ?? null,
          error: null,
        }),
        maybeSingle: async () => ({
          data: versions.find((v) => v['playbook_id'] === eqPb) ?? null,
          error: null,
        }),
        insert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              seq += 1;
              const created = {
                id: `66666666-6666-4666-8666-${String(seq).padStart(12, '0')}`,
                created_at: '2026-12-10T00:00:00Z',
                ...row,
              };
              versions.push(created);
              return { data: created, error: null };
            },
          }),
        }),
        then: (resolve: (v: unknown) => void) => resolve({ data: [...versions], error: null }),
      };
      return chain;
    }

    if (table === 'workbench_skills') {
      const chain: Record<string, unknown> = {
        select: () => chain,
        order: () => chain,
        eq: () => chain,
        neq: () => chain,
        is: () => chain,
        in: () => chain,
        limit: () => chain,
        then: (resolve: (v: unknown) => void) => resolve({ data: [...skills], error: null }),
      };
      return chain;
    }

      const empty: Record<string, unknown> = {
      select: () => empty,
      eq: () => empty,
      neq: () => empty,
      in: () => empty,
      is: () => empty,
      order: () => empty,
      limit: () => empty,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
    };
    return empty;
  };

  const rpc = async (name: string, args: Record<string, unknown>) => {
    if (name === 'apply_workbench_task') {
      const row = taskRows.find((t) => t.id === args['p_id']);
      if (!row) return { data: null, error: { message: 'task not found' } };
      if (row.revision !== args['p_revision']) return { data: null, error: { message: 'revision conflict' } };
      row.state = structuredClone(args['p_state'] as TaskState);
      row.revision += 1;
      row.updated_at = new Date(Date.parse(row.updated_at) + 1000).toISOString();
      return { data: row.revision, error: null };
    }
    return { data: null, error: null };
  };

  const db = { from, rpc } as never;
  return {
    db,
    caller: { db, userId: USER },
    getTasks: () => taskRows,
    getTask: (id: string) => taskRows.find((t) => t.id === id) ?? null,
    getChats: () => chatRows,
    setSkills: (next: { id: string; name: string }[]) => {
      skills = [...next];
    },
    getRawKb: () => kbShape.parse(kbRow['kb']),
  };
}

async function setupOnlineDevice(
  caller: { db: never; userId: string },
  name: string,
  hostname: string,
  agents: { id: string; label: string; supportsResume?: boolean }[] = [
    { id: 'agy-app', label: 'Antigravity App（可见会话）', supportsResume: true },
    { id: 'codex', label: 'Codex', supportsResume: false },
  ],
) {
  const reg = await registerBridgeDevice(caller, { name, role: 'dev' });
  const auth = { caller, deviceId: reg.device.id, deviceName: reg.device.name };
  await recordDeviceHeartbeat(auth, {
    platform: 'darwin-arm64',
    hostname,
    sidecarMode: true,
    defaultCwd: '/repo',
    recentDirs: [],
    agents: agents.map((a) => ({
      id: a.id,
      label: a.label,
      kind: 'agent' as const,
      available: true,
      status: 'available' as const,
      detail: 'ready',
      loginHint: '',
      version: '',
      supportsResume: Boolean(a.supportsResume),
    })),
  });
  return { device: reg.device, auth };
}

describe('Session Cascade & Governance Reuse — 10-boundary matrix', () => {
  it('Boundary 1: active governance task reuse (pure findActiveGovernanceTask + createAuditRepairTask reuse, delta refresh, working-lock protection, forceNew & scope separation)', async () => {
    const baseState = initialTask('治理');
    const tasks = [
      { id: 't-done', title: '工作台健康修复（预计 80→100 分）', updated_at: '2026-12-10T12:00:00Z', state: { ...baseState, status: 'done', playbookId: AUDIT_PB_ID } },
      { id: 't-canceled', title: '工作台健康修复（预计 80→100 分）', updated_at: '2026-12-10T12:00:00Z', state: { ...baseState, status: 'running', playbookId: AUDIT_PB_ID } },
      { id: 't-legacy', title: '工作台健康修复（预计 82→100 分）', updated_at: '2026-12-10T09:00:00Z', state: { ...baseState, status: 'confirming', playbookId: AUDIT_PB_ID } },
      { id: 't-kb', title: '工作台健康修复·知识库与偏好（88→94分）', updated_at: '2026-12-10T11:00:00Z', state: { ...baseState, status: 'running', playbookId: AUDIT_PB_ID } },
    ];
    const meta = {
      't-canceled': { workflowStatus: 'canceled', auditScope: 'all' },
      't-kb': { auditScope: 'knowledge' },
    };

    // Legacy title fallback matches 'all', skips done/canceled
    expect(findActiveGovernanceTask(tasks, meta, AUDIT_PB_ID, null)?.id).toBe('t-legacy');
    // Legacy task whose title was rewritten by AI understanding (e.g. "工作台四板块健康修复") still matches via input/SOP
    const renamedLegacy = [
      {
        id: 't-renamed-all',
        title: '工作台四板块健康修复',
        updated_at: '2026-12-10T15:10:00Z',
        state: {
          ...baseState,
          status: 'confirming',
          playbookId: AUDIT_PB_ID,
          input: '请严格按照工作台默认 SOP《工作台健康治理与提分》处理本次「全工作台四板块」低分自检问题',
        },
      },
      {
        id: 't-renamed-tasks',
        title: '工作台排期健康修复提分',
        updated_at: '2026-12-10T15:05:00Z',
        state: {
          ...baseState,
          status: 'confirming',
          playbookId: AUDIT_PB_ID,
          input: '请严格按照工作台默认 SOP《工作台健康治理与提分》处理本次「任务与执行」低分自检问题',
        },
      },
    ];
    expect(findActiveGovernanceTask(renamedLegacy, {}, AUDIT_PB_ID, null)?.id).toBe('t-renamed-all');
    expect(findActiveGovernanceTask(renamedLegacy, {}, AUDIT_PB_ID, 'tasks')?.id).toBe('t-renamed-tasks');
    expect(findActiveGovernanceTask(renamedLegacy, {}, AUDIT_PB_ID, 'knowledge')).toBeNull();
    // Different board scope resolves independently
    expect(findActiveGovernanceTask(tasks, meta, AUDIT_PB_ID, 'knowledge')?.id).toBe('t-kb');
    expect(findActiveGovernanceTask(tasks, meta, AUDIT_PB_ID, 'tasks')).toBeNull();

    // Integration: createAuditRepairTask creates once, records auditScope, then reuses cleanly
    const mock = makeStatefulMockDb({
      skills: [{ id: 'sk-1', name: '闲置能力 A' }],
    });

    const first = await createAuditRepairTask(mock.caller, { skipProgression: true });
    expect(first.reused).toBe(false);
    expect(mock.getTasks()).toHaveLength(1);
    expect(mock.getRawKb().taskMeta[first.taskId]?.auditScope).toBe(auditScopeKey(null));

    // Second click with identical score reuses task without duplicating card or adding identical supplement
    const second = await createAuditRepairTask(mock.caller, { skipProgression: true });
    expect(second.reused).toBe(true);
    expect(second.taskId).toBe(first.taskId);
    expect(mock.getTasks()).toHaveLength(1);
    expect(upgradeState(mock.getTask(first.taskId)!.state).answer).toBeNull();

    // Score/issue count changes while task is idle -> appends concise delta refresh note via pure engine transition
    mock.setSkills([
      { id: 'sk-1', name: '闲置能力 A' },
      { id: 'sk-2', name: '闲置能力 B' },
    ]);
    const third = await createAuditRepairTask(mock.caller, { skipProgression: true });
    expect(third.reused).toBe(true);
    expect(third.taskId).toBe(first.taskId);
    const afterDelta = upgradeState(mock.getTask(first.taskId)!.state);
    expect(afterDelta.answer).toContain('最新自检复核：当前 96 分 → 预计 100 分，待处理 2 项');

    // When state.working is active -> reuses without colliding or mutating state
    const revBeforeWorking = mock.getTask(first.taskId)!.revision;
    mock.getTask(first.taskId)!.state = { ...afterDelta, working: 'understand' };
    mock.setSkills([
      { id: 'sk-1', name: '闲置能力 A' },
      { id: 'sk-2', name: '闲置能力 B' },
      { id: 'sk-3', name: '闲置能力 C' },
    ]);
    const whileWorking = await createAuditRepairTask(mock.caller, { skipProgression: true });
    expect(whileWorking.reused).toBe(true);
    expect(whileWorking.taskId).toBe(first.taskId);
    expect(mock.getTask(first.taskId)!.revision).toBe(revBeforeWorking);

    // Different board scope ('skill') creates a separate scoped governance task
    const skillScoped = await createAuditRepairTask(mock.caller, { board: 'skill', skipProgression: true });
    expect(skillScoped.reused).toBe(false);
    expect(skillScoped.taskId).not.toBe(first.taskId);
    expect(mock.getRawKb().taskMeta[skillScoped.taskId]?.auditScope).toBe('skill');

    // forceNew: true bypasses active reuse and creates a fresh task card
    const forced = await createAuditRepairTask(mock.caller, { forceNew: true, skipProgression: true });
    expect(forced.reused).toBe(false);
    expect(forced.taskId).not.toBe(first.taskId);
  });

  it('Boundary 2: re-entry while active returns exact existing job (zero duplicates across understand, step & revise)', async () => {
    const step1 = makeWorkStep('s1', '写初稿');
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '幂等重入任务',
          project: '测试',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('幂等重入任务'),
          updated_at: '2026-12-10T10:00:00Z',
        },
        {
          id: TASK_2,
          owner_id: USER,
          title: '步骤重入任务',
          project: '测试',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeRunningTask('步骤重入任务', [step1]),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const { device, auth } = await setupOnlineDevice(mock.caller, 'Mac-Primary', 'mac-1');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // Understand re-entry
    const u1 = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_1, revision: 1 });
    const u2 = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_1, revision: 1 });
    expect(u2.job.id).toBe(u1.job.id);
    expect((await getPublicBridgeState(mock.caller)).jobs.filter((j) => j.kind === 'task_understand')).toHaveLength(1);

    // Step re-entry while queued AND after claimed (state.working === 's1')
    const s1 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_2,
      revision: 1,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    const s2 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_2,
      revision: 1,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    expect(s2.job.id).toBe(s1.job.id);

    await claimNextJobForDevice(auth); // claims u1
    await claimNextJobForDevice(auth); // claims s1 -> bumps TASK_2 revision to 2 and sets state.working = 's1'
    const revClaimed = mock.getTask(TASK_2)!.revision;
    const s3 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_2,
      revision: revClaimed,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    expect(s3.job.id).toBe(s1.job.id);
    expect((await getPublicBridgeState(mock.caller)).jobs.filter((j) => j.kind === 'task_step')).toHaveLength(1);

    // Settle step so we can test revise re-entry idempotency
    await reportBridgeProgress(auth, { jobId: s1.job.id, conversationId: 'conv-step-222', deliveryMode: 'mcp_async' });
    await agentSubmitStepOutput(mock.caller, {
      taskId: TASK_2,
      revision: revClaimed,
      stepId: 's1',
      title: '初稿产出',
      summary: '初稿',
      items: [{ title: '稿件卡 1', body: '初版正文' }],
      agentName: 'Antigravity',
    });

    const chatsBeforeRevise = mock.getChats().length;
    const r1 = await dispatchTaskReviseToDevice(mock.caller, {
      taskId: TASK_2,
      stepId: 's1',
      itemIndex: 0,
      instruction: '改短一点',
    });
    const r2 = await dispatchTaskReviseToDevice(mock.caller, {
      taskId: TASK_2,
      stepId: 's1',
      itemIndex: 0,
      instruction: '改短一点',
    });
    expect(r2.job.id).toBe(r1.job.id);
    expect(mock.getChats().length).toBe(chatsBeforeRevise + 1);
  });

  it('Boundary 3: continuous same-task lifecycle (understand -> step 1 -> step 2 -> revise -> default task chat + auto-activate) reuses persistent kb.sessionAnchors EVEN AFTER bridge.jobs is completely flushed', async () => {
    const step1 = makeWorkStep('s1', '整理大纲');
    const step2 = makeWorkStep('s2', '撰写正文');
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '长链路续用任务',
          project: '内容',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('长链路续用任务'),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const { device, auth } = await setupOnlineDevice(mock.caller, 'Mac-Main', 'mac-main');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // 1. Understand establishes persistent primary anchor 'conv-life-001'
    const uJob = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_1, revision: 1 });
    expect(uJob.job.sessionMode).toBe('new_task_session');
    expect(uJob.job.sessionAnchorKey).toBe(taskAnchorKey(TASK_1, device.id, 'agy-app'));
    await claimNextJobForDevice(auth);
    await reportBridgeProgress(auth, {
      jobId: uJob.job.id,
      conversationId: 'conv-life-001',
      deliveryMode: 'mcp_async',
    });
    await agentSubmitUnderstanding(mock.caller, {
      taskId: TASK_1,
      revision: mock.getTask(TASK_1)!.revision,
      title: '长链路续用任务',
      goal: '测试全链路复用',
      known: ['已有资料'],
      deliverables: ['成稿'],
      steps: [step1, step2],
    });

    // Completely flush bridge.jobs!
    await clearFinishedBridgeJobs(mock.caller);
    expect((await getPublicBridgeState(mock.caller)).jobs).toHaveLength(0);
    const kbAfterFlush = await readKb(mock.db);
    expect(kbAfterFlush.sessionAnchors.find((a) => a.conversationId === 'conv-life-001')?.kind).toBe('task_primary');

    // Adopt SOP + start + tick to step 1
    const tRow = mock.getTask(TASK_1)!;
    const adopted: TaskState = {
      ...upgradeState(tRow.state),
      playbookId: SOP_ID,
      sopDirty: false,
      sopSource: 'own',
      steps: [
        { ...step1, status: 'todo' },
        { ...step2, status: 'todo' },
      ],
    };
    tRow.state = applyAction(applyAction(adopted, { type: 'start' }), { type: 'tick' });
    tRow.revision += 1;

    // 2. Step 1 resumes 'conv-life-001' solely from kb.sessionAnchors (bridge.jobs was empty!)
    const jStep1 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: tRow.revision,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    expect(jStep1.job.sessionMode).toBe('reuse_anchor');
    expect(jStep1.job.resumeConversationId).toBe('conv-life-001');
    await claimNextJobForDevice(auth);
    await agentSubmitStepOutput(mock.caller, {
      taskId: TASK_1,
      revision: mock.getTask(TASK_1)!.revision,
      stepId: 's1',
      title: '大纲完成',
      summary: '已完成',
      items: [{ title: '大纲卡', body: '大纲正文' }],
      agentName: 'Antigravity',
    });

    // Confirm step 1 -> tick to step 2 -> flush bridge.jobs AGAIN!
    tRow.state = applyAction(applyAction(upgradeState(tRow.state), { type: 'resolve', id: 'confirm-s1', option: 'confirm' }), { type: 'tick' });
    tRow.revision += 1;
    await clearFinishedBridgeJobs(mock.caller);
    expect((await getPublicBridgeState(mock.caller)).jobs).toHaveLength(0);

    // 3. Step 2 STILL resumes 'conv-life-001'
    const jStep2 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: tRow.revision,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    expect(jStep2.job.sessionMode).toBe('reuse_anchor');
    expect(jStep2.job.resumeConversationId).toBe('conv-life-001');
    await claimNextJobForDevice(auth);
    await agentSubmitStepOutput(mock.caller, {
      taskId: TASK_1,
      revision: mock.getTask(TASK_1)!.revision,
      stepId: 's2',
      title: '正文完成',
      summary: '初版正文',
      items: [{ title: '正文卡', body: '初版内容' }],
      agentName: 'Antigravity',
    });
    await clearFinishedBridgeJobs(mock.caller);

    // 4. Revise STILL resumes 'conv-life-001'
    const jRev = await dispatchTaskReviseToDevice(mock.caller, {
      taskId: TASK_1,
      stepId: 's2',
      itemIndex: 0,
      instruction: '加一个真实案例',
    });
    expect(jRev.job.sessionMode).toBe('reuse_anchor');
    expect(jRev.job.resumeConversationId).toBe('conv-life-001');
    await cancelBridgeJob(mock.caller, jRev.job.id);
    await clearFinishedBridgeJobs(mock.caller);

    // 5. Default task right-side chat STILL resumes 'conv-life-001'
    const jChat = await dispatchChatTurnToDevice(mock.caller, {
      surface: 'tasks',
      scope: `task:${TASK_1}`,
      taskId: TASK_1,
      message: '把开头再改利落些',
    });
    expect(jChat.job.sessionMode).toBe('reuse_anchor');
    expect(jChat.job.resumeConversationId).toBe('conv-life-001');
    expect(jChat.job.sessionAnchorKey).toBe(taskAnchorKey(TASK_1, device.id, 'agy-app'));
  });

  it('Boundary 4: concurrent dispatch before conversationId lands blocks spawning a second blank session (waitForPendingConvJob)', async () => {
    const step1 = makeWorkStep('s1', '步骤一');
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '并发保护任务',
          project: '研发',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('并发保护任务'),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const { device } = await setupOnlineDevice(mock.caller, 'Mac-A', 'mac-a');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // First job queued with empty conversationId (not yet launched/reported by daemon)
    const uJob = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_1, revision: 1 });
    expect(uJob.job.conversationId).toBe('');

    // Pure decision check for concurrent task_step
    const cascade = resolveSessionCascade({
      intent: 'task_step',
      taskId: TASK_1,
      stepId: 's1',
      deviceId: device.id,
      agentId: 'agy-app',
      anchors: [],
      jobs: [uJob.job],
    });
    expect(cascade.waitForPendingConvJob?.id).toBe(uJob.job.id);

    // Server dispatch for a step on the same task while understand still has no conversationId -> blocked cleanly
    mock.getTask(TASK_1)!.state = makeRunningTask('并发保护任务', [step1]);
    await expect(
      dispatchTaskStepToDevice(mock.caller, {
        taskId: TASK_1,
        revision: 1,
        deviceId: device.id,
        agentId: 'agy-app',
      }),
    ).rejects.toThrow('同任务的首条会话正在启动中');
  });

  it('Boundary 5: switching device or agent forks isolated task_runtime_fork while preserving original task_primary anchor', async () => {
    const step1 = makeWorkStep('s1', '写稿');
    const step2 = makeWorkStep('s2', '跨机校对');
    const step3 = makeWorkStep('s3', '回到主机收尾');
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '跨设备切换任务',
          project: '研发',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeRunningTask('跨设备切换任务', [step1, step2, step3]),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const devA = await setupOnlineDevice(mock.caller, 'Mac-A', 'mac-a');
    const devB = await setupOnlineDevice(mock.caller, 'Win-B', 'win-b');

    // Step 1 on Dev A + agy-app -> task_primary
    const j1 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: 1,
      deviceId: devA.device.id,
      agentId: 'agy-app',
    });
    await claimNextJobForDevice(devA.auth);
    await reportBridgeProgress(devA.auth, { jobId: j1.job.id, conversationId: 'conv-devA-primary', deliveryMode: 'mcp_async' });
    await agentSubmitStepOutput(mock.caller, {
      taskId: TASK_1,
      revision: mock.getTask(TASK_1)!.revision,
      stepId: 's1',
      title: 's1',
      summary: 'ok',
      items: [{ title: 'k1', body: 'b1' }],
      agentName: 'Mac-A',
    });

    // Advance to Step 2 and switch to Dev B + agy-app -> fork_runtime
    const tRow = mock.getTask(TASK_1)!;
    tRow.state = applyAction(applyAction(upgradeState(tRow.state), { type: 'resolve', id: 'confirm-s1', option: 'confirm' }), { type: 'tick' });
    tRow.revision += 1;

    const j2 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: tRow.revision,
      deviceId: devB.device.id,
      agentId: 'agy-app',
    });
    expect(j2.job.sessionMode).toBe('fork_runtime');
    expect(j2.job.resumeConversationId).toBe('');
    expect(j2.job.parentConversationId).toBe('conv-devA-primary');

    await claimNextJobForDevice(devB.auth);
    await reportBridgeProgress(devB.auth, { jobId: j2.job.id, conversationId: 'conv-devB-fork', deliveryMode: 'mcp_async' });
    await agentSubmitStepOutput(mock.caller, {
      taskId: TASK_1,
      revision: mock.getTask(TASK_1)!.revision,
      stepId: 's2',
      title: 's2',
      summary: 'ok',
      items: [{ title: 'k2', body: 'b2' }],
      agentName: 'Win-B',
    });

    // Both anchors are active with distinct kinds and lineage
    const anchors = (await readKb(mock.db)).sessionAnchors;
    expect(anchors.find((a) => a.conversationId === 'conv-devA-primary')).toMatchObject({
      kind: 'task_primary',
      status: 'active',
    });
    expect(anchors.find((a) => a.conversationId === 'conv-devB-fork')).toMatchObject({
      kind: 'task_runtime_fork',
      status: 'active',
      parentConversationId: 'conv-devA-primary',
    });

    // Switch BACK to Dev A + agy-app on Step 3 -> still resumes 'conv-devA-primary'!
    tRow.state = applyAction(applyAction(upgradeState(tRow.state), { type: 'resolve', id: 'confirm-s2', option: 'confirm' }), { type: 'tick' });
    tRow.revision += 1;
    await clearFinishedBridgeJobs(mock.caller);

    const j3 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: tRow.revision,
      deviceId: devA.device.id,
      agentId: 'agy-app',
    });
    expect(j3.job.sessionMode).toBe('reuse_anchor');
    expect(j3.job.resumeConversationId).toBe('conv-devA-primary');
  });

  it('Boundary 6: task right-side explicit 新对话 creates isolated fork_side_chat without hijacking task_primary, and follow-ups reuse the side chat anchor', async () => {
    const step1 = makeWorkStep('s1', '起草');
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '旁路对话隔离任务',
          project: '运营',
          priority: 'medium',
          horizon: 'short',
          revision: 1,
          state: makeRunningTask('旁路对话隔离任务', [step1]),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const { device, auth } = await setupOnlineDevice(mock.caller, 'Mac-Side', 'mac-side');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // Establish task primary anchor
    const jStep = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: 1,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    await claimNextJobForDevice(auth);
    await reportBridgeProgress(auth, { jobId: jStep.job.id, conversationId: 'conv-task-primary-6', deliveryMode: 'mcp_async' });
    await agentSubmitStepOutput(mock.caller, {
      taskId: TASK_1,
      revision: mock.getTask(TASK_1)!.revision,
      stepId: 's1',
      title: '产出',
      summary: 'ok',
      items: [{ title: '卡片', body: '正文' }],
      agentName: 'Mac-Side',
    });

    // Explicit「新对话」on task right-side chat -> fork_side_chat
    const side1 = await dispatchChatTurnToDevice(mock.caller, {
      surface: 'tasks',
      scope: `task:${TASK_1}`,
      taskId: TASK_1,
      sessionId: '__new__',
      isExplicitNewChat: true,
      message: '我想顺便探讨一个独立备选角度',
    });
    expect(side1.job.sessionMode).toBe('fork_side_chat');
    expect(side1.job.resumeConversationId).toBe('');
    expect(side1.job.parentConversationId).toBe('conv-task-primary-6');
    expect(side1.job.sessionAnchorKey).toBe(chatAnchorKey(`task:${TASK_1}`, side1.sessionId, device.id, 'agy-app'));

    await claimNextJobForDevice(auth);
    await reportBridgeProgress(auth, { jobId: side1.job.id, conversationId: 'conv-side-isolated-6', deliveryMode: 'mcp_async' });
    await postWorkbenchReply(mock.caller, {
      jobId: side1.job.id,
      reply: '好的，这里单独展开备选角度。',
      kind: 'opinion',
      suggestions: [],
      layout: [],
      kbCategories: [],
    });

    // task_primary MUST stay untouched; side chat saved as task_side_chat
    const anchors = (await readKb(mock.db)).sessionAnchors;
    expect(anchors.find((a) => a.key === taskAnchorKey(TASK_1, device.id, 'agy-app'))?.conversationId).toBe(
      'conv-task-primary-6',
    );
    expect(anchors.find((a) => a.key === side1.job.sessionAnchorKey)).toMatchObject({
      kind: 'task_side_chat',
      conversationId: 'conv-side-isolated-6',
      parentConversationId: 'conv-task-primary-6',
    });

    // Follow-up in the side chat reuses 'conv-side-isolated-6' (NOT primary!)
    await clearFinishedBridgeJobs(mock.caller);
    const side2 = await dispatchChatTurnToDevice(mock.caller, {
      surface: 'tasks',
      scope: `task:${TASK_1}`,
      taskId: TASK_1,
      sessionId: side1.sessionId,
      message: '继续展开第二个点',
    });
    expect(side2.job.sessionMode).toBe('reuse_anchor');
    expect(side2.job.resumeConversationId).toBe('conv-side-isolated-6');
  });

  it('Boundary 7: L1 parent -> L2 child fan-out isolates each L2 session with parentTaskId + parentConversationId lineage', async () => {
    const mock = makeStatefulMockDb({
      initialKb: {
        taskMeta: {
          [TASK_L2_A]: { parentId: TASK_L1 },
          [TASK_L2_B]: { parentId: TASK_L1 },
        },
      },
      tasks: [
        {
          id: TASK_L1,
          owner_id: USER,
          title: 'L1 直播发售母任务',
          project: '发售',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('L1 直播发售母任务'),
          updated_at: '2026-12-10T08:00:00Z',
        },
        {
          id: TASK_L2_A,
          owner_id: USER,
          title: 'L2 子任务 A（海报）',
          project: '发售',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('L2 子任务 A（海报）'),
          updated_at: '2026-12-10T09:00:00Z',
        },
        {
          id: TASK_L2_B,
          owner_id: USER,
          title: 'L2 子任务 B（朋友圈）',
          project: '发售',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('L2 子任务 B（朋友圈）'),
          updated_at: '2026-12-10T09:05:00Z',
        },
      ],
    });
    const { device, auth } = await setupOnlineDevice(mock.caller, 'Mac-L1L2', 'mac-l1l2');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // Establish L1 parent session
    const parentJob = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_L1, revision: 1 });
    await claimNextJobForDevice(auth);
    await reportBridgeProgress(auth, { jobId: parentJob.job.id, conversationId: 'conv-l1-mother', deliveryMode: 'mcp_async' });

    // Dispatch both L2 children
    const childJobA = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_L2_A, revision: 1 });
    const childJobB = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_L2_B, revision: 1 });

    expect(childJobA.job.sessionMode).toBe('new_task_session');
    expect(childJobA.job.resumeConversationId).toBe('');
    expect(childJobA.job.parentConversationId).toBe('conv-l1-mother');
    expect(childJobB.job.sessionMode).toBe('new_task_session');
    expect(childJobB.job.resumeConversationId).toBe('');
    expect(childJobB.job.parentConversationId).toBe('conv-l1-mother');
    expect(childJobA.job.sessionAnchorKey).not.toBe(childJobB.job.sessionAnchorKey);

    await claimNextJobForDevice(auth); // child A
    await reportBridgeProgress(auth, { jobId: childJobA.job.id, conversationId: 'conv-l2-child-a', deliveryMode: 'mcp_async' });
    const anchors = (await readKb(mock.db)).sessionAnchors;
    expect(anchors.find((a) => a.conversationId === 'conv-l2-child-a')).toMatchObject({
      taskId: TASK_L2_A,
      parentTaskId: TASK_L1,
      parentConversationId: 'conv-l1-mother',
    });
  });

  it('Boundary 8: completed old task vs new periodic task starts fresh new_task_session without polluting or reusing old conversation', async () => {
    const doneState: TaskState = { ...initialTask('上周复盘'), status: 'done' };
    const mock = makeStatefulMockDb({
      initialKb: {
        sessionAnchors: [
          {
            key: taskAnchorKey(TASK_1, '22222222-2222-4222-8222-222222222208', 'agy-app'),
            kind: 'task_primary',
            taskId: TASK_1,
            scope: '',
            chatSessionId: '',
            deviceId: '22222222-2222-4222-8222-222222222208',
            agentId: 'agy-app',
            conversationId: 'conv-last-week-done',
            parentConversationId: '',
            parentTaskId: '',
            status: 'active',
            reason: '',
            createdAt: '2026-12-03T10:00:00Z',
            lastUsedAt: '2026-12-03T12:00:00Z',
          },
        ],
      },
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '上周复盘',
          project: '复盘',
          priority: 'medium',
          horizon: 'short',
          revision: 5,
          state: doneState,
          updated_at: '2026-12-03T12:00:00Z',
        },
        {
          id: TASK_2,
          owner_id: USER,
          title: '本周复盘',
          project: '复盘',
          priority: 'medium',
          horizon: 'short',
          revision: 1,
          state: makeConfirmingTask('本周复盘'),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const { device } = await setupOnlineDevice(mock.caller, 'Mac-Period', 'mac-period');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    const freshJob = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_2, revision: 1 });
    expect(freshJob.job.sessionMode).toBe('new_task_session');
    expect(freshJob.job.resumeConversationId).toBe('');
    expect(freshJob.job.parentConversationId).toBe('');
  });

  it('Boundary 9: cancel/timeout retry reuses anchor; forceFreshSession triggers rotate_explicit (superseded); dead session in adapters.mjs triggers rotate_broken with lineage', async () => {
    const step1 = makeWorkStep('s1', '长步骤');
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '重试与轮换任务',
          project: '研发',
          priority: 'high',
          horizon: 'short',
          revision: 1,
          state: makeRunningTask('重试与轮换任务', [step1]),
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const { device, auth } = await setupOnlineDevice(mock.caller, 'Mac-Retry', 'mac-retry');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // 9a. Dispatch -> claim -> report conv-v1 -> timeout reap -> retry reuses conv-v1!
    const j1 = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: 1,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    await claimNextJobForDevice(auth);
    await reportBridgeProgress(auth, { jobId: j1.job.id, conversationId: 'conv-v1-stable', deliveryMode: 'mcp_async' });

    // Simulate 30m stale timeout reap
    const reaped = await reapStaleBridgeJobs(mock.caller, Date.now() + BRIDGE_MCP_ASYNC_TIMEOUT_MS + 5000);
    expect(reaped).toBe(1);

    // Resume paused task and retry -> defaults to reuse_anchor('conv-v1-stable')
    const tRow = mock.getTask(TASK_1)!;
    tRow.state = applyAction(upgradeState(tRow.state), { type: 'resume' });
    tRow.revision += 1;

    const jRetry = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: tRow.revision,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    expect(jRetry.job.sessionMode).toBe('reuse_anchor');
    expect(jRetry.job.resumeConversationId).toBe('conv-v1-stable');

    // Cancel and retry with forceFreshSession: true -> rotate_explicit & marks conv-v1-stable as 'superseded'
    await cancelBridgeJob(mock.caller, jRetry.job.id);
    tRow.state = applyAction(upgradeState(tRow.state), { type: 'resume' });
    tRow.revision += 1;

    const jExplicit = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_1,
      revision: tRow.revision,
      deviceId: device.id,
      agentId: 'agy-app',
      forceFreshSession: true,
    });
    expect(jExplicit.job.sessionMode).toBe('rotate_explicit');
    expect(jExplicit.job.resumeConversationId).toBe('');
    expect(jExplicit.job.parentConversationId).toBe('conv-v1-stable');
    expect((await readKb(mock.db)).sessionAnchors.find((a) => a.conversationId === 'conv-v1-stable')?.status).toBe(
      'superseded',
    );

    // 9b. Simulate broken session via adapters.mjs (runAgyAppSidecar falls back & emits rotatedFromConversationId)
    await claimNextJobForDevice(auth);
    const deadConv = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const freshConv = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await reportBridgeProgress(auth, { jobId: jExplicit.job.id, conversationId: deadConv, deliveryMode: 'mcp_async' });

    const adaptersUrl = pathToFileURL(path.resolve(process.cwd(), 'scripts/bridge/adapters.mjs')).href;
    const adaptersMod = (await import(/* @vite-ignore */ adaptersUrl)) as {
      runAgyAppSidecar: (opts: {
        exe: string;
        job: Record<string, unknown>;
        prompt: string;
        onLog: (m: string) => void;
      }) => Promise<{ mcpAsync?: boolean; conversationId?: string; rotatedFromConversationId?: string; progress?: string }>;
    };
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'xiansuo-cascade-test-'));
    const prevAllowed = process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'];
    try {
      const stubExe = path.join(tmpDir, 'agentapi');
      writeFileSync(
        stubExe,
        `#!${process.execPath}
if (process.argv[2] === 'send-message') {
  console.error('conversation not found');
  process.exit(1);
}
console.log(JSON.stringify({ response: { conversationId: '${freshConv}' } }));
`,
        'utf8',
      );
      chmodSync(stubExe, 0o755);
      process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'] = `${os.homedir()}${path.delimiter}${tmpDir}`;

      const sidecarRes = await adaptersMod.runAgyAppSidecar({
        exe: stubExe,
        job: {
          id: jExplicit.job.id,
          kind: 'task_step',
          taskId: TASK_1,
          stepTitle: '长步骤',
          resumeConversationId: deadConv,
          model: DEFAULT_PRIMARY_ENGINE_MODEL,
          cwd: tmpDir,
        },
        prompt: '继续执行',
        onLog: () => undefined,
      });
      expect(sidecarRes.mcpAsync).toBe(true);
      expect(sidecarRes.conversationId).toBe(freshConv);
      expect(sidecarRes.rotatedFromConversationId).toBe(deadConv);

      // Report rotated progress back to server -> deadConv marked 'broken', freshConv active with parentConversationId: deadConv
      await reportBridgeProgress(auth, {
        jobId: jExplicit.job.id,
        conversationId: sidecarRes.conversationId,
        rotatedFromConversationId: sidecarRes.rotatedFromConversationId,
        deliveryMode: 'mcp_async',
      });
      const kbAfterRotate = await readKb(mock.db);
      expect(kbAfterRotate.sessionAnchors.find((a) => a.conversationId === deadConv)?.status).toBe('broken');
      expect(kbAfterRotate.sessionAnchors.find((a) => a.conversationId === freshConv)).toMatchObject({
        status: 'active',
        parentConversationId: deadConv,
      });
      const updatedJob = kbAfterRotate.bridge.jobs.find((j) => j.id === jExplicit.job.id);
      expect(updatedJob?.sessionMode).toBe('rotate_broken');
      expect(updatedJob?.parentConversationId).toBe(deadConv);
      expect(updatedJob?.conversationId).toBe(freshConv);
    } finally {
      if (prevAllowed === undefined) delete process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'];
      else process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'] = prevAllowed;
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // Pure check: when only a broken anchor exists for a key, resolveSessionCascade returns rotate_broken
    const brokenOnly = markSessionAnchorStatus(
      [
        {
          key: taskAnchorKey(TASK_2, device.id, 'agy-app'),
          kind: 'task_primary',
          taskId: TASK_2,
          scope: '',
          chatSessionId: '',
          deviceId: device.id,
          agentId: 'agy-app',
          conversationId: 'conv-dead-only',
          parentConversationId: '',
          parentTaskId: '',
          status: 'active',
          reason: '',
          createdAt: '2026-12-10T10:00:00Z',
          lastUsedAt: '2026-12-10T10:00:00Z',
        },
      ],
      'conv-dead-only',
      'broken',
    );
    const brokenDec = resolveSessionCascade({
      intent: 'task_step',
      taskId: TASK_2,
      stepId: 's1',
      deviceId: device.id,
      agentId: 'agy-app',
      anchors: brokenOnly,
      jobs: [],
    });
    expect(brokenDec.mode).toBe('rotate_broken');
    expect(brokenDec.parentConversationId).toBe('conv-dead-only');
    expect(brokenDec.resumeConversationId).toBe('');
  });

  it('Boundary 10: non-task board chat reuses persistent anchor across bridge.jobs flushes, cross-board handoff preserves originConversationId lineage, and auto-activation uses sessionAnchors', async () => {
    const dueStep = makeWorkStep('s1', '自动采集');
    const nowMs = new Date(2026, 11, 10, 9, 5).getTime();
    const mock = makeStatefulMockDb({
      tasks: [
        {
          id: TASK_1,
          owner_id: USER,
          title: '定时巡检任务',
          project: '运营',
          priority: 'medium',
          horizon: 'short',
          revision: 1,
          state: makeRunningTask('定时巡检任务', [dueStep]),
          updated_at: '2026-12-10T08:00:00Z',
        },
      ],
    });
    const { device, auth } = await setupOnlineDevice(mock.caller, 'Mac-Board', 'mac-board');
    await updatePrimaryEngine(mock.caller, {
      mode: 'device',
      deviceId: device.id,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });

    // 10a. SOP board chat turn 1 -> postWorkbenchReply -> flush bridge.jobs -> turn 2 reuses persistent board anchor!
    const sop1 = await dispatchChatTurnToDevice(mock.caller, {
      surface: 'sop',
      scope: 'sop',
      message: '帮我梳理想象中的短视频 SOP',
    });
    expect(sop1.job.sessionMode).toBe('new_board_session');
    await claimNextJobForDevice(auth);
    await reportBridgeProgress(auth, { jobId: sop1.job.id, conversationId: 'conv-sop-board-10', deliveryMode: 'mcp_async' });
    await postWorkbenchReply(mock.caller, {
      jobId: sop1.job.id,
      reply: '建议分成选题、写稿、复核三步。',
      kind: 'opinion',
      suggestions: [],
      layout: [],
      kbCategories: [],
    });
    await clearFinishedBridgeJobs(mock.caller);
    expect((await getPublicBridgeState(mock.caller)).jobs).toHaveLength(0);

    const sop2 = await dispatchChatTurnToDevice(mock.caller, {
      surface: 'sop',
      scope: 'sop',
      sessionId: sop1.sessionId,
      message: '第二步细化一下',
    });
    expect(sop2.job.sessionMode).toBe('reuse_anchor');
    expect(sop2.job.resumeConversationId).toBe('conv-sop-board-10');
    await cancelBridgeJob(mock.caller, sop2.job.id);

    // 10b. Cross-board handoff to knowledge board carrying originConversationId
    const kbHandoff = await dispatchChatTurnToDevice(mock.caller, {
      surface: 'knowledge',
      scope: 'knowledge',
      message: '承接 SOP 讨论，整理对应的知识库目录',
      originConversationId: 'conv-sop-board-10',
    });
    expect(kbHandoff.job.sessionMode).toBe('new_board_session');
    expect(kbHandoff.job.resumeConversationId).toBe('');
    expect(kbHandoff.job.parentConversationId).toBe('conv-sop-board-10');
    expect(kbHandoff.job.sessionReason).toContain('跨板块流转');

    await claimNextJobForDevice(auth);
    await completeBridgeJob(auth, {
      jobId: kbHandoff.job.id,
      conversationId: 'conv-kb-handoff-10',
      summary: '整理完毕',
      items: [{ title: '回复', body: '已按 SOP 建议整理知识库分类。' }],
      questions: [],
      artifacts: [],
      chatReply: { reply: '已按 SOP 建议整理知识库分类。' },
    });
    const kbFinal = await readKb(mock.db);
    expect(kbFinal.sessionAnchors.find((a) => a.conversationId === 'conv-kb-handoff-10')).toMatchObject({
      kind: 'board_chat',
      scope: 'knowledge',
      parentConversationId: 'conv-sop-board-10',
    });

    // 10c. Auto-activation scan reuses persistent sessionAnchors even when bridge.jobs is cleared
    await clearFinishedBridgeJobs(mock.caller);
    // Seed a persistent task_primary anchor + due autoActivate schedule for TASK_1
    const rawKb = await readKb(mock.db);
    await (mock.db as { from: (t: string) => { upsert: (v: Record<string, unknown>) => Promise<unknown> } })
      .from('workbench_settings')
      .upsert({
        owner_id: USER,
        kb: {
          ...rawKb,
          taskMeta: {
            ...rawKb.taskMeta,
            [TASK_1]: {
              startAt: '2026-12-10T09:00',
              autoActivate: { enabled: true, missedPolicy: 'run_within_30m', deviceId: device.id },
            },
          },
          sessionAnchors: [
            {
              key: taskAnchorKey(TASK_1, device.id, 'agy-app'),
              kind: 'task_primary',
              taskId: TASK_1,
              scope: '',
              chatSessionId: '',
              deviceId: device.id,
              agentId: 'agy-app',
              conversationId: 'conv-auto-anchored-10',
              parentConversationId: '',
              parentTaskId: '',
              status: 'active',
              reason: '',
              createdAt: '2026-12-10T07:00:00Z',
              lastUsedAt: '2026-12-10T08:00:00Z',
            },
            ...rawKb.sessionAnchors,
          ],
        },
      });

    const scanRes = await scanAndDispatchDueTasks(mock.db, USER, device.id, nowMs, { force: true });
    expect(scanRes.dispatched).toHaveLength(1);
    expect(scanRes.dispatched[0]?.sessionMode).toBe('reuse_anchor');
    expect(scanRes.dispatched[0]?.resumeConversationId).toBe('conv-auto-anchored-10');
  });
});
