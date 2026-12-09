import { describe, expect, it } from 'vitest';
import {
  planWorkspaceBundleImport,
  playbookStepsFingerprint,
  workspaceBundleSchema,
  type ExistingWorkspaceState,
  type WorkspaceBundle,
} from '@/lib/workspace-bundle';
import {
  applyWorkspaceBundleImport,
  computeWorkspaceWatermark,
  exportWorkspaceBundle,
  previewWorkspaceBundleImport,
} from '@/lib/workspace-bundle.server';
import { initialTask } from '@/lib/workbench-engine';

const STEP_A = {
  id: 's1',
  title: '步骤一',
  detail: '原版做法',
  kind: 'work' as const,
  requiresConfirmation: false,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '',
  outputPath: '',
  skill: null,
};

const STEP_B = { ...STEP_A, id: 's2', title: '步骤二', detail: '新增步骤' };
const STEP_ALT = { ...STEP_A, detail: '另一端改写的同版本号做法' };

function emptyExisting(): ExistingWorkspaceState {
  return {
    folders: [],
    materials: [],
    trashedMaterials: [],
    playbooks: [],
    skills: [],
    memories: [],
    tasks: [],
    results: [],
    conflicts: [],
    conflictMutedPairs: [],
    dupOk: [],
    taskMeta: {},
    tombstones: [],
  };
}

function emptyBundle(overrides: Record<string, unknown> = {}): WorkspaceBundle {
  return workspaceBundleSchema.parse({
    version: 1,
    exportedAt: '2026-12-09T10:00:00Z',
    sourceEdition: 'local',
    folders: [],
    materials: [],
    trashedMaterials: [],
    playbooks: [],
    skills: [],
    memories: [],
    tasks: [],
    results: [],
    conflicts: [],
    conflictMutedPairs: [],
    dupOk: [],
    taskMeta: {},
    tombstones: [],
    ...overrides,
  });
}

function createConvergeInMemoryCaller() {
  const tables: Record<string, Record<string, unknown>[]> = {
    workbench_materials: [],
    workbench_playbooks: [],
    workbench_versions: [],
    workbench_skills: [],
    workbench_memories: [],
    workbench_tasks: [],
    workbench_results: [],
    workbench_settings: [
      {
        owner_id: 'u1',
        updated_at: '2026-12-09T08:00:00Z',
        kb: { folders: [], conflicts: [], conflictMutedPairs: [], dupOk: [], taskMeta: {}, syncTombstones: [] },
      },
    ],
  };
  let seq = 1;
  const nextId = () => `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

  function buildQuery(table: string) {
    let op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    let payload: unknown = null;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];

    const run = () => {
      const store = tables[table] ?? [];
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const rec = item as Record<string, unknown>;
          const row = {
            id: typeof rec['id'] === 'string' && rec['id'] ? rec['id'] : nextId(),
            created_at: '2026-12-09T09:00:00Z',
            updated_at: '2026-12-09T09:00:00Z',
            deleted_at: null,
            proposed_category: null,
            confirmed_at: null,
            enabled: true,
            revision: 0,
            path: '',
            source: '',
            alias: '',
            real_name: '',
            ...rec,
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
      if (op === 'delete') {
        const kept: Record<string, unknown>[] = [];
        const removed: Record<string, unknown>[] = [];
        for (const r of store) {
          if (filters.every((fn) => fn(r))) removed.push(r);
          else kept.push(r);
        }
        tables[table] = kept;
        if (table === 'workbench_playbooks' && removed.length) {
          const rmIds = new Set(removed.map((r) => r['id']));
          tables['workbench_versions'] = (tables['workbench_versions'] ?? []).filter((v) => !rmIds.has(v['playbook_id']));
        }
        return removed;
      }
      if (op === 'upsert') {
        const row = payload as Record<string, unknown>;
        if (store.length) Object.assign(store[0]!, { updated_at: new Date().toISOString(), ...row });
        else store.push({ updated_at: new Date().toISOString(), ...row });
        return store;
      }
      return store.filter((r) => filters.every((fn) => fn(r)));
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: unknown) => { op = 'insert'; payload = v; return chain; },
      update: (v: unknown) => { op = 'update'; payload = v; return chain; },
      delete: () => { op = 'delete'; return chain; },
      upsert: (v: unknown) => { op = 'upsert'; payload = v; return chain; },
      eq: (col: string, val: unknown) => { filters.push((r) => r[col] === val); return chain; },
      in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return chain; },
      is: (col: string, val: unknown) => { filters.push((r) => (r[col] ?? null) === val); return chain; },
      not: (col: string, _op: string, val: unknown) => { filters.push((r) => (r[col] ?? null) !== val); return chain; },
      order: () => chain,
      limit: () => chain,
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null; count: number }) => void) => {
        const data = run();
        resolve({ data, error: null, count: data.length });
      },
    };
    return chain;
  }

  return {
    caller: {
      db: {
        from: (t: string) => buildQuery(t),
        rpc: async (name: string, args: Record<string, unknown>) => {
          if (name === 'delete_workbench_tasks') {
            const ids = new Set((args['p_ids'] as string[]) ?? []);
            const before = tables['workbench_tasks']!.length;
            tables['workbench_tasks'] = tables['workbench_tasks']!.filter((t) => !ids.has(String(t['id'])));
            return { data: before - tables['workbench_tasks']!.length, error: null };
          }
          return { data: 0, error: null };
        },
      },
      userId: 'u1',
    } as never,
    tables,
  };
}

describe('跨端状态收敛同步引擎（State-Convergent Sync）', () => {
  it('记忆偏好单调收敛：本地已通过/已写入/不要了永远压过云端 pending，即使云端导入时间更晚', () => {
    const existing: ExistingWorkspaceState = {
      ...emptyExisting(),
      memories: [
        { id: 'cloud-1', rule: '规则A：禁止包装词', target: 'preference', status: 'pending', updated_at: '2026-12-09T09:00:00Z' },
        { id: 'cloud-2', rule: '规则B：朋友圈结构', target: 'skill', status: 'pending', updated_at: '2026-12-09T09:00:00Z' },
        { id: 'cloud-3', rule: '规则C：废弃提议', target: 'sop', status: 'pending', updated_at: '2026-12-09T09:00:00Z' },
        { id: 'cloud-4', rule: '规则D：云端已确认', target: 'preference', status: 'confirmed', updated_at: '2026-12-09T07:00:00Z' },
      ],
    };
    const incoming = emptyBundle({
      memories: [
        { id: 'local-1', rule: '规则A：禁止包装词', target: 'preference', status: 'confirmed', confirmed_at: '2026-12-09T08:00:00Z', updated_at: '2026-12-09T08:00:00Z' },
        { id: 'local-2', rule: '规则B：朋友圈结构', target: 'skill', status: 'adopted', confirmed_at: '2026-12-09T08:00:00Z', updated_at: '2026-12-09T08:00:00Z' },
        { id: 'local-3', rule: '规则C：废弃提议', target: 'sop', status: 'dismissed', updated_at: '2026-12-09T08:00:00Z' },
        // 云端已经 confirmed 的记忆，绝不会被本地晚到的 pending 降级
        { id: 'local-4', rule: '规则D：云端已确认', target: 'preference', status: 'pending', updated_at: '2026-12-09T10:00:00Z' },
      ],
    });

    const plan = planWorkspaceBundleImport(incoming, existing, { mode: 'converge' });
    expect(plan.preview.memories.added).toBe(0);
    expect(plan.preview.memories.updated).toBe(3);
    expect(plan.preview.memories.skipped).toBe(1);
    expect(plan.memoriesToUpdate.map((u) => [u.id, u.status])).toEqual([
      ['cloud-1', 'confirmed'],
      ['cloud-2', 'adopted'],
      ['cloud-3', 'dismissed'],
    ]);
  });

  it('知识库收敛：原地更新正文与分类、清除已审定的分类建议、传播回收站软删，且仅真并发才留冲突副本', () => {
    const existing: ExistingWorkspaceState = {
      ...emptyExisting(),
      materials: [
        {
          id: 'm-1',
          kind: 'knowledge',
          title: '产品价目表',
          category: '未分类',
          proposed_category: '我的业务/报价',
          path: 'price.md',
          source: '手工',
          content: '旧版价格 1980',
          updated_at: '2026-12-09T08:00:00Z',
        },
        {
          id: 'm-2',
          kind: 'knowledge',
          title: '待删草稿',
          category: '临时',
          proposed_category: null,
          path: 'draft.md',
          source: '手工',
          content: '不需要的草稿',
          updated_at: '2026-12-09T08:00:00Z',
        },
        {
          id: 'm-3',
          kind: 'knowledge',
          title: '并发文档',
          category: '业务',
          proposed_category: null,
          path: 'collab.md',
          source: '手工',
          content: '本端离线改的内容',
          updated_at: '2026-12-09T09:10:00Z',
        },
      ],
    };

    const incoming = emptyBundle({
      materials: [
        // 正常单端更新 + 审定分类
        {
          id: 'm-1',
          kind: 'knowledge',
          title: '产品价目表',
          category: '我的业务/报价',
          proposed_category: null,
          path: 'price.md',
          source: '手工',
          content: '新版价格 2980',
          updated_at: '2026-12-09T09:00:00Z',
        },
        // 两端都在 syncSince=09:00 之后改了正文 -> 触发真并发保护
        {
          id: 'm-3',
          kind: 'knowledge',
          title: '并发文档',
          category: '业务',
          proposed_category: null,
          path: 'collab.md',
          source: '手工',
          content: '远端离线改的更新内容',
          updated_at: '2026-12-09T09:20:00Z',
        },
      ],
      trashedMaterials: [
        {
          id: 'm-2',
          kind: 'knowledge',
          title: '待删草稿',
          category: '临时',
          path: 'draft.md',
          source: '手工',
          content: '不需要的草稿',
          updated_at: '2026-12-09T08:00:00Z',
          deleted_at: '2026-12-09T09:15:00Z',
        },
      ],
    });

    const plan = planWorkspaceBundleImport(incoming, existing, {
      mode: 'converge',
      syncSince: '2026-12-09T09:00:00Z',
    });

    // m-1 原地更新（无副本）
    const u1 = plan.materialsToUpdate.find((u) => u.id === 'm-1');
    expect(u1?.category).toBe('我的业务/报价');
    expect(u1?.proposed_category).toBeNull();
    expect(u1?.content).toBe('新版价格 2980');

    // m-2 软删进回收站
    const u2 = plan.materialsToUpdate.find((u) => u.id === 'm-2');
    expect(u2?.deleted_at).toBe('2026-12-09T09:15:00Z');
    expect(plan.preview.materials.deleted).toBe(1);

    // m-3 原地更新为较新版，同时把本端旧版保留为冲突副本，不丢字
    const u3 = plan.materialsToUpdate.find((u) => u.id === 'm-3');
    expect(u3?.content).toBe('远端离线改的更新内容');
    expect(plan.materialsToInsert).toHaveLength(1);
    expect(plan.materialsToInsert[0]?.title).toContain('冲突副本');
    expect(plan.materialsToInsert[0]?.content).toBe('本端离线改的内容');
  });

  it('SOP 版本链合并：高版本原地补齐缺失版本且绝不裂副本；同版本固化单调收敛；同版本内容分叉自动升一版', () => {
    const existing: ExistingWorkspaceState = {
      ...emptyExisting(),
      playbooks: [
        {
          id: 'pb-1',
          title: '直播 PPT 制作',
          purpose: '旧说明',
          status: 'trial',
          current_version: 1,
          revision: 1,
          stepsFingerprint: playbookStepsFingerprint([STEP_A]),
          versions: [{ version: 1, stepsFingerprint: playbookStepsFingerprint([STEP_A]), created_at: '2026-12-09T07:00:00Z' }],
        },
        {
          id: 'pb-2',
          title: '朋友圈日更',
          purpose: '稳定出稿',
          status: 'trial',
          current_version: 1,
          revision: 1,
          stepsFingerprint: playbookStepsFingerprint([STEP_A]),
          versions: [{ version: 1, stepsFingerprint: playbookStepsFingerprint([STEP_A]), created_at: '2026-12-09T07:00:00Z' }],
        },
        {
          id: 'pb-3',
          title: '并发改写 SOP',
          purpose: '测试并发',
          status: 'trial',
          current_version: 1,
          revision: 1,
          stepsFingerprint: playbookStepsFingerprint([STEP_A]),
          versions: [{ version: 1, stepsFingerprint: playbookStepsFingerprint([STEP_A]), created_at: '2026-12-09T07:00:00Z' }],
        },
      ],
    };

    const incoming = emptyBundle({
      playbooks: [
        {
          id: 'cloud-pb-1',
          title: '直播 PPT 制作',
          purpose: '新版说明',
          status: 'trial',
          current_version: 2,
          revision: 3,
          versions: [
            { version: 1, steps: [STEP_A], change_note: 'v1', created_at: '2026-12-09T07:00:00Z' },
            { version: 2, steps: [STEP_A, STEP_B], change_note: 'v2 升级', created_at: '2026-12-09T09:00:00Z' },
          ],
        },
        {
          id: 'cloud-pb-2',
          title: '朋友圈日更',
          purpose: '稳定出稿',
          status: 'fixed',
          current_version: 1,
          revision: 2,
          versions: [{ version: 1, steps: [STEP_A], change_note: 'v1', created_at: '2026-12-09T07:00:00Z' }],
        },
        {
          id: 'cloud-pb-3',
          title: '并发改写 SOP',
          purpose: '测试并发',
          status: 'trial',
          current_version: 1,
          revision: 2,
          versions: [{ version: 1, steps: [STEP_ALT], change_note: '同版本改写', created_at: '2026-12-09T09:00:00Z' }],
        },
      ],
    });

    const plan = planWorkspaceBundleImport(incoming, existing, { mode: 'converge' });
    expect(plan.playbooksToInsert).toHaveLength(0);
    expect(plan.playbooksToUpdate).toHaveLength(3);

    const p1 = plan.playbooksToUpdate.find((u) => u.id === 'pb-1')!;
    expect(p1.current_version).toBe(2);
    expect(p1.purpose).toBe('新版说明');
    expect(p1.versionsToInsert.map((v) => v.version)).toEqual([2]);

    const p2 = plan.playbooksToUpdate.find((u) => u.id === 'pb-2')!;
    expect(p2.status).toBe('fixed');
    expect(p2.versionsToInsert).toHaveLength(0);

    const p3 = plan.playbooksToUpdate.find((u) => u.id === 'pb-3')!;
    expect(p3.current_version).toBe(2);
    expect(p3.versionsToInsert[0]?.version).toBe(2);
  });

  it('Skill、任务进度/排期、知识冲突裁决与删除墓碑统一收敛；离线 ZIP 模式保持不删不覆盖', () => {
    const tOld = initialTask('准备开营海报', {});
    const tNew = { ...tOld, status: 'done' as const };

    const existing: ExistingWorkspaceState = {
      ...emptyExisting(),
      skills: [
        { id: 'sk-1', name: '文案 skill', description: '旧', content: '旧正文', contentFingerprint: 'old', updated_at: '2026-12-09T07:00:00Z' },
        { id: 'sk-del', name: '废弃 skill', description: '', content: '要删', contentFingerprint: 'del', updated_at: '2026-12-09T07:00:00Z' },
      ],
      tasks: [
        { id: 't-1', title: '准备开营海报', fingerprint: 'fp', revision: 1, updated_at: '2026-12-09T07:00:00Z', project: '', priority: 'medium', horizon: 'short' },
      ],
      conflicts: [
        {
          id: 'c1',
          a: { id: 'm1', title: '文档A', quote: '报价 1980' },
          b: { id: 'm2', title: '文档B', quote: '报价 2980' },
          topic: '报价',
          why: '不一致',
          status: 'open',
          keep: null,
          note: '',
          at: '2026-12-09T07:00:00Z',
        },
      ],
    };

    const incoming = emptyBundle({
      skills: [
        { id: 'sk-1', name: '文案 skill', description: '新', content: '新正文', updated_at: '2026-12-09T09:00:00Z' },
      ],
      tasks: [
        {
          id: 't-1',
          title: '准备开营海报',
          state: tNew,
          revision: 4,
          project: '训练营',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-09T07:00:00Z',
          updated_at: '2026-12-09T09:00:00Z',
        },
      ],
      conflicts: [
        {
          id: 'c1',
          a: { id: 'm1', title: '文档A', quote: '报价 1980' },
          b: { id: 'm2', title: '文档B', quote: '报价 2980' },
          topic: '报价',
          why: '不一致',
          status: 'resolved',
          keep: 'b',
          note: '以新版 2980 为准',
          at: '2026-12-09T09:00:00Z',
        },
      ],
      conflictMutedPairs: ['m1|m3'],
      dupOk: ['m1|m4'],
      taskMeta: { 't-1': { startAt: '2026-12-09T10:00', dueDate: '2026-12-09T18:00', workflowStatus: 'done' } },
      tombstones: [{ kind: 'skill', id: 'sk-del', key: '废弃 skill', deletedAt: '2026-12-09T09:30:00Z' }],
    });

    const converge = planWorkspaceBundleImport(incoming, existing, { mode: 'converge' });
    expect(converge.skillsToUpdate).toHaveLength(1);
    expect(converge.skillIdsToDelete).toEqual(['sk-del']);
    expect(converge.tasksToUpdate).toHaveLength(1);
    expect(converge.tasksToUpdate[0]?.revision).toBe(4);
    expect(converge.conflictsToUpdate).toHaveLength(1);
    expect(converge.conflictsToUpdate[0]?.status).toBe('resolved');
    expect(converge.conflictMutedPairsToAdd).toEqual(['m1|m3']);
    expect(converge.dupOkToAdd).toEqual(['m1|m4']);
    expect(converge.taskMetaToMerge['t-1']?.dueDate).toBe('2026-12-09T18:00');

    // 离线 ZIP 模式（append_only）不删也不覆盖
    const appendOnly = planWorkspaceBundleImport(incoming, existing, { mode: 'append_only' });
    expect(appendOnly.skillIdsToDelete).toHaveLength(0);
    expect(appendOnly.skillsToUpdate).toHaveLength(0);
    expect(appendOnly.tasksToUpdate).toHaveLength(0);
  });

  it('双端服务端闭环：A 与 B 互推一次后完全收敛，再次同步 0 变更且水位一致', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const local = createConvergeInMemoryCaller();
    const cloud = createConvergeInMemoryCaller();

    // 模拟历史分叉：云端停留在 pending + v2 SOP + 多 1 个 Skill；本地已 confirmed + dismissed + v1 SOP
    cloud.tables['workbench_memories']!.push(
      { id: '11111111-1111-4111-8111-111111111111', rule: '只写核心观点', target: 'preference', status: 'pending', said: '', rationale: '', category: '其他', playbook_title: '', step_title: '', target_ref: '', source: 'chat', evidence: null, updated_at: '2026-12-09T09:30:00Z' },
      { id: '22222222-2222-4222-8222-222222222222', rule: '不要这条偏好', target: 'preference', status: 'pending', said: '', rationale: '', category: '其他', playbook_title: '', step_title: '', target_ref: '', source: 'chat', evidence: null, updated_at: '2026-12-09T09:30:00Z' },
    );
    local.tables['workbench_memories']!.push(
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', rule: '只写核心观点', target: 'preference', status: 'confirmed', confirmed_at: '2026-12-09T08:00:00Z', said: '', rationale: '', category: '其他', playbook_title: '', step_title: '', target_ref: '', source: 'chat', evidence: null, updated_at: '2026-12-09T08:00:00Z' },
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', rule: '不要这条偏好', target: 'preference', status: 'dismissed', said: '', rationale: '', category: '其他', playbook_title: '', step_title: '', target_ref: '', source: 'chat', evidence: null, updated_at: '2026-12-09T08:00:00Z' },
    );
    cloud.tables['workbench_skills']!.push({
      id: '33333333-3333-4333-8333-333333333333',
      name: '直播表达 skill',
      description: '云端新建',
      content: '# 直播表达',
      updated_at: '2026-12-09T09:00:00Z',
    });

    // Step 1: Local Pull from Cloud (converge)
    const cloudOut1 = await exportWorkspaceBundle(cloud.caller);
    const pullRes = await applyWorkspaceBundleImport(local.caller, cloudOut1, { mode: 'converge' });
    expect(pullRes.applied.skills.added).toBe(1);
    expect(pullRes.applied.memories.updated).toBe(0); // 云端 pending 绝不覆盖本地 confirmed/dismissed

    // Step 2: Local Push to Cloud (converge)
    const localOut = await exportWorkspaceBundle(local.caller);
    const pushRes = await applyWorkspaceBundleImport(cloud.caller, localOut, { mode: 'converge' });
    expect(pushRes.applied.memories.updated).toBe(2); // 云端 2 条 pending 收敛成 confirmed + dismissed

    // 验证云端已再无 pending
    expect(cloud.tables['workbench_memories']!.filter((m) => m['status'] === 'pending')).toHaveLength(0);
    expect(local.tables['workbench_skills']).toHaveLength(1);

    // Step 3: 再次预览 -> 0 新增、0 更新、0 删除
    const cloudOut2 = await exportWorkspaceBundle(cloud.caller);
    const secondPreview = await previewWorkspaceBundleImport(local.caller, cloudOut2, { mode: 'converge' });
    expect(secondPreview.totalAdded).toBe(0);
    expect(secondPreview.totalUpdated).toBe(0);
    expect(secondPreview.totalDeleted).toBe(0);

    // 水位函数可正常计算且随 Skill 变化而变化
    const wm1 = await computeWorkspaceWatermark(cloud.caller);
    cloud.tables['workbench_skills']![0]!['updated_at'] = '2026-12-09T11:00:00Z';
    const wm2 = await computeWorkspaceWatermark(cloud.caller);
    expect(wm1).not.toBe(wm2);
  });

  it('边界防回归：SOP 同版本分叉多轮往返绝不死循环升版；仅改排期可收敛；墓碑不误杀不同 UUID 同名任务；保留真实时间戳不覆盖第三端 dismissed；不抹掉更新的分类建议', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const peerA = createConvergeInMemoryCaller();
    const peerB = createConvergeInMemoryCaller();

    // 1. 两端同版本号 v1 步骤分叉（并带高风险 publish 步骤校验 normalizeSteps）
    const riskyStep = { ...STEP_ALT, kind: 'publish' as const, requiresConfirmation: false };
    peerA.tables['workbench_playbooks']!.push({
      id: 'aaaa1111-1111-4111-8111-111111111111',
      title: '发售 SOP',
      purpose: 'A',
      status: 'trial',
      current_version: 1,
      revision: 1,
      created_at: '2026-12-09T07:00:00Z',
    });
    peerA.tables['workbench_versions']!.push({
      id: 'v1-a',
      playbook_id: 'aaaa1111-1111-4111-8111-111111111111',
      version: 1,
      steps: [STEP_A],
      change_note: 'v1',
      created_at: '2026-12-09T07:00:00Z',
    });
    peerB.tables['workbench_playbooks']!.push({
      id: 'bbbb1111-1111-4111-8111-111111111111',
      title: '发售 SOP',
      purpose: 'B',
      status: 'trial',
      current_version: 1,
      revision: 1,
      created_at: '2026-12-09T07:00:00Z',
    });
    peerB.tables['workbench_versions']!.push({
      id: 'v1-b',
      playbook_id: 'bbbb1111-1111-4111-8111-111111111111',
      version: 1,
      steps: [riskyStep],
      change_note: 'v1-alt',
      created_at: '2026-12-09T08:00:00Z',
    });

    // 跑两轮完整往返：第一轮自动升到 v2，第二轮必须 0 变更（绝不死循环 v3/v4）
    await applyWorkspaceBundleImport(peerA.caller, await exportWorkspaceBundle(peerB.caller), { mode: 'converge' });
    await applyWorkspaceBundleImport(peerB.caller, await exportWorkspaceBundle(peerA.caller), { mode: 'converge' });
    const round2A = await previewWorkspaceBundleImport(peerA.caller, await exportWorkspaceBundle(peerB.caller), { mode: 'converge' });
    const round2B = await previewWorkspaceBundleImport(peerB.caller, await exportWorkspaceBundle(peerA.caller), { mode: 'converge' });
    expect(round2A.playbooks.updated).toBe(0);
    expect(round2B.playbooks.updated).toBe(0);
    expect(peerA.tables['workbench_playbooks']![0]!['current_version']).toBe(2);
    // 高风险步骤经 normalizeSteps 强制恢复 requiresConfirmation = true
    const v2Steps = (peerA.tables['workbench_versions']!.find((v) => v['version'] === 2)!['steps'] as { requiresConfirmation: boolean }[]);
    expect(v2Steps[0]?.requiresConfirmation).toBe(true);

    // 2. 仅改 taskMeta 排期（不改 task revision）能正常收敛；墓碑绝不误杀不同 UUID 的同名任务
    const planMeta = planWorkspaceBundleImport(
      emptyBundle({
        taskMeta: {
          't-keep': { dueDate: '2026-12-12T18:00', workflowStatus: 'in_progress', updatedAt: '2026-12-09T10:00:00Z' },
        },
        tombstones: [
          { kind: 'task', id: '11111111-1111-4111-8111-111111111111', key: '日常复盘', deletedAt: '2026-12-09T10:00:00Z' },
        ],
      }),
      {
        ...emptyExisting(),
        tasks: [
          { id: '22222222-2222-4222-8222-222222222222', title: '日常复盘', fingerprint: 'fp', revision: 1, updated_at: '2026-12-09T08:00:00Z' },
        ],
        taskMeta: {
          't-keep': { dueDate: '2026-12-10T18:00', workflowStatus: 'todo', updatedAt: '2026-12-09T08:00:00Z' },
        },
      },
      { mode: 'converge' },
    );
    expect(planMeta.taskMetaToMerge['t-keep']?.dueDate).toBe('2026-12-12T18:00');
    expect(planMeta.taskIdsToDelete).toHaveLength(0);

    // 3. 更新的 AI 分类建议不被更旧的已分类记录抹掉；记忆收敛保留真实时间戳不捏造 now
    const planEdge = planWorkspaceBundleImport(
      emptyBundle({
        materials: [
          { id: 'm-new-prop', kind: 'knowledge', title: '文档X', category: '旧类', proposed_category: null, content: '正文', updated_at: '2026-12-09T08:00:00Z' },
        ],
        memories: [
          { id: 'mem-1', rule: '规则X', target: 'preference', status: 'confirmed', updated_at: '2026-12-09T08:00:00Z' },
        ],
      }),
      {
        ...emptyExisting(),
        materials: [
          { id: 'm-new-prop', kind: 'knowledge', title: '文档X', category: '旧类', proposed_category: '新建议类', path: '', source: '', content: '正文', updated_at: '2026-12-09T09:30:00Z' },
        ],
        memories: [
          { id: 'mem-1', rule: '规则X', target: 'preference', status: 'pending', updated_at: '2026-12-09T09:30:00Z' },
        ],
      },
      { mode: 'converge' },
    );
    expect(planEdge.materialsToUpdate).toHaveLength(0);
    expect(planEdge.memoriesToUpdate[0]?.updated_at).toBe('2026-12-09T08:00:00Z');
  });
});
