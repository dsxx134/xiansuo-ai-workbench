import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWorkspaceBundleZip,
  mergeWorkspaceImportPreviews,
  parseWorkspaceBundleZip,
  planWorkspaceBundleImport,
  playbookStepsFingerprint,
  splitWorkspaceBundleIntoChunks,
  workspaceBundleSchema,
  type WorkspaceBundle,
} from '@/lib/workspace-bundle';
import {
  applyWorkspaceBundleImport,
  decodeSyncRequestJson,
  exportWorkspaceBundle,
  previewWorkspaceBundleImport,
} from '@/lib/workspace-bundle.server';
import { initialTask } from '@/lib/workbench-engine';

const SAMPLE_BUNDLE: WorkspaceBundle = workspaceBundleSchema.parse({
  version: 1,
  exportedAt: '2026-12-09T04:00:00Z',
  sourceEdition: 'local',
  folders: ['我的业务/产品', '客户资料/A类'],
  materials: [
    {
      id: 'm1',
      kind: 'knowledge',
      title: '产品价目表',
      category: '我的业务/产品',
      content: '基础版 1980 元，年度陪跑 9800 元。',
      source: '手工整理',
      path: 'price.md',
    },
  ],
  playbooks: [
    {
      id: 'p1',
      title: '朋友圈日更流程',
      purpose: '稳定输出客户案例',
      status: 'fixed',
      current_version: 1,
      versions: [
        {
          version: 1,
          steps: [
            {
              id: 's1',
              title: '提炼今日痛点',
              detail: '找真实客户提问',
              kind: 'work',
              requiresConfirmation: false,
              pauseOnQuestion: false,
              needs: [],
              ask: '',
              output: '文档',
              outputName: '',
              outputPath: '',
              skill: null,
            },
          ],
          change_note: '初版',
          created_at: '2026-12-09T03:00:00Z',
        },
      ],
    },
  ],
  skills: [
    {
      id: 'sk1',
      name: '朋友圈大白话写法',
      description: '去 AI 味',
      content: '# 朋友圈大白话写法\n- 禁用感叹号',
      updated_at: '2026-12-09T03:00:00Z',
    },
  ],
  memories: [
    {
      rule: '朋友圈开头不超过两行',
      said: '开头短一点',
      rationale: '手机屏首屏可读性更好',
      status: 'confirmed',
      target: 'preference',
      category: '文案与排版',
      playbook_title: '朋友圈日更流程',
      step_title: '提炼今日痛点',
      target_ref: '',
      source: 'owner',
      evidence: null,
      updated_at: '2026-12-09T03:00:00Z',
    },
  ],
  tasks: [
    {
      id: 't1',
      title: '准备周五沙龙邀约文案',
      state: initialTask('准备周五沙龙邀约文案', {}),
      project: '线下获客',
      priority: 'high',
      horizon: 'short',
      playbook_title: '朋友圈日更流程',
      created_at: '2026-12-09T03:00:00Z',
      updated_at: '2026-12-09T03:00:00Z',
    },
  ],
  results: [
    {
      id: 'r1',
      task_id: 't1',
      task_title: '准备周五沙龙邀约文案',
      title: '周五沙龙邀约终稿',
      kind: '文档',
      summary: '面向知识付费老板',
      content: '周五下午两点，3 个免费围观名额。',
      created_at: '2026-12-09T03:30:00Z',
    },
  ],
  conflicts: [
    {
      id: 'c1',
      a: { id: 'm1', title: '产品价目表', quote: '年度陪跑 9800 元' },
      b: { id: 'm2', title: '旧版海报', quote: '年度陪跑 6800 元' },
      topic: '年度陪跑定价',
      why: '新旧价目不一致',
      status: 'resolved',
      keep: 'a',
      note: '以新版为准',
      at: '2026-12-09T03:40:00Z',
    },
  ],
});

function createInMemoryCaller() {
  const tables: Record<string, Record<string, unknown>[]> = {
    workbench_materials: [],
    workbench_playbooks: [],
    workbench_versions: [],
    workbench_skills: [],
    workbench_memories: [],
    workbench_tasks: [],
    workbench_results: [],
    workbench_settings: [{ owner_id: 'u1', kb: { folders: [], conflicts: [] } }],
  };
  let seq = 1;
  const nextId = () => `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

  function buildQuery(table: string) {
    let op: 'select' | 'insert' | 'upsert' | 'update' = 'select';
    let payload: unknown = null;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];

    const run = () => {
      const store = tables[table] ?? [];
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const row = {
            id: nextId(),
            created_at: '2026-12-09T04:00:00Z',
            updated_at: '2026-12-09T04:00:00Z',
            deleted_at: null,
            path: '',
            source: '',
            alias: '',
            real_name: '',
            ...(item as Record<string, unknown>),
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
      if (op === 'upsert') {
        const row = payload as Record<string, unknown>;
        if (store.length) Object.assign(store[0]!, row);
        else store.push({ ...row });
        return store;
      }
      return store.filter((r) => filters.every((fn) => fn(r)));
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
      upsert: (v: unknown) => {
        op = 'upsert';
        payload = v;
        return chain;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) === val);
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => resolve({ data: run(), error: null }),
    };
    return chain;
  }

  return {
    caller: { db: { from: (t: string) => buildQuery(t) }, userId: 'u1' } as never,
    tables,
  };
}

const ORIG_AUTH_MODE = process.env['AUTH_MODE'];

describe('全工作台快照包（.xiansuo.zip）编解码与幂等合并', () => {
  afterEach(() => {
    if (ORIG_AUTH_MODE === undefined) delete process.env['AUTH_MODE'];
    else process.env['AUTH_MODE'] = ORIG_AUTH_MODE;
  });
  it('6 类核心资产打包为 .xiansuo.zip 后可无损还原，且绝不包含敏感凭据字段', () => {
    const zipBytes = buildWorkspaceBundleZip(SAMPLE_BUNDLE);
    const restored = parseWorkspaceBundleZip(zipBytes);
    expect(restored.materials).toHaveLength(1);
    expect(restored.playbooks).toHaveLength(1);
    expect(restored.skills).toHaveLength(1);
    expect(restored.memories).toHaveLength(1);
    expect(restored.tasks).toHaveLength(1);
    expect(restored.results).toHaveLength(1);
    expect(restored.conflicts).toHaveLength(1);
    expect(JSON.stringify(restored)).not.toContain('accessToken');
    expect(JSON.stringify(restored)).not.toContain('apiKey');
  });

  it('同名不同内容时自动生成同步副本绝不覆盖已有数据，完全一致时自动跳过', () => {
    const plan = planWorkspaceBundleImport(SAMPLE_BUNDLE, {
      folders: ['我的业务/产品'],
      materials: [
        {
          id: 'old-m1',
          kind: 'knowledge',
          title: '产品价目表',
          category: '我的业务/产品',
          path: 'price.md',
          source: '手工整理',
          content: '旧版 999 元（与导入内容不同）',
        },
      ],
      playbooks: [
        {
          id: 'old-p1',
          title: '朋友圈日更流程',
          stepsFingerprint: playbookStepsFingerprint([{ title: '完全不同的步骤' }]),
        },
      ],
      skills: [{ id: 'old-sk1', name: '朋友圈大白话写法', contentFingerprint: 'different-fp' }],
      memories: [{ rule: '朋友圈开头不超过两行', target: 'preference', status: 'confirmed' }],
      tasks: [],
      results: [],
      conflicts: [],
    });

    expect(plan.preview.materials).toEqual({ added: 1, updated: 0, deleted: 0, skipped: 0, renamed: 1 });
    expect(plan.materialsToInsert[0]?.title).toContain('恢复');
    expect(plan.preview.playbooks).toEqual({ added: 1, updated: 0, deleted: 0, skipped: 0, renamed: 1 });
    expect(plan.playbooksToInsert[0]?.title).toContain('同步副本');
    expect(plan.preview.skills).toEqual({ added: 1, updated: 0, deleted: 0, skipped: 0, renamed: 1 });
    expect(plan.preview.memories).toEqual({ added: 0, updated: 0, deleted: 0, skipped: 1, renamed: 0 });
    expect(plan.preview.foldersAdded).toBe(1);
  });

  it('服务端导出/预览/导入闭环幂等：首次全部导入，二次导入 0 新增全跳过', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const { caller, tables } = createInMemoryCaller();

    const p1 = await previewWorkspaceBundleImport(caller, SAMPLE_BUNDLE);
    expect(p1.totalAdded).toBe(7);
    expect(p1.totalSkipped).toBe(0);

    const applied = await applyWorkspaceBundleImport(caller, SAMPLE_BUNDLE);
    expect(applied.applied.totalAdded).toBe(7);
    expect(tables['workbench_playbooks']).toHaveLength(1);
    expect(tables['workbench_versions']).toHaveLength(1);
    expect(tables['workbench_tasks']).toHaveLength(1);
    expect(tables['workbench_results']).toHaveLength(1);

    // 再次导入同一快照 -> 100% 幂等跳过
    const p2 = await previewWorkspaceBundleImport(caller, SAMPLE_BUNDLE);
    expect(p2.totalAdded).toBe(0);
    expect(p2.totalSkipped).toBe(7);

    // 导出后再核对资产完整
    const exported = await exportWorkspaceBundle(caller);
    expect(exported.materials).toHaveLength(1);
    expect(exported.playbooks).toHaveLength(1);
    expect(exported.skills).toHaveLength(1);
    expect(exported.memories).toHaveLength(1);
    expect(exported.tasks).toHaveLength(1);
    expect(exported.results).toHaveLength(1);
    expect(exported.conflicts).toHaveLength(1);
  });

  it('分批切分保持依赖顺序（SOP -> 偏好/任务 -> 成果），且单条超预算项不死循环，逐批导入结果等价', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const bigBundle: WorkspaceBundle = workspaceBundleSchema.parse({
      ...SAMPLE_BUNDLE,
      materials: [
        ...SAMPLE_BUNDLE.materials,
        { id: 'm2', kind: 'knowledge', title: '长文档A', category: '我的业务/产品', content: '甲'.repeat(3000) },
        { id: 'm3', kind: 'knowledge', title: '长文档B', category: '我的业务/产品', content: '乙'.repeat(3000) },
      ],
    });

    // 小预算强制多批切分
    const chunks = splitWorkspaceBundleIntoChunks(bigBundle, 4096);
    expect(chunks.length).toBeGreaterThanOrEqual(3);

    const pbChunkIdx = chunks.findIndex((c) => c.playbooks.length > 0);
    const taskChunkIdx = chunks.findIndex((c) => c.tasks.length > 0);
    const resultChunkIdx = chunks.findIndex((c) => c.results.length > 0);
    expect(pbChunkIdx).toBeGreaterThanOrEqual(0);
    expect(taskChunkIdx).toBeGreaterThanOrEqual(pbChunkIdx);
    expect(resultChunkIdx).toBeGreaterThanOrEqual(taskChunkIdx);

    const { caller, tables } = createInMemoryCaller();
    const previews = [];
    for (const chunk of chunks) {
      const applied = await applyWorkspaceBundleImport(caller, chunk);
      previews.push(applied.applied);
    }
    const merged = mergeWorkspaceImportPreviews(previews);
    expect(merged.materials.added).toBe(3);
    expect(merged.playbooks.added).toBe(1);
    expect(merged.tasks.added).toBe(1);
    expect(merged.results.added).toBe(1);
    expect(tables['workbench_results']?.[0]?.['task_id']).toBe(tables['workbench_tasks']?.[0]?.['id']);
  });

  it('decodeSyncRequestJson 同时兼容普通 JSON 与 gzip 压缩请求体', async () => {
    const payload = { dryRun: true, bundle: { version: 1 } };
    const plainReq = new Request('http://localhost/api/sync/bundle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(await decodeSyncRequestJson(plainReq)).toEqual(payload);

    const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    const gzReq = new Request('http://localhost/api/sync/bundle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength),
    });
    expect(await decodeSyncRequestJson(gzReq)).toEqual(payload);
  });

  it('状态收敛同步完整保留并重映射 L1→L2 fanOutOrigin、多 Skill 与步骤扇出配置，二次同步不重复派发', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const { caller, tables } = createInMemoryCaller();
    const skillRef1 = { id: '11111111-1111-4111-8111-111111111111', name: '朋友圈大白话写法' };
    const skillRef2 = { id: '22222222-2222-4222-8222-222222222222', name: '报价结构核对' };
    const l1SrcId = '33333333-3333-4333-8333-333333333333';
    const l2SrcId = '44444444-4444-4444-8444-444444444444';
    const fanOutBundle: WorkspaceBundle = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T11:30:00Z',
      sourceEdition: 'local',
      folders: [],
      materials: [],
      skills: [
        { id: skillRef1.id, name: '朋友圈大白话写法', description: '大白话', content: '# 朋友圈大白话写法', updated_at: '2026-12-09T11:00:00Z' },
        { id: skillRef2.id, name: '报价结构核对', description: '报价核对', content: '# 报价结构核对', updated_at: '2026-12-09T11:00:00Z' },
      ],
      playbooks: [
        {
          id: 'pb-l1',
          title: '周度内容母流程',
          purpose: '母任务拆解后派发单件子任务',
          status: 'trial',
          current_version: 1,
          versions: [
            {
              version: 1,
              steps: [
                {
                  id: 's1',
                  title: '拆解本周选题',
                  detail: '按排期输出选题卡',
                  kind: 'work',
                  requiresConfirmation: true,
                  pauseOnQuestion: false,
                  needs: [],
                  ask: '',
                  output: '内容',
                  outputName: '周度选题卡',
                  outputPath: '',
                  skill: skillRef1,
                  skills: [skillRef1, skillRef2],
                  fanOut: {
                    enabled: true,
                    targetMode: 'skill',
                    targetPlaybookId: null,
                    targetPlaybookTitle: '',
                    targetSkills: [skillRef1],
                    inheritProject: true,
                    inheritPriority: true,
                    extractSchedule: true,
                  },
                },
              ],
              change_note: '含多 Skill 与扇出配置',
              created_at: '2026-12-09T11:00:00Z',
            },
          ],
        },
      ],
      memories: [],
      tasks: [
        {
          id: l1SrcId,
          title: '本周公域内容母任务',
          state: initialTask('本周公域内容母任务', {}),
          project: '公域获客',
          priority: 'high',
          horizon: 'short',
          playbook_title: '周度内容母流程',
          created_at: '2026-12-09T11:00:00Z',
          updated_at: '2026-12-09T11:10:00Z',
        },
        {
          id: l2SrcId,
          title: '12/10 单件短视频脚本',
          state: initialTask('12/10 单件短视频脚本', {}),
          project: '公域获客',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-09T11:15:00Z',
          updated_at: '2026-12-09T11:20:00Z',
        },
      ],
      taskMeta: {
        [l1SrcId]: { startAt: '2026-12-09', dueDate: '2026-12-13', updatedAt: '2026-12-09T11:10:00Z' },
        [l2SrcId]: {
          parentId: l1SrcId,
          startAt: '2026-12-10',
          fanOutOrigin: { sourceTaskId: l1SrcId, sourceStepId: 's1', sourceItemId: 's1-1' },
          updatedAt: '2026-12-09T11:20:00Z',
        },
      },
      results: [],
      conflicts: [],
    });

    const first = await applyWorkspaceBundleImport(caller, fanOutBundle, { mode: 'converge' });
    expect(first.applied.tasks.added).toBe(2);
    const l1Row = tables['workbench_tasks']?.find((t) => t['title'] === '本周公域内容母任务');
    const l2Row = tables['workbench_tasks']?.find((t) => t['title'] === '12/10 单件短视频脚本');
    expect(l1Row?.['id']).toBeTruthy();
    expect(l2Row?.['id']).toBeTruthy();

    // 验证 SOP 步骤里的多 Skill 与 fanOut 配置完整落库
    const verSteps = tables['workbench_versions']?.[0]?.['steps'] as { skills?: unknown[]; fanOut?: { enabled?: boolean; targetMode?: string } }[];
    expect(verSteps?.[0]?.skills).toHaveLength(2);
    expect(verSteps?.[0]?.fanOut?.enabled).toBe(true);
    expect(verSteps?.[0]?.fanOut?.targetMode).toBe('skill');

    // 验证 taskMeta 中的 parentId 与 fanOutOrigin 完整落库且指向目标端 L1 ID
    const kb = tables['workbench_settings']?.[0]?.['kb'] as { taskMeta?: Record<string, { parentId?: string; fanOutOrigin?: { sourceTaskId: string; sourceStepId: string; sourceItemId: string } }> };
    const l2Meta = kb?.taskMeta?.[String(l2Row?.['id'])];
    expect(l2Meta?.parentId).toBe(l1Row?.['id']);
    expect(l2Meta?.fanOutOrigin).toEqual({
      sourceTaskId: String(l1Row?.['id']),
      sourceStepId: 's1',
      sourceItemId: 's1-1',
    });

    // 二次 converge 导入保持幂等，不重复建子任务
    const second = await applyWorkspaceBundleImport(caller, fanOutBundle, { mode: 'converge' });
    expect(second.applied.tasks.added).toBe(0);
    expect(tables['workbench_tasks']).toHaveLength(2);

    // 离线 .xiansuo.zip（append_only）同样完整保留 parentId、排期与 fanOutOrigin
    const offline = createInMemoryCaller();
    await applyWorkspaceBundleImport(offline.caller, fanOutBundle, { mode: 'append_only' });
    const offL1 = offline.tables['workbench_tasks']?.find((t) => t['title'] === '本周公域内容母任务');
    const offL2 = offline.tables['workbench_tasks']?.find((t) => t['title'] === '12/10 单件短视频脚本');
    const offKb = offline.tables['workbench_settings']?.[0]?.['kb'] as { taskMeta?: Record<string, { parentId?: string; fanOutOrigin?: { sourceTaskId: string; sourceStepId: string; sourceItemId: string } }> };
    expect(offKb?.taskMeta?.[String(offL2?.['id'])]?.parentId).toBe(offL1?.['id']);
    expect(offKb?.taskMeta?.[String(offL2?.['id'])]?.fanOutOrigin?.sourceTaskId).toBe(offL1?.['id']);
  });

  it('分片顺序保证 skills 严格早于 playbooks，并保留 result.step_id / material_id 与 primaryEngine 跨端收敛', async () => {
    // 1. 构造足够大触发多片的 bundle，验证所有 skills 分片必须早于 playbooks 分片
    const bigBundle = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T15:00:00Z',
      sourceEdition: 'local',
      folders: [],
      materials: [],
      skills: Array.from({ length: 4 }, (_, i) => ({
        id: `00000000-0000-4000-8000-00000000010${i}`,
        name: `写作规范 ${i}`,
        description: '大体积规范',
        content: '规范正文'.repeat(1500),
        updated_at: '2026-12-09T14:00:00Z',
      })),
      playbooks: Array.from({ length: 4 }, (_, i) => ({
        id: `pb-${i}`,
        title: `业务 SOP ${i}`,
        purpose: '测试跨分片顺序',
        status: 'fixed' as const,
        current_version: 1,
        versions: [
          {
            version: 1,
            steps: [
              {
                id: 's1',
                title: '第一步',
                detail: '详细说明'.repeat(400),
                kind: 'work' as const,
                requiresConfirmation: true,
                pauseOnQuestion: false,
                needs: [],
                ask: '',
                output: '文档',
                outputName: '',
                outputPath: '',
                skill: { id: `00000000-0000-4000-8000-00000000010${i}`, name: `写作规范 ${i}` },
              },
            ],
            change_note: '初版',
            created_at: '2026-12-09T14:00:00Z',
          },
        ],
      })),
      memories: [],
      tasks: [],
      results: [
        {
          id: 'res-1',
          task_id: 't-1',
          task_title: '测试任务',
          step_id: 's2',
          material_id: 'mat-1',
          title: '成稿',
          kind: '文档',
          summary: '摘要',
          content: '正文',
          created_at: '2026-12-09T14:30:00Z',
        },
      ],
      conflicts: [],
      primaryEngine: {
        mode: 'device',
        deviceHostname: 'imac-pro.local',
        deviceName: '开发机',
        agentId: 'agy-app',
        model: 'gemini-4-neon-xhigh',
        strictNoFallback: true,
        updatedAt: '2026-12-09T15:00:00Z',
      },
    });

    const chunks = splitWorkspaceBundleIntoChunks(bigBundle, 8_000);
    expect(chunks.length).toBeGreaterThan(2);
    const lastSkillChunkIdx = chunks.reduce((acc, c, idx) => (c.skills.length > 0 ? idx : acc), -1);
    const firstPlaybookChunkIdx = chunks.findIndex((c) => c.playbooks.length > 0);
    expect(lastSkillChunkIdx).toBeGreaterThanOrEqual(0);
    expect(firstPlaybookChunkIdx).toBeGreaterThan(lastSkillChunkIdx);

    // 2. 验证 primaryEngine 与 result.step_id / material_id 在 converge 模式下无损收敛且不含任何凭据
    const { caller, tables } = createInMemoryCaller();
    tables['workbench_settings'] = [
      {
        owner_id: 'u1',
        kb: {
          folders: [],
          conflicts: [],
          bridge: {
            devices: [
              {
                id: '55555555-5555-4555-8555-555555555555',
                name: '云端绑定的 iMac',
                hostname: 'imac-pro.local',
                sidecarMode: true,
                agents: [{ id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true }],
              },
            ],
            primaryEngine: {
              mode: 'builtin',
              deviceId: '',
              agentId: 'agy-app',
              model: 'gemini-4-neon-xhigh',
              strictNoFallback: true,
              updatedAt: '',
            },
          },
        },
      },
    ];
    const singleBundle = workspaceBundleSchema.parse({
      ...SAMPLE_BUNDLE,
      results: [
        {
          ...SAMPLE_BUNDLE.results[0]!,
          step_id: 's1',
          material_id: 'm1',
        },
      ],
      primaryEngine: bigBundle.primaryEngine,
    });
    await applyWorkspaceBundleImport(caller, singleBundle, { mode: 'converge' });

    const syncedResult = tables['workbench_results']?.[0];
    expect(syncedResult?.['step_id']).toBe('s1');
    const syncedMaterialId = tables['workbench_materials']?.[0]?.['id'];
    expect(syncedResult?.['material_id']).toBe(syncedMaterialId);

    const syncedKb = tables['workbench_settings']?.[0]?.['kb'] as {
      bridge?: { primaryEngine?: { mode?: string; deviceId?: string; strictNoFallback?: boolean; model?: string } };
    };
    expect(syncedKb.bridge?.primaryEngine?.mode).toBe('device');
    expect(syncedKb.bridge?.primaryEngine?.deviceId).toBe('55555555-5555-4555-8555-555555555555');
    expect(syncedKb.bridge?.primaryEngine?.strictNoFallback).toBe(true);
    expect(syncedKb.bridge?.primaryEngine?.model).toBe('gemini-4-neon-xhigh');

    const exportedBack = await exportWorkspaceBundle(caller);
    expect(exportedBack.primaryEngine?.mode).toBe('device');
    expect(exportedBack.results[0]?.step_id).toBe('s1');
    expect(JSON.stringify(exportedBack)).not.toContain('tokenHash');
  });

  it('跨端记忆收敛更新完整保留 target 与 step_id，且显式清空的空字符串不会被旧值复活', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const memId = '66666666-6666-4666-8666-666666666666';
    const incomingBundle = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T18:00:00Z',
      sourceEdition: 'local',
      folders: [],
      materials: [],
      playbooks: [],
      skills: [],
      memories: [
        {
          id: memId,
          rule: '首段直接给报价范围',
          said: '',
          rationale: '',
          status: 'adopted',
          enabled: true,
          target: 'sop',
          category: '表达语气',
          playbook_title: '',
          step_id: 'step-2',
          step_title: '',
          target_ref: '',
          source: 'owner',
          evidence: null,
          updated_at: '2026-12-09T18:00:00Z',
        },
      ],
      tasks: [],
      results: [],
      conflicts: [],
    });

    const plan = planWorkspaceBundleImport(
      incomingBundle,
      {
        folders: [],
        materials: [],
        playbooks: [],
        skills: [],
        memories: [
          {
            id: memId,
            rule: '首段直接给报价范围',
            said: '旧原话不应复活',
            rationale: '旧理由不应复活',
            status: 'pending',
            enabled: true,
            target: 'preference',
            category: '其他',
            playbook_title: '旧 SOP 名称',
            step_id: 'step-old',
            step_title: '旧步骤名称',
            target_ref: 'old-ref',
            updated_at: '2026-12-09T10:00:00Z',
          },
        ],
        tasks: [],
        results: [],
        conflicts: [],
      },
      { mode: 'converge' },
    );

    expect(plan.memoriesToUpdate).toHaveLength(1);
    expect(plan.memoriesToUpdate[0]).toMatchObject({
      id: memId,
      target: 'sop',
      step_id: 'step-2',
      said: '',
      rationale: '',
      playbook_title: '',
      step_title: '',
      target_ref: '',
      status: 'adopted',
    });

    const { caller, tables } = createInMemoryCaller();
    tables['workbench_memories'] = [
      {
        id: memId,
        owner_id: 'u1',
        rule: '首段直接给报价范围',
        said: '旧原话不应复活',
        rationale: '旧理由不应复活',
        status: 'pending',
        confirmed_at: null,
        enabled: true,
        target: 'preference',
        category: '其他',
        playbook_id: null,
        playbook_title: '旧 SOP 名称',
        step_id: 'step-old',
        step_title: '旧步骤名称',
        target_ref: 'old-ref',
        source: 'owner',
        evidence: null,
        updated_at: '2026-12-09T10:00:00Z',
      },
    ];

    await applyWorkspaceBundleImport(caller, incomingBundle, { mode: 'converge' });
    const updatedRow = tables['workbench_memories'][0];
    expect(updatedRow).toMatchObject({
      id: memId,
      target: 'sop',
      step_id: 'step-2',
      said: '',
      rationale: '',
      playbook_title: '',
      step_title: '',
      target_ref: '',
      status: 'adopted',
    });
  });
});
