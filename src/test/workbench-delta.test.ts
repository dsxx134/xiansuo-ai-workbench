import { describe, expect, it } from 'vitest';
import { MAX_CHARS } from '@/lib/knowledge';
import { agentSyncWorkbenchDelta } from '@/lib/agent-api.server';
import syncWorkbenchDelta from '@/lib/mcp/tools/sync-workbench-delta';
import {
  appendKnowledgeContent,
  formatSyncReceipt,
  hasAnyDelta,
  workbenchDeltaInputSchema,
} from '@/lib/workbench-delta';

function createFakeDeltaCaller() {
  const materials = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'knowledge',
      title: '产品与报价口径',
      category: '我的业务/产品',
      path: '',
      source: '',
      content: '基础版 1980 元/年',
      deleted_at: null as string | null,
      created_at: '2026-12-08T08:00:00Z',
      updated_at: '2026-12-08T08:00:00Z',
    },
  ];
  const memories = [
    {
      id: '22222222-2222-4222-8222-222222222222',
      rule: '禁止出现内部测试编号',
      said: '别带内部编号',
      rationale: '影响客户观感',
      status: 'pending',
      target: 'preference',
      category: '文案与排版',
      playbook_id: null,
      playbook_title: '',
      step_title: '',
      target_ref: '',
      task_id: null,
      source: 'agent',
      remark_id: null,
      evidence: null,
      updated_at: '2026-12-08T08:00:00Z',
    },
  ];
  const tasks: { id: string; title: string; state: unknown; updated_at: string }[] = [];
  const settingsKb: Record<string, unknown> = { folders: ['我的业务/产品'] };
  let seq = 10;
  const nextId = () => `99999999-9999-4999-8999-${String(seq++).padStart(12, '0')}`;

  function buildQuery(table: string) {
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Record<string, unknown> = {};
    const filters: ((row: Record<string, unknown>) => boolean)[] = [];

    const rowsForTable = (): Record<string, unknown>[] => {
      if (table === 'workbench_materials') return materials as unknown as Record<string, unknown>[];
      if (table === 'workbench_memories') return memories as unknown as Record<string, unknown>[];
      if (table === 'workbench_tasks') return tasks as unknown as Record<string, unknown>[];
      if (table === 'workbench_playbooks') return [];
      if (table === 'workbench_skills') return [];
      if (table === 'workbench_settings') return [{ owner_id: 'u1', kb: settingsKb }];
      return [];
    };

    const run = () => {
      const store = rowsForTable();
      if (op === 'insert') {
        const now = new Date().toISOString();
        const row = {
          id: nextId(),
          created_at: now,
          updated_at: now,
          path: '',
          source: '',
          category: '',
          ...payload,
        };
        store.push(row);
        return [row];
      }
      if (op === 'update') {
        const matched = store.filter((r) => filters.every((fn) => fn(r)));
        for (const r of matched) {
          Object.assign(r, payload, { updated_at: new Date().toISOString() });
        }
        return matched;
      }
      return store.filter((r) => filters.every((fn) => fn(r)));
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: Record<string, unknown>) => {
        op = 'insert';
        payload = v;
        return chain;
      },
      update: (v: Record<string, unknown>) => {
        op = 'update';
        payload = v;
        return chain;
      },
      upsert: (v: Record<string, unknown>) => {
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
      not: (col: string, _op: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) !== val);
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      range: () => chain,
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      single: async () => {
        const first = run()[0];
        return first ? { data: first, error: null } : { data: null, error: { message: 'not found' } };
      },
      then: (resolve: (res: { data: Record<string, unknown>[]; error: null }) => void) =>
        resolve({ data: run(), error: null }),
    };
    return chain;
  }

  return {
    caller: { db: { from: (t: string) => buildQuery(t) }, userId: 'u1' } as never,
    materials,
    memories,
    tasks,
  };
}

describe('增量回写纯规则与格式校验', () => {
  it('appendKnowledgeContent 支持正常追加、去重跳过与超长截断保尾', () => {
    const first = appendKnowledgeContent('已有正文', '新增口径 2980', '2026-12-09');
    expect(first.duplicate).toBe(false);
    expect(first.content).toContain('已有正文');
    expect(first.content).toContain('[2026-12-09]\n新增口径 2980');

    const dup = appendKnowledgeContent(first.content, '新增口径 2980', '2026-12-09');
    expect(dup.duplicate).toBe(true);

    const huge = '旧内容'.repeat(Math.ceil(MAX_CHARS / 2));
    const capped = appendKnowledgeContent(huge, '最新核心卖点');
    expect(capped.duplicate).toBe(false);
    expect(capped.content.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(capped.content.endsWith('最新核心卖点')).toBe(true);
  });

  it('workbenchDeltaInputSchema 与 hasAnyDelta/formatSyncReceipt 输出可读回执', () => {
    const empty = workbenchDeltaInputSchema.parse({});
    expect(hasAnyDelta(empty)).toBe(false);

    const receipt = formatSyncReceipt({
      ok: true,
      summary: '同步完成',
      applied: {
        knowledge: [{ id: 'k1', title: '客户画像', mode: 'create', folder: '我的业务/客户' }],
        tuning: [{ id: 'm1', rule: '开头先给结论', target: 'preference', signal: 'negative' }],
        tasks: [{ id: 't1', title: '周五沙龙邀约', mode: 'create', revision: 0 }],
      },
      skipped: ['调优「重复规则」已存在'],
      errors: [],
    });
    expect(receipt).toContain('**工作台同步回执**');
    expect(receipt).toContain('新建《客户画像》（我的业务/客户）');
    expect(receipt).toContain('待确认');
    expect(receipt).toContain('新建待确认任务「周五沙龙邀约」');
    expect(receipt).toContain('已跳过');
  });
});

describe('agentSyncWorkbenchDelta 单次聚合回写', () => {
  it('MCP 工具注册为非破坏性聚合同步工具', () => {
    expect(syncWorkbenchDelta.name).toBe('sync_workbench_delta');
    expect(syncWorkbenchDelta.annotations?.destructiveHint).toBe(false);
  });

  it('空增量直接拒绝', async () => {
    const { caller } = createFakeDeltaCaller();
    await expect(agentSyncWorkbenchDelta(caller, {})).rejects.toThrow('请至少提供一项');
  });

  it('一次调用完成知识库新建/追加去重、待确认调优与新建待确认任务，且单项失败不阻断其余增量', async () => {
    const { caller, materials, memories, tasks } = createFakeDeltaCaller();

    const res = await agentSyncWorkbenchDelta(caller, {
      summary: '同步客户报价与风格规则',
      knowledge_updates: [
        { mode: 'create', title: '陪跑营定价', content: '年度陪跑 9800', category: '我的业务/产品' },
        { mode: 'append', id: '11111111-1111-4111-8111-111111111111', content: '基础版 1980 元/年' },
        { mode: 'append', id: '11111111-1111-4111-8111-111111111111', content: '高阶版 4980 元/年' },
        { mode: 'append', id: '33333333-3333-4333-8333-333333333333', content: '不存在的文件' },
      ],
      tuning_notes: [
        { rule: '禁止出现内部测试编号', target: 'preference', said: '别带编号' },
        { rule: '朋友圈开头不超过两行', target: 'preference', said: '开头短一点', signal: 'negative' },
      ],
      task_updates: [{ mode: 'create', input: '把陪跑营报价同步到朋友圈日更' }],
    });

    expect(res.ok).toBe(false);
    expect(res.errors).toHaveLength(1);
    expect(res.applied.knowledge.map((k) => k.mode)).toEqual(['create', 'append']);
    expect(res.applied.tuning).toHaveLength(1);
    expect(res.applied.tasks).toHaveLength(1);
    expect(res.skipped.length).toBeGreaterThanOrEqual(2);
    expect(materials).toHaveLength(2);
    expect(materials[0]?.content).toContain('高阶版 4980 元/年');
    expect(memories).toHaveLength(2);
    expect(tasks).toHaveLength(1);
    expect(res.receipt_markdown).toContain('**工作台同步回执**');
    expect(res.receipt_markdown).toContain('未完成');
  });
});
