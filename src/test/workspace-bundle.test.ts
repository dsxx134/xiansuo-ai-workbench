import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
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
    let op: 'select' | 'insert' | 'upsert' = 'select';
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

describe('全工作台快照包（.xiansuo.zip）编解码与幂等合并', () => {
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
});
