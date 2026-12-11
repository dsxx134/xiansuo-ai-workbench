import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BLOCKER_TRIAGE_PROTOCOL,
  GOAL_LOOP_EXECUTION_PROTOCOL,
  SKILL_REFERENCE_PATH_DECLARATION,
  STEP_RULES,
  STEP_SYSTEM_PROMPT,
} from '@/lib/ai-prompt-contracts';
import {
  AgentError,
  agentClaimStep,
  agentClaimUnderstanding,
  agentDraftSop,
  agentFailTaskWork,
  agentGetSop,
  agentGetTask,
  agentSubmitStepOutput,
  agentSubmitUnderstanding,
} from '@/lib/agent-api.server';
import {
  claimNextJobForDevice,
  completeBridgeBodySchema,
  completeBridgeJob,
  dispatchTaskReviseToDevice,
  dispatchTaskStepToDevice,
  dispatchTaskUnderstandToDevice,
} from '@/lib/bridge-dispatch.server';
import {
  auditAcceptanceRubric,
  classifyBlockerReport,
  detectFalseBlockerQuestions,
  type ExecutionStyle,
} from '@/lib/goal-loop-contract';
import draftSopTool from '@/lib/mcp/tools/draft-sop';
import failTaskWorkTool from '@/lib/mcp/tools/fail-task-work';
import submitStepOutputTool from '@/lib/mcp/tools/submit-step-output';
import submitTaskUnderstandingTool from '@/lib/mcp/tools/submit-task-understanding';
import {
  getMetricsSnapshot,
  recordMetricEvent,
  resetMetricsForTest,
} from '@/lib/observability.server';
import { auditStepOutputQuality } from '@/lib/step-output-validator';
import {
  applyAction,
  initialTask,
  normalizeSteps,
  type TaskState,
  type WorkflowStep,
} from '@/lib/workbench-engine';

const mockAskJson = vi.fn();

vi.mock('@/lib/model.server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model.server')>();
  return {
    ...actual,
    askJson: (...args: unknown[]) => mockAskJson(...args),
  };
});

import { runStepResponse, understandResponse } from '@/lib/workbench-ai.server';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const PLAYBOOK_ID = '22222222-2222-4222-8222-222222222222';
const MAT_ID = '33333333-3333-4333-8333-333333333333';
const SKILL_ID = '44444444-4444-4444-8444-444444444444';

function makeStep(id: string, overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id,
    title: `步骤 ${id}`,
    detail: '基于已有资料与只读能力完成交付初稿并自检',
    kind: 'work',
    requiresConfirmation: true,
    pauseOnQuestion: false,
    needs: [],
    ask: '',
    output: '内容',
    outputName: '成稿',
    outputPath: '内容素材/朋友圈',
    skill: null,
    ...overrides,
  };
}

function makeClaimedRunningTask(stepOverrides: Partial<WorkflowStep> = {}): TaskState {
  const step = makeStep('s1', stepOverrides);
  let state = initialTask('写一条获客朋友圈文案', {
    steps: [step],
    playbookId: PLAYBOOK_ID,
    playbookTitle: '朋友圈日更',
  });
  state = applyAction(state, {
    type: 'understood',
    payload: {
      goal: '产出一版可直接发布的获客朋友圈文案',
      materials: ['业务定位与定价表'],
      deliverables: ['1 条朋友圈成稿'],
      question: null,
      questionWhy: '',
      options: [],
      basis: '沿用已有 SOP',
      materialIds: [MAT_ID],
    },
  });
  state = applyAction(state, { type: 'start' });
  state = applyAction(state, { type: 'tick' });
  state = applyAction(state, { type: 'claim', target: 's1' });
  return state;
}

function makeTaskFakeDb(
  initialState: TaskState,
  opts: {
    materials?: { id: string; kind: string; category: string; title: string; content: string }[];
    skills?: { id: string; name: string; description: string; content: string }[];
  } = {},
) {
  const materials = opts.materials ?? [
    {
      id: MAT_ID,
      kind: 'business',
      category: '我的业务',
      title: '产品与报价说明',
      content: 'AI 工作台年度会员 1999 元/年，包含部署陪跑与真实交付案例。',
    },
  ];
  const skills = opts.skills ?? [];
  const taskRow = {
    id: TASK_ID,
    owner_id: 'u1',
    title: '获客朋友圈任务',
    project: '内容获客',
    priority: 'high',
    horizon: 'short',
    revision: 0,
    state: initialState as unknown,
    created_at: '2026-12-10T08:00:00Z',
    updated_at: '2026-12-10T08:00:00Z',
  };

  const makeQuery = (table: string) => {
    let patch: Record<string, unknown> | null = null;
    const chain: Record<string, unknown> = {
      select: () => chain,
      update: (p: Record<string, unknown>) => {
        patch = p;
        return chain;
      },
      insert: () => chain,
      eq: () => chain,
      neq: () => chain,
      in: () => chain,
      is: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => {
        if (table === 'workbench_tasks') return { data: taskRow, error: null };
        if (table === 'workbench_settings') return { data: { kb: {} }, error: null };
        if (table === 'workbench_skills') return { data: skills[0] ?? null, error: null };
        return { data: null, error: null };
      },
      then: (resolve: (v: { data: unknown; error: null }) => void) => {
        if (table === 'workbench_tasks' && patch) {
          Object.assign(taskRow, patch);
          return resolve({ data: [taskRow], error: null });
        }
        if (table === 'workbench_tasks') return resolve({ data: [taskRow], error: null });
        if (table === 'workbench_materials') return resolve({ data: materials, error: null });
        if (table === 'workbench_skills') return resolve({ data: skills, error: null });
        if (table === 'workbench_memories') return resolve({ data: [], error: null });
        if (table === 'workbench_remarks') return resolve({ data: [], error: null });
        if (table === 'workbench_playbooks') return resolve({ data: [], error: null });
        if (table === 'workbench_versions') return resolve({ data: [], error: null });
        return resolve({ data: [], error: null });
      },
    };
    return chain;
  };

  const db = {
    from: (table: string) => makeQuery(table),
    rpc: async (fn: string, args: { p_revision: number; p_state: TaskState }) => {
      if (fn === 'apply_workbench_task') {
        if (args.p_revision !== taskRow.revision) {
          return { data: null, error: { message: '版本冲突' } };
        }
        taskRow.state = args.p_state;
        taskRow.revision += 1;
        return { data: taskRow.revision, error: null };
      }
      return { data: null, error: { message: 'unsupported rpc' } };
    },
  };

  return { db, taskRow, caller: { db: db as never, userId: 'u1' } as never };
}

beforeEach(() => {
  resetMetricsForTest(1_700_000_000_000);
  mockAskJson.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMetricsForTest();
});

describe('三级阻塞分流判定（classifyBlockerReport）', () => {
  it('L1 path_blocked 拒绝暂停，判定为假阻塞并给出备选绕路建议', () => {
    const decision = classifyBlockerReport({
      message: '飞书多维表格接口超时',
      blockerTier: 'path_blocked',
      attemptedPaths: ['connector.feishu_read'],
    });
    expect(decision.tier).toBe('path_blocked');
    expect(decision.isFalseBlocker).toBe(true);
    expect(decision.allowPause).toBe(false);
    expect(decision.bypassSuggestion).toContain('list_capabilities');
  });

  it('L2 quality_gap 拒绝暂停，判定为假阻塞并要求单步内部自检返工', () => {
    const decision = classifyBlockerReport({
      message: '初稿字数偏长且未覆盖价格口径',
      blockerTier: 'quality_gap',
    });
    expect(decision.tier).toBe('quality_gap');
    expect(decision.isFalseBlocker).toBe(true);
    expect(decision.allowPause).toBe(false);
    expect(decision.bypassSuggestion).toContain('submit_step_output');
  });

  it('单工具报错且 attempted_paths 为空时识别为假阻塞；显式 true_blocker 禁止暂停，旧调用省略 tier 保持兼容暂停', () => {
    const disguised = classifyBlockerReport({
      message: 'command not found: feishu-cli (exit code 127)',
      blockerTier: 'true_blocker',
      attemptedPaths: [],
    });
    expect(disguised.tier).toBe('path_blocked');
    expect(disguised.isFalseBlocker).toBe(true);
    expect(disguised.allowPause).toBe(false);

    const legacy = classifyBlockerReport({
      message: '脚本报错 ENOENT 找不到文件',
    });
    expect(legacy.tier).toBe('path_blocked');
    expect(legacy.isFalseBlocker).toBe(true);
    expect(legacy.allowPause).toBe(true);
  });

  it('已尝试 >= 2 条备选路径或触及人类红线/授权登录时，确认为 L3 true_blocker 并允许暂停', () => {
    const exhausted = classifyBlockerReport({
      message: '飞书接口超时，且知识库与历史成果均无该客户最新报价',
      blockerTier: 'true_blocker',
      attemptedPaths: ['connector.feishu_read', 'kb.search_full'],
    });
    expect(exhausted.tier).toBe('true_blocker');
    expect(exhausted.isFalseBlocker).toBe(false);
    expect(exhausted.allowPause).toBe(true);

    const humanRedline = classifyBlockerReport({
      message: '涉及对外发布及报价拍板，需要老板确认且账号未登录需要扫码',
      blockerTier: 'true_blocker',
      attemptedPaths: [],
    });
    expect(humanRedline.tier).toBe('true_blocker');
    expect(humanRedline.isFalseBlocker).toBe(false);
    expect(humanRedline.allowPause).toBe(true);
  });
});

describe('步骤产出自检审计（falseBlockerQuestions 与 acceptanceRubric）', () => {
  it('通过 auditStepOutputQuality 检出假阻塞提问与未覆盖的验收标准，并保持软告警不误伤正常产出', () => {
    expect(detectFalseBlockerQuestions(['请补充关联资料文件', '本次活动面向老客户还是新客户？'])).toEqual([
      '请补充关联资料文件',
    ]);

    const rubricRes = auditAcceptanceRubric(
      [{ title: '获客朋友圈', body: '真实客户案例：上周帮一家咨询团队跑通交付闭环，首行直出可用文案。' }],
      ['包含真实客户案例', '给出明确年度会员价格', '严禁编造数据'],
    );
    expect(rubricRes.totalCriteria).toBe(3);
    expect(rubricRes.uncoveredCriteria).toEqual(['给出明确年度会员价格']);

    const auditedBad = auditStepOutputQuality(
      [
        {
          title: '朋友圈初稿',
          body: '上周复盘了一套增长打法，具体价格【待补充：会员报价】。',
        },
      ],
      ['请补充关联资料文件，系统里没挂载请补充'],
      {
        acceptanceRubric: ['包含真实客户案例', '严禁编造数据'],
      },
    );
    expect(auditedBad.falseBlockerQuestions).toEqual(['请补充关联资料文件，系统里没挂载请补充']);
    expect(auditedBad.rubricUncovered).toEqual(['包含真实客户案例']);
    expect(auditedBad.warnings.some((w) => w.includes('假阻塞提问'))).toBe(true);
    expect(auditedBad.warnings.some((w) => w.includes('步骤验收标准'))).toBe(true);

    const auditedClean = auditStepOutputQuality(
      [
        {
          title: '朋友圈成稿',
          body: '真实客户案例：一家一人公司用 AI 工作台年度会员 1999 元跑通周更内容与交付闭环。',
        },
      ],
      [],
      {
        acceptanceRubric: ['包含真实客户案例', '包含 1999 元价格口径', '严禁编造数据'],
      },
    );
    expect(auditedClean.falseBlockerQuestions).toEqual([]);
    expect(auditedClean.rubricUncovered).toEqual([]);
    expect(auditedClean.warnings).toEqual([]);
  });
});

describe('可观测性自治指标（observability.server.ts aiAutonomy）', () => {
  it('初始化归零、准确计数 pathBypasses / falseBlockers / selfCheckRetries 并在 resetMetricsForTest 后归零', () => {
    expect(getMetricsSnapshot().aiAutonomy).toEqual({
      pathBypasses: 0,
      falseBlockers: 0,
      selfCheckRetries: 0,
    });

    recordMetricEvent('ai_path_bypass');
    recordMetricEvent('ai_path_bypass');
    recordMetricEvent('ai_false_blocker');
    recordMetricEvent('ai_self_check_retry');
    recordMetricEvent('ai_self_check_retry');
    recordMetricEvent('ai_self_check_retry');

    expect(getMetricsSnapshot().aiAutonomy).toEqual({
      pathBypasses: 2,
      falseBlockers: 1,
      selfCheckRetries: 3,
    });

    resetMetricsForTest(1_700_000_000_000);
    expect(getMetricsSnapshot().aiAutonomy).toEqual({
      pathBypasses: 0,
      falseBlockers: 0,
      selfCheckRetries: 0,
    });
  });
});

describe('MCP 阻塞分流与自治遥测（agentFailTaskWork & agentSubmitStepOutput）', () => {
  it('agentFailTaskWork 拦截 path_blocked 与 quality_gap：不暂停任务、保留 working 锁、累计 falseBlockers 并输出无 PII 日志', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { caller, taskRow } = makeTaskFakeDb(makeClaimedRunningTask());

    await expect(
      agentFailTaskWork(caller, {
        taskId: TASK_ID,
        revision: 0,
        message: '飞书接口超时（敏感客户名张三绝不能进日志）',
        blockerTier: 'path_blocked',
        attemptedPaths: ['connector.feishu_read'],
      }),
    ).rejects.toThrow(/list_capabilities|绕路/);

    // 未暂停且锁保持认领态
    const stateAfterL1 = taskRow.state as TaskState;
    expect(stateAfterL1.paused).toBe(false);
    expect(stateAfterL1.working).toBe('s1');
    expect(taskRow.revision).toBe(0);

    await expect(
      agentFailTaskWork(caller, {
        taskId: TASK_ID,
        revision: 0,
        message: '草稿验收项未覆盖完',
        blockerTier: 'quality_gap',
      }),
    ).rejects.toThrow(AgentError);

    expect((taskRow.state as TaskState).paused).toBe(false);
    expect((taskRow.state as TaskState).working).toBe('s1');
    expect(getMetricsSnapshot().aiAutonomy.falseBlockers).toBe(2);

    const parsedLogs = warnSpy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    const mcpFalseLogs = parsedLogs.filter((l) => l['event'] === 'mcp.false_blocker');
    expect(mcpFalseLogs).toHaveLength(2);
    expect(mcpFalseLogs[0]).toMatchObject({
      event: 'mcp.false_blocker',
      tier: 'path_blocked',
      attemptedCount: 1,
      allowPause: false,
    });
    expect(JSON.stringify(mcpFalseLogs)).not.toContain('张三');
  });

  it('agentFailTaskWork 放行带 >=2 条 attempted_paths 的 true_blocker 并暂停任务返回 triage 信息', async () => {
    const { caller, taskRow } = makeTaskFakeDb(makeClaimedRunningTask());

    const res = await agentFailTaskWork(caller, {
      taskId: TASK_ID,
      revision: 0,
      message: '飞书接口超时且全库检索无该客户合同',
      blockerTier: 'true_blocker',
      attemptedPaths: ['connector.feishu_read', 'kb.search_full'],
    });

    expect(res.paused).toBe(true);
    expect((taskRow.state as TaskState).working).toBeNull();
    expect(res.attempted_paths_count).toBe(2);
    expect(res.triage).toMatchObject({
      tier: 'true_blocker',
      isFalseBlocker: false,
      allowPause: true,
    });
    expect(getMetricsSnapshot().aiAutonomy.falseBlockers).toBe(0);
  });

  it('agentFailTaskWork 对省略 blocker_tier 的旧调用保持向后兼容暂停，同时记假阻塞遥测', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { caller, taskRow } = makeTaskFakeDb(makeClaimedRunningTask());

    const res = await agentFailTaskWork(caller, {
      taskId: TASK_ID,
      revision: 0,
      message: '本地采集接口超时',
    });

    expect(res.paused).toBe(true);
    expect((taskRow.state as TaskState).working).toBeNull();
    expect(res.triage.isFalseBlocker).toBe(true);
    expect(getMetricsSnapshot().aiAutonomy.falseBlockers).toBe(1);
  });

  it('agentSubmitStepOutput 记录 bypassedPaths 与 selfCheckRounds 指标并透出 acceptanceRubric 自治审计结果', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const claimed = makeClaimedRunningTask({
      goal: '产出带真实案例和价格口径的朋友圈文案',
      acceptance: ['包含真实客户案例', '包含年度会员价格'],
    });
    const { caller } = makeTaskFakeDb(claimed);

    const res = await agentSubmitStepOutput(caller, {
      taskId: TASK_ID,
      revision: 0,
      stepId: 's1',
      title: '获客朋友圈成稿',
      summary: '一版带真实案例的朋友圈文案',
      items: [
        {
          title: '周四朋友圈',
          body: '真实客户案例：一家咨询工作室上周用这套方法把内容生产提效 3 倍，具体报价【待补充：年度会员价格】。',
          materialIds: [MAT_ID],
        },
      ],
      questions: ['请补充关联资料文件'],
      agentName: 'Antigravity',
      bypassedPaths: ['connector.feishu_read -> kb.search_full'],
      selfCheckRounds: 2,
    });

    expect(res.status).toBe('waiting');
    expect(res.autonomy).toEqual({
      bypassedPaths: ['connector.feishu_read -> kb.search_full'],
      selfCheckRounds: 2,
      rubricUncovered: [],
      falseBlockerQuestions: ['请补充关联资料文件'],
    });
    expect(getMetricsSnapshot().aiAutonomy).toEqual({
      pathBypasses: 1,
      falseBlockers: 1,
      selfCheckRetries: 1,
    });
    const warned = warnSpy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(warned.some((l) => l['event'] === 'ai.false_blocker_question' && l['count'] === 1)).toBe(true);
  });

  it('agentClaimStep 返回步骤 goal / acceptance / execution_style，且 MCP 工具 schema 兼容新旧参数', async () => {
    let s = initialTask('写获客朋友圈', {
      steps: [
        makeStep('s1', {
          goal: '交付一版可直接发圈的案例文案',
          acceptance: ['首行直出正文', '含客户原话'],
          executionStyle: 'goal_loop',
        }),
      ],
      playbookId: PLAYBOOK_ID,
      playbookTitle: '朋友圈日更',
    });
    s = applyAction(s, {
      type: 'understood',
      payload: {
        goal: '发圈',
        materials: [],
        deliverables: ['文案'],
        question: null,
        questionWhy: '',
        options: [],
        basis: '已有 SOP',
        materialIds: [MAT_ID],
      },
    });
    s = applyAction(s, { type: 'start' });
    const { caller } = makeTaskFakeDb(s);

    const claimed = await agentClaimStep(caller, { taskId: TASK_ID, revision: 0 });
    expect(claimed.step.goal).toBe('交付一版可直接发圈的案例文案');
    expect(claimed.step.acceptance).toEqual(['首行直出正文', '含客户原话']);
    expect(claimed.step.execution_style).toBe('goal_loop');

    // fail_task_work schema 兼容新字段与旧调用
    const failSchema = z.object(failTaskWorkTool.inputSchema);
    expect(failSchema.safeParse({ task_id: TASK_ID, revision: 1, message: '缺少最终决策' }).success).toBe(true);
    expect(
      failSchema.safeParse({
        task_id: TASK_ID,
        revision: 1,
        message: '接口报错',
        blocker_tier: 'path_blocked',
        attempted_paths: ['connector.feishu_read'],
      }).success,
    ).toBe(true);
    expect(
      failSchema.safeParse({
        task_id: TASK_ID,
        revision: 1,
        message: '非法 tier',
        blocker_tier: 'invalid_tier',
      }).success,
    ).toBe(false);

    // submit_step_output schema 兼容新字段与旧调用
    const submitSchema = z.object(submitStepOutputTool.inputSchema);
    expect(
      submitSchema.safeParse({
        task_id: TASK_ID,
        revision: 2,
        step_id: 's1',
        title: '成稿',
        items: [{ title: '卡1', body: '正文' }],
      }).success,
    ).toBe(true);
    expect(
      submitSchema.safeParse({
        task_id: TASK_ID,
        revision: 2,
        step_id: 's1',
        title: '成稿',
        items: [{ title: '卡1', body: '正文' }],
        bypassed_paths: ['kb.search_full'],
        self_check_rounds: 2,
      }).success,
    ).toBe(true);
  });
});

describe('提示词契约一致性（ai-prompt-contracts.mjs）', () => {
  it('包含 Goal-First、Reference Path、三级阻塞分流，同时完整保留防反复追问红线', () => {
    expect(SKILL_REFERENCE_PATH_DECLARATION).toContain('参考');
    expect(GOAL_LOOP_EXECUTION_PROTOCOL).toContain('探索 → 执行 → 交付前自检');
    expect(BLOCKER_TRIAGE_PROTOCOL).toContain('L1 路径受阻');
    expect(BLOCKER_TRIAGE_PROTOCOL).toContain('L2 质量未达标');
    expect(BLOCKER_TRIAGE_PROTOCOL).toContain('L3 真阻塞');

    expect(STEP_SYSTEM_PROMPT).toContain('目标优先与自主循环总原则');
    expect(STEP_SYSTEM_PROMPT).toContain(GOAL_LOOP_EXECUTION_PROTOCOL);
    expect(STEP_SYSTEM_PROMPT).toContain(BLOCKER_TRIAGE_PROTOCOL);

    // 完整保留防反复追问规则
    expect(STEP_SYSTEM_PROMPT).toContain('前面已经问过老板的问题');
    expect(STEP_SYSTEM_PROMPT).toContain('重做');
    expect(STEP_SYSTEM_PROMPT).toContain('questions 置为空数组');
    expect(STEP_SYSTEM_PROMPT).not.toContain('“缺少的资料类别”不为空时，在 questions 里提醒需要补哪类资料');

    // STEP_RULES 引导粗颗粒里程碑与 goal/acceptance 字段
    expect(STEP_RULES).toContain('goal');
    expect(STEP_RULES).toContain('acceptance');
    expect(STEP_RULES).toContain('连续 3 个以上');
  });
});

describe('内置运行时提示词重构与假阻塞审计（workbench-ai.server.ts）', () => {
  it('runStepResponse 注入步骤目标/执行风格/验收标准、重构 Skill 为参考路径声明、注入只读原子能力目录并记录假阻塞提问指标', async () => {
    const prevAuthMode = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    let capturedUserPayload: Record<string, unknown> | null = null;
    mockAskJson.mockImplementation(async (opts: { user: Record<string, unknown> }) => {
      capturedUserPayload = opts.user;
      return {
        title: '获客朋友圈成稿',
        summary: '结合业务资料产出的朋友圈文案',
        items: [
          {
            title: '周四朋友圈',
            body: '今天复盘一人公司交付效率，具体客户名单【待补充：客户名单】。',
            sources: [1],
          },
        ],
        questions: ['请补充关联资料文件'],
      };
    });

    try {
      const step = makeStep('s1', {
        goal: '交出一版可直接发布的朋友圈获客文案',
        acceptance: ['包含真实客户案例', '给出行动引导'],
        executionStyle: 'goal_loop',
        skill: { id: SKILL_ID, name: '朋友圈大白话写法' },
        skills: [{ id: SKILL_ID, name: '朋友圈大白话写法' }],
      });
      let state = initialTask('写一条获客朋友圈', {
        steps: [step],
        playbookId: PLAYBOOK_ID,
        playbookTitle: '朋友圈日更',
      });
      state = applyAction(state, {
        type: 'understood',
        payload: {
          goal: '产出朋友圈文案',
          materials: [],
          deliverables: ['朋友圈文案'],
          question: null,
          questionWhy: '',
          options: [],
          basis: '已有 SOP',
          materialIds: [MAT_ID],
        },
      });
      state = applyAction(state, { type: 'start' });
      state = applyAction(state, { type: 'tick' });

      const { db } = makeTaskFakeDb(state, {
        skills: [
          {
            id: SKILL_ID,
            name: '朋友圈大白话写法',
            description: '大白话写朋友圈',
            content: '## 目标\n用大白话写朋友圈\n## 参考路径\n先讲故事再讲方法',
          },
        ],
      });

      const callerMod = await import('@/lib/caller.server');
      vi.spyOn(callerMod, 'resolveCaller').mockResolvedValue({ db: db as never, userId: 'u1' });

      const req = new Request('http://127.0.0.1:3000/api/run-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3000' },
        body: JSON.stringify({ id: TASK_ID, revision: 0, allowBuiltinFallback: true }),
      });

      const res = await runStepResponse(req);
      expect(res.status).toBe(200);
      const sseBody = await res.text();
      expect(sseBody).toContain('event: done');

      expect(capturedUserPayload).not.toBeNull();
      const stepInfo = capturedUserPayload!['现在要做的这一步'] as Record<string, unknown>;
      expect(stepInfo['目标']).toBe('交出一版可直接发布的朋友圈获客文案');
      expect(String(stepInfo['执行风格'])).toContain('目标优先自主循环');
      expect(stepInfo['验收标准']).toEqual(['包含真实客户案例', '给出行动引导']);

      // Skill 已重构为参考路径而非“必须遵守”
      expect(capturedUserPayload!['这一步必须遵守的 Skill 规范']).toBeUndefined();
      const skillBlock = capturedUserPayload![
        '这一步可参考的 Skill（目标、验收标准、红线与可选参考路径）'
      ] as Record<string, unknown>;
      expect(skillBlock).toBeDefined();
      expect(skillBlock['参考路径声明']).toBe(SKILL_REFERENCE_PATH_DECLARATION);
      expect(skillBlock['名称']).toBe('朋友圈大白话写法');

      // 内置模型直出（hasMcp=false）仅注入 builtin 原子能力，绝不误广告 MCP 工具
      const capList = capturedUserPayload!['可用只读原子能力目录'] as Array<{ id: string }>;
      expect(Array.isArray(capList)).toBe(true);
      expect(capList.map((c) => c.id)).toEqual([
        'media.reuse_replay_snapshot',
        'quality.rubric_and_conflict_check',
      ]);
      expect(capList.some((c) => c.id === 'kb.search_full')).toBe(false);

      // 假阻塞提问被审计捕获并计入 aiAutonomy.falseBlockers
      expect(getMetricsSnapshot().aiAutonomy.falseBlockers).toBe(1);
    } finally {
      if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuthMode;
    }
  });

  it('understandResponse 在新拟 SOP 步骤时保留可选 goal 与 acceptance 并通过 normalizeSteps 清洗', async () => {
    const prevAuthMode = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    let capturedSchema: Record<string, unknown> | null = null;
    mockAskJson.mockImplementation(
      async (opts: { schema: Record<string, unknown>; parse: (v: unknown) => unknown }) => {
        capturedSchema = opts.schema;
        return opts.parse({
          title: '制定本周短视频选题',
          goal: '产出 5 条获客短视频选题并等待机主确认',
          known: ['已有年度会员业务资料'],
          deliverables: ['5 条短视频选题卡'],
          playbook: null,
          adapt: false,
          sop_why: '当前没有适配短视频选题的已有做法',
          execution_mode: 'sop',
          sop_title: '公域获客短视频选题与脚本制作',
          proposed_skills: [],
          steps: [
            {
              title: '定本周获客选题与钩子',
              detail: '基于知识库痛点与案例自主筛选并输出 5 条选题卡',
              goal: '产出 5 条带真实案例切入角度的获客短视频选题',
              acceptance: ['每条选题带明确受众痛点', '每条选题含可直接口播的开场第一句', '   '],
              kind: 'work',
              requiresConfirmation: true,
              pauseOnQuestion: false,
              needs: ['business', 'knowledge'],
              output: '内容',
              ask: '',
              outputName: '获客短视频选题',
              outputPath: '内容素材/短视频',
              skill_ids: [],
            },
          ],
          material_ids: [MAT_ID],
          question: null,
          question_why: '',
          options: [],
          more_questions: [],
          project: '内容获客',
          priority: 'high',
          horizon: 'short',
          known_basis: [{ i: 1, from: 'material', material_ids: [MAT_ID] }],
          ask_checks: [],
        });
      },
    );

    try {
      const init = initialTask('帮我出本周 5 条获客短视频选题', {});
      const { db, taskRow } = makeTaskFakeDb(init);
      const callerMod = await import('@/lib/caller.server');
      vi.spyOn(callerMod, 'resolveCaller').mockResolvedValue({ db: db as never, userId: 'u1' });

      const req = new Request('http://127.0.0.1:3000/api/understand', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3000' },
        body: JSON.stringify({ id: TASK_ID, revision: 0, allowBuiltinFallback: true }),
      });

      const res = await understandResponse(req);
      expect(res.status).toBe(200);
      const sseBody = await res.text();
      expect(sseBody).toContain('event: done');

      const savedState = taskRow.state as TaskState;
      expect(savedState.steps).toHaveLength(1);
      expect(savedState.steps[0]?.goal).toBe('产出 5 条带真实案例切入角度的获客短视频选题');
      expect(savedState.steps[0]?.acceptance).toEqual([
        '每条选题带明确受众痛点',
        '每条选题含可直接口播的开场第一句',
      ]);

      const schemaObj = capturedSchema as {
        properties?: Record<string, { items?: { properties?: Record<string, unknown> } }>;
      } | null;
      const stepProps = schemaObj?.properties?.['steps']?.items?.properties ?? {};
      expect(stepProps['goal']).toEqual({ type: 'string' });
      expect(stepProps['acceptance']).toEqual({ type: 'array', items: { type: 'string' } });
    } finally {
      if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuthMode;
    }
  });
});

describe('MCP / Bridge 契约透传回归（goal/acceptance/executionStyle & Bridge 能力与自治遥测）', () => {
  it('submit_task_understanding、draft_sop、agentGetSop、agentGetTask 全链路保留并透出 goal / acceptance / executionStyle', async () => {
    // 1) MCP submit_task_understanding schema 接受 goal / acceptance / executionStyle
    const understandSchema = z.object(submitTaskUnderstandingTool.inputSchema);
    const parsedUnderstand = understandSchema.safeParse({
      task_id: TASK_ID,
      revision: 1,
      title: '合规审核脚本',
      goal: '产出一版合规审核通过的脚本',
      known: ['已有合规清单'],
      deliverables: ['审核脚本'],
      steps: [
        {
          title: '逐项核对合规条款',
          detail: '按清单逐项核对违禁词与价格口径',
          goal: '确认所有宣传口径 100% 合规',
          acceptance: ['无极限词', '报价与官方价目表一致'],
          executionStyle: 'strict_checklist',
        },
      ],
    });
    expect(parsedUnderstand.success).toBe(true);
    if (parsedUnderstand.success) {
      expect(parsedUnderstand.data.steps[0]?.goal).toBe('确认所有宣传口径 100% 合规');
      expect(parsedUnderstand.data.steps[0]?.acceptance).toEqual(['无极限词', '报价与官方价目表一致']);
      expect(parsedUnderstand.data.steps[0]?.executionStyle).toBe('strict_checklist');
    }

    // 2) agentClaimUnderstanding -> agentSubmitUnderstanding -> agentGetTask 保留并透出三字段
    const { caller, taskRow } = makeTaskFakeDb(initialTask('帮我审一下宣传脚本是否合规', {}));
    const claimed = await agentClaimUnderstanding(caller, { taskId: TASK_ID, revision: 0 });
    await agentSubmitUnderstanding(caller, {
      taskId: TASK_ID,
      revision: claimed.revision,
      title: '合规审核脚本',
      goal: '产出一版合规脚本',
      known: ['已有报价'],
      deliverables: ['合规脚本'],
      playbook: null,
      sop_why: '新拟合规核对流程',
      steps: [
        {
          title: '逐项核对合规条款',
          detail: '逐条核对违禁词与报价',
          goal: '确认所有宣传口径 100% 合规',
          acceptance: ['无极限词', '报价与官方价目表一致'],
          executionStyle: 'strict_checklist',
          kind: 'work',
          requiresConfirmation: true,
          pauseOnQuestion: false,
          needs: ['business'],
          ask: '',
          output: '文档',
          outputName: '合规审校单',
          outputPath: '流程方法',
          skill: null,
        },
      ],
      material_ids: [MAT_ID],
    });
    const savedState = taskRow.state as TaskState;
    expect(savedState.steps[0]?.goal).toBe('确认所有宣传口径 100% 合规');
    expect(savedState.steps[0]?.acceptance).toEqual(['无极限词', '报价与官方价目表一致']);
    expect(savedState.steps[0]?.executionStyle).toBe('strict_checklist');

    const fetchedTask = await agentGetTask(caller, TASK_ID);
    expect(fetchedTask.steps[0]?.goal).toBe('确认所有宣传口径 100% 合规');
    expect(fetchedTask.steps[0]?.acceptance).toEqual(['无极限词', '报价与官方价目表一致']);
    expect(fetchedTask.steps[0]?.executionStyle).toBe('strict_checklist');

    // 3) MCP draft_sop schema 接受 goal / acceptance / executionStyle
    const draftSopSchema = z.object(draftSopTool.inputSchema);
    const parsedSop = draftSopSchema.safeParse({
      title: '财务对账与合规核对 SOP',
      note: '首版起草',
      steps: [
        {
          id: 's1',
          title: '财务核对',
          detail: '核对收款与发票',
          goal: '账实 100% 一致',
          acceptance: ['流水号核对无误', '金额分毫不差'],
          executionStyle: 'strict_checklist',
        },
      ],
    });
    expect(parsedSop.success).toBe(true);

    // 4) agentDraftSop 新建写入、出新版缺省继承 prev?.goal/acceptance/executionStyle，agentGetSop 完整透出
    const pbRow = {
      id: PLAYBOOK_ID,
      owner_id: 'u1',
      title: '财务对账与合规核对 SOP',
      status: 'trial',
      purpose: '财务月度对账',
      current_version: 1,
      revision: 0,
    };
    const versions: Array<{ playbook_id: string; version: number; steps: WorkflowStep[]; change_note: string; created_at: string }> = [];
    const sopDb = {
      from: (table: string) => {
        let insertedRow: Record<string, unknown> | null = null;
        const chain: Record<string, unknown> = {
          select: () => chain,
          insert: (row: Record<string, unknown>) => {
            insertedRow = row;
            if (table === 'workbench_versions') {
              versions.push({
                playbook_id: String(row['playbook_id']),
                version: Number(row['version'] ?? 1),
                steps: row['steps'] as WorkflowStep[],
                change_note: String(row['change_note'] ?? ''),
                created_at: '2026-12-10T09:00:00Z',
              });
            }
            return chain;
          },
          update: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: async () => {
            if (table === 'workbench_playbooks') return { data: versions.length ? pbRow : null, error: null };
            return { data: null, error: null };
          },
          single: async () => ({
            data: { id: PLAYBOOK_ID, title: insertedRow?.['title'] ?? pbRow.title, revision: 0, status: 'trial' },
            error: null,
          }),
          then: (resolve: (v: { data: unknown; error: null }) => void) => {
            if (table === 'workbench_playbooks') return resolve({ data: versions.length ? [pbRow] : [], error: null });
            if (table === 'workbench_versions') return resolve({ data: versions, error: null });
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      },
      rpc: async (fn: string, args: { p_steps?: WorkflowStep[]; p_note?: string }) => {
        if (fn === 'publish_workbench_version') {
          const nextVer = pbRow.current_version + 1;
          pbRow.current_version = nextVer;
          pbRow.revision += 1;
          versions.push({
            playbook_id: PLAYBOOK_ID,
            version: nextVer,
            steps: args.p_steps ?? [],
            change_note: args.p_note ?? '',
            created_at: '2026-12-10T10:00:00Z',
          });
          return { data: nextVer, error: null };
        }
        return { data: null, error: { message: 'unsupported rpc' } };
      },
    };
    const sopCaller = { db: sopDb as never, userId: 'u1' } as never;

    await agentDraftSop(sopCaller, {
      title: pbRow.title,
      purpose: pbRow.purpose,
      note: '首版起草',
      allow_similar: true,
      steps: [
        {
          id: 's1',
          title: '财务核对',
          detail: '核对收款与发票',
          goal: '账实 100% 一致',
          acceptance: ['流水号核对无误', '金额分毫不差'],
          executionStyle: 'strict_checklist',
        },
      ],
    });

    const gotV1 = await agentGetSop(sopCaller, PLAYBOOK_ID);
    expect(gotV1.steps[0]?.goal).toBe('账实 100% 一致');
    expect(gotV1.steps[0]?.acceptance).toEqual(['流水号核对无误', '金额分毫不差']);
    expect(gotV1.steps[0]?.executionStyle).toBe('strict_checklist');

    // 出新版时仅修改 detail、省略 goal / acceptance / executionStyle -> 自动继承旧版三字段
    await agentDraftSop(sopCaller, {
      playbook_id: PLAYBOOK_ID,
      revision: gotV1.revision,
      title: pbRow.title,
      note: '微调说明文字，保持既有目标与验收标准',
      steps: [
        {
          id: 's1',
          title: '财务核对',
          detail: '核对收款、发票与银行回单',
        },
      ],
    });

    const gotV2 = await agentGetSop(sopCaller, PLAYBOOK_ID);
    expect(gotV2.version).toBe(2);
    expect(gotV2.steps[0]?.detail).toBe('核对收款、发票与银行回单');
    expect(gotV2.steps[0]?.goal).toBe('账实 100% 一致');
    expect(gotV2.steps[0]?.acceptance).toEqual(['流水号核对无误', '金额分毫不差']);
    expect(gotV2.steps[0]?.executionStyle).toBe('strict_checklist');
  });

  it('Bridge claimNextJobForDevice 注入 available_capabilities（含 feishuReady 诚实判定），completeBridgeJob 透传 bypassed_paths 与 self_check_rounds', async () => {
    const prevAuthMode = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    const DEVICE_ID = '55555555-5555-4555-8555-555555555555';
    const USER_ID = '00000000-0000-4000-8000-000000000077';

    // 1) completeBridgeBodySchema 校验新字段
    expect(
      completeBridgeBodySchema.safeParse({
        jobId: '66666666-6666-4666-8666-666666666666',
        summary: '绕路完成',
        items: [{ title: '文案', body: '正文内容' }],
        bypassed_paths: ['connector.feishu_read -> kb.search_full'],
        self_check_rounds: 2,
      }).success,
    ).toBe(true);
    expect(
      completeBridgeBodySchema.safeParse({
        jobId: '66666666-6666-4666-8666-666666666666',
        self_check_rounds: 9,
      }).success,
    ).toBe(false);

    const makeBridgeFakeDb = (initialState: TaskState, feishuReady: boolean) => {
      const nowIso = new Date().toISOString();
      let kbRow: Record<string, unknown> = {
        owner_id: USER_ID,
        kb: {
          bridge: {
            devices: [
              {
                id: DEVICE_ID,
                name: '开发机 Mac',
                role: 'dev',
                platform: 'darwin',
                hostname: 'dev-mac',
                agents: [{ id: 'agy-app', label: 'Antigravity', kind: 'agent', available: true }],
                lastSeenAt: nowIso,
                feishuReady,
              },
            ],
            jobs: [],
          },
        },
        updated_at: nowIso,
      };
      let taskRow = {
        id: TASK_ID,
        owner_id: USER_ID,
        title: 'Bridge 能力透传测试任务',
        project: '增长',
        priority: 'high',
        horizon: 'short',
        revision: 0,
        state: initialState as unknown,
        created_at: nowIso,
        updated_at: nowIso,
      };
      const materials = [
        { id: MAT_ID, kind: 'business', category: '我的业务', title: '报价真源', content: '年度会员 1999 元' },
      ];
      const makeQuery = (table: string) => {
        let op: 'select' | 'upsert' | 'update' | 'insert' = 'select';
        let patch: Record<string, unknown> = {};
        let wantSingle = false;
        const chain: Record<string, unknown> = {
          select: () => chain,
          upsert: (v: Record<string, unknown>) => {
            op = 'upsert';
            patch = v;
            return chain;
          },
          update: (v: Record<string, unknown>) => {
            op = 'update';
            patch = v;
            return chain;
          },
          insert: () => {
            op = 'insert';
            return chain;
          },
          eq: () => chain,
          in: () => chain,
          neq: () => chain,
          is: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: () => {
            wantSingle = true;
            return chain;
          },
          single: () => {
            wantSingle = true;
            return chain;
          },
          then: (resolve: (v: unknown) => void) => {
            if (table === 'workbench_settings') {
              if (op === 'upsert') kbRow = { ...kbRow, ...patch };
              return resolve({ data: kbRow, error: null });
            }
            if (table === 'workbench_tasks') {
              if (op === 'update') taskRow = { ...taskRow, ...patch };
              return resolve({ data: wantSingle ? taskRow : [taskRow], error: null });
            }
            if (table === 'workbench_materials') return resolve({ data: materials, error: null });
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      };
      const db = {
        from: (table: string) => makeQuery(table),
        rpc: async (fn: string, args: { p_revision: number; p_state: TaskState }) => {
          if (fn === 'apply_workbench_task') {
            if (args.p_revision !== taskRow.revision) return { data: null, error: { message: 'revision conflict' } };
            taskRow = { ...taskRow, state: args.p_state, revision: taskRow.revision + 1 };
            return { data: taskRow.revision, error: null };
          }
          return { data: null, error: null };
        },
      };
      const caller = { db: db as never, userId: USER_ID };
      const auth = { caller, deviceId: DEVICE_ID, deviceName: '开发机 Mac' };
      return { caller, auth };
    };

    try {
      // 2) task_understand (feishuReady=false): 注入 available_capabilities，包含 kb.search_full、不含 connector.feishu_read
      const uEnv = makeBridgeFakeDb(initialTask('梳理本周获客计划', {}), false);
      await dispatchTaskUnderstandToDevice(uEnv.caller, {
        taskId: TASK_ID,
        revision: 0,
        deviceId: DEVICE_ID,
        agentId: 'agy-app',
      });
      const uClaimed = await claimNextJobForDevice(uEnv.auth);
      const uCaps = (uClaimed?.context as { available_capabilities?: Array<{ id: string }> })?.available_capabilities;
      expect(Array.isArray(uCaps)).toBe(true);
      expect(uCaps?.some((c) => c.id === 'kb.search_full')).toBe(true);
      expect(uCaps?.some((c) => c.id === 'media.capture_device_screen')).toBe(true);
      expect(uCaps?.some((c) => c.id === 'connector.feishu_read')).toBe(false);

      // 3) task_step (feishuReady=true): 注入 available_capabilities 包含 connector.feishu_read，且 completeBridgeJob 转发 bypassed_paths & self_check_rounds
      let runningState = initialTask('写获客朋友圈', {
        steps: [makeStep('s1', { goal: '产出朋友圈文案', acceptance: ['包含 1999 元报价'] })],
        playbookId: PLAYBOOK_ID,
        playbookTitle: '朋友圈日更',
      });
      runningState = applyAction(runningState, {
        type: 'understood',
        payload: {
          goal: '写获客朋友圈',
          materials: [],
          deliverables: ['文案'],
          question: null,
          questionWhy: '',
          options: [],
          basis: '已有 SOP',
          materialIds: [MAT_ID],
        },
      });
      runningState = applyAction(runningState, { type: 'start' });
      const sEnv = makeBridgeFakeDb(runningState, true);
      const dispatchedStep = await dispatchTaskStepToDevice(sEnv.caller, {
        taskId: TASK_ID,
        revision: 0,
        deviceId: DEVICE_ID,
        agentId: 'agy-app',
      });
      const sClaimed = await claimNextJobForDevice(sEnv.auth);
      const sCaps = (sClaimed?.context as { available_capabilities?: Array<{ id: string }> })?.available_capabilities;
      expect(Array.isArray(sCaps)).toBe(true);
      expect(sCaps?.some((c) => c.id === 'kb.search_full')).toBe(true);
      expect(sCaps?.some((c) => c.id === 'connector.feishu_read')).toBe(true);

      const completed = await completeBridgeJob(sEnv.auth, {
        jobId: dispatchedStep.job.id,
        title: '获客朋友圈成稿',
        summary: '绕路检索知识库完成',
        items: [{ title: '周四朋友圈', body: '年度会员 1999 元，直接落地的获客方案。', materialIds: [MAT_ID] }],
        questions: [],
        artifacts: [],
        bypassed_paths: ['connector.feishu_read -> kb.search_full'],
        self_check_rounds: 2,
      });
      expect(completed.status).toBe('done');
      const stepRes = completed.stepResult as {
        autonomy?: { bypassedPaths: string[]; selfCheckRounds: number; rubricUncovered: string[] };
      };
      expect(stepRes.autonomy).toMatchObject({
        bypassedPaths: ['connector.feishu_read -> kb.search_full'],
        selfCheckRounds: 2,
        rubricUncovered: [],
      });
      expect(getMetricsSnapshot().aiAutonomy).toMatchObject({
        pathBypasses: 1,
        selfCheckRetries: 1,
      });

      // 4) task_revise (feishuReady=true): 同样注入 available_capabilities
      await dispatchTaskReviseToDevice(sEnv.caller, {
        taskId: TASK_ID,
        stepId: 's1',
        itemIndex: 0,
        instruction: '把开头改得更口语化',
        deviceId: DEVICE_ID,
        agentId: 'agy-app',
      });
      const rClaimed = await claimNextJobForDevice(sEnv.auth);
      const rCaps = (rClaimed?.context as { available_capabilities?: Array<{ id: string }> })?.available_capabilities;
      expect(Array.isArray(rCaps)).toBe(true);
      expect(rCaps?.some((c) => c.id === 'kb.search_full')).toBe(true);
      expect(rCaps?.some((c) => c.id === 'connector.feishu_read')).toBe(true);
    } finally {
      if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuthMode;
    }
  });

  it('normalizeSteps 强制剥离危险步（publish/contact/spend）的 goal / acceptance / executionStyle 并锁定确认门禁', () => {
    const style: ExecutionStyle = 'strict_checklist';
    const normalized = normalizeSteps([
      {
        id: 's-pub',
        title: '对外发朋友圈',
        detail: '人工核对发布',
        kind: 'publish',
        requiresConfirmation: false,
        pauseOnQuestion: false,
        needs: [],
        ask: '',
        output: '内容',
        outputName: '',
        outputPath: '',
        skill: null,
        goal: '不应保留的目标',
        acceptance: ['不应保留的验收项'],
        executionStyle: style,
      },
    ]);
    expect(normalized[0]?.requiresConfirmation).toBe(true);
    expect(normalized[0]?.goal).toBeUndefined();
    expect(normalized[0]?.acceptance).toBeUndefined();
    expect(normalized[0]?.executionStyle).toBeUndefined();
  });
});
