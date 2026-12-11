import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTRACT_MEMORY_CATEGORIES,
  CONTRACT_PRESET_CATEGORIES,
  GUARD,
  MAX_STEP_QUESTIONS as CONTRACT_MAX_STEP_QUESTIONS,
  STEP_RULES,
  STEP_SYSTEM_PROMPT as CONTRACT_STEP_SYSTEM_PROMPT,
  TUNE_RULES,
  UNDERSTAND_SYSTEM_PROMPT,
  buildUnderstandSystemPrompt,
  truncateJsonLeaves,
} from '@/lib/ai-prompt-contracts';
import {
  DEFAULT_MAX_TOTAL_SKILL_CHARS,
  DEFAULT_TOTAL_CHAR_BUDGET,
  allocateContextBudget,
  rankMaterialsForQuery,
} from '@/lib/context-budget';
import { PRESET_CATEGORIES } from '@/lib/knowledge';
import { MEMORY_CATEGORIES, type MemoryEvidenceItem } from '@/lib/memory-preferences';
import { auditStepOutputQuality } from '@/lib/step-output-validator';
import { assembleStepContext, assembleUnderstandContext } from '@/lib/task-execution.server';
import {
  STEP_SYSTEM_PROMPT as SERVER_STEP_SYSTEM_PROMPT,
  buildGroundedPreferenceInputs,
  summarizePreferencesResponse,
} from '@/lib/workbench-ai.server';
import {
  MAX_STEP_QUESTIONS as ENGINE_MAX_STEP_QUESTIONS,
  applyAction,
  initialTask,
  type TaskState,
  type WorkflowStep,
} from '@/lib/workbench-engine';
import {
  buildL3BridgeUserPayload,
  buildL3RepairRequest,
  runL3Json,
} from '@/lib/cognitive-l3.server';
import { z } from 'zod';

type BridgePromptsModule = {
  buildStepPrompt: (
    job: Record<string, unknown>,
    context: Record<string, unknown> | null,
    taskFile: string,
    opts?: { mcpAsync?: boolean; imagePaths?: string[] },
  ) => string;
  GUARD: string;
  STEP_SYSTEM_PROMPT: string;
  truncateJsonLeaves: (value: unknown, maxChars?: number) => string;
};

async function loadBridgePrompts(): Promise<BridgePromptsModule> {
  const spec = '../../scripts/bridge/prompts.mjs';
  return (await import(/* @vite-ignore */ spec)) as BridgePromptsModule;
}

const USER = '00000000-0000-4000-8000-000000000001';
const SOP_ID = '11111111-1111-4111-8111-111111111111';

describe('双引擎提示词契约一致性（ai-prompt-contracts ↔ workbench-ai ↔ bridge/prompts）', () => {
  it('服务端与 Bridge 共享完全一致的 STEP_SYSTEM_PROMPT（含五不问 (a)-(e)、<=3 处上限与 GUARD）', async () => {
    const { GUARD: BRIDGE_GUARD, STEP_SYSTEM_PROMPT: BRIDGE_STEP_SYSTEM_PROMPT } = await loadBridgePrompts();
    expect(SERVER_STEP_SYSTEM_PROMPT).toBe(CONTRACT_STEP_SYSTEM_PROMPT);
    expect(BRIDGE_STEP_SYSTEM_PROMPT).toBe(CONTRACT_STEP_SYSTEM_PROMPT);
    expect(BRIDGE_GUARD).toBe(GUARD);
    expect(CONTRACT_MAX_STEP_QUESTIONS).toBe(ENGINE_MAX_STEP_QUESTIONS);
    expect([...CONTRACT_PRESET_CATEGORIES]).toEqual([...PRESET_CATEGORIES]);
    expect([...CONTRACT_MEMORY_CATEGORIES]).toEqual([...MEMORY_CATEGORIES]);

    // 校验“五不问”红线 (a)-(e) 一字不差
    for (const marker of [
      '提问与占位“五不问”红线（必须严格遵守）',
      '(a) 后面步骤才需要准备的素材、截图、录屏或执行细节',
      '(b) AI 已有合理默认做法、老板后续可直接微调的表达或细节',
      '(c) 未指定具体日历日期的周期排期',
      '(d) 严禁抠字眼滥用【待补充】',
      '每张卡【待补充】最多 3 处',
      '(e) 能调本机/远程只读接口自查的数据先自查落卡',
      GUARD,
    ]) {
      expect(SERVER_STEP_SYSTEM_PROMPT).toContain(marker);
      expect(BRIDGE_STEP_SYSTEM_PROMPT).toContain(marker);
    }
    expect(UNDERSTAND_SYSTEM_PROMPT).toContain('known_basis');
    expect(UNDERSTAND_SYSTEM_PROMPT).toContain('ask_checks');
    expect(UNDERSTAND_SYSTEM_PROMPT).toContain('execution_mode');
    expect(UNDERSTAND_SYSTEM_PROMPT).toContain('proposed_skills');
    expect(UNDERSTAND_SYSTEM_PROMPT).toContain(STEP_RULES);
    expect(UNDERSTAND_SYSTEM_PROMPT).toContain(GUARD);
    expect(buildUnderstandSystemPrompt({ fixed: true })).toContain('老板已经指定了做法');
    expect(TUNE_RULES).toContain('正向保留');
  });

  it('Bridge task_step 注入完整五不问规范、多 Skill 列表（含单 Skill 回退）、偏好与冲突口径、富资料预算', async () => {
    const { buildStepPrompt } = await loadBridgePrompts();
    const longMat = `核心产品说明：${'高价值业务条款细节。'.repeat(400)}`; // > 4000 chars
    const promptMulti = buildStepPrompt(
      { id: 'job-1', kind: 'task_step', taskId: 't-1', taskTitle: '撰写发布文案', stepId: 's1', stepTitle: '起草文案' },
      {
        task_id: 't-1',
        revision: 3,
        goal: '输出本周内容矩阵',
        step: { id: 's1', title: '起草文案', detail: '按模板输出 3 条纯文本卡片', output: '内容' },
        skills: [
          { title: '文案写作规范', text: '开头直接给结论。' },
          { title: '合规核对清单', text: '禁止承诺具体转化率数字。' },
        ],
        active_preferences: [
          { 类别: '表达语气', 信号: '正向保留', 偏好要求: '短句口语，先给结论', 适用范围: '通用偏好', 标杆样张: '直接说重点。' },
        ],
        rulings: {
          settled: ['价格口径统一以 2026 官方价目表为准'],
          open: ['体验课名额存在 20 人与 30 人两版说法'],
        },
        materials: [{ id: 'mat-1', kind: '老板自己的业务资料', title: '官方真源', content: longMat }],
        previous_outputs: [{ step_id: 's0', title: '前序选题', content: '已完成选题确认' }],
      },
      '/tmp/job-1.json',
      { mcpAsync: true },
    );

    expect(promptMulti).toContain(CONTRACT_STEP_SYSTEM_PROMPT);
    expect(promptMulti).toContain('文案写作规范');
    expect(promptMulti).toContain('合规核对清单');
    expect(promptMulti).toContain('短句口语，先给结论');
    expect(promptMulti).toContain('价格口径统一以 2026 官方价目表为准');
    expect(promptMulti).toContain('体验课名额存在 20 人与 30 人两版说法');
    // 不再被旧的 1500 字刀切，4000+ 字资料完整保留
    expect(promptMulti).toContain(longMat);
    expect(promptMulti).toContain('(id: mat-1)');

    // 单 Skill 向后兼容回退
    const promptSingle = buildStepPrompt(
      { id: 'job-2', kind: 'task_step', taskId: 't-1', taskTitle: '单Skill测试', stepId: 's1', stepTitle: '写作' },
      {
        task_id: 't-1',
        revision: 1,
        step: { id: 's1', title: '写作' },
        skill: { title: '老版单Skill', text: '保持大白话。' },
      },
      '/tmp/job-2.json',
    );
    expect(promptSingle).toContain('老版单Skill');
    expect(promptSingle).toContain('保持大白话。');
  });

  it('Bridge task_understand 注入对齐理解全量规则并放宽资料预览预算（不再限 20 × 120 字）', async () => {
    const { buildStepPrompt } = await loadBridgePrompts();
    const materials = Array.from({ length: 30 }, (_, i) => ({
      id: `m-${i + 1}`,
      kind: 'knowledge',
      folder: '流程方法',
      title: `资料标题-${i + 1}`,
      opening: `第${i + 1}份摘要内容：${'详情描述文本'.repeat(40)}`, // ~250 chars each
    }));
    const prompt = buildStepPrompt(
      { id: 'job-u', kind: 'task_understand', taskId: 't-u', taskTitle: '梳理需求' },
      {
        task_id: 't-u',
        revision: 1,
        request: '帮我准备下周方案',
        materials,
        own_skills: [{ id: 'sk-1', name: '通用写作Skill', description: '大白话写法' }],
      },
      '/tmp/job-u.json',
      { mcpAsync: true },
    );

    expect(prompt).toContain('known_basis');
    expect(prompt).toContain('ask_checks');
    expect(prompt).toContain('execution_mode');
    expect(prompt).toContain('proposed_skills');
    expect(prompt).toContain(GUARD);
    expect(prompt).toContain('通用写作Skill');
    // 第 25 份资料也在预览中，且每份超出旧 120 字上限
    expect(prompt).toContain('资料标题-25');
    expect(prompt).toContain('详情描述文本'.repeat(30));
  });
});

describe('truncateJsonLeaves 结构化安全截断（永不破坏 JSON 语法）', () => {
  it('超大叶子字符串按预算收缩后始终可被 JSON.parse 解析且保留短元数据键', async () => {
    const { truncateJsonLeaves: bridgeTruncateJsonLeaves } = await loadBridgePrompts();
    const huge = {
      id: 'task-12345',
      mode: 'strict',
      docs: [
        { id: 'd1', title: '核心真源', body: `正文A😀${'长文本内容'.repeat(8000)}` },
        { id: 'd2', title: '次要参考', body: `正文B🚀${'更多细节文字'.repeat(8000)}` },
      ],
    };
    const out = truncateJsonLeaves(huge, 4000);
    expect(out.length).toBeLessThanOrEqual(4000);
    const parsed = JSON.parse(out) as typeof huge;
    expect(parsed.id).toBe('task-12345');
    expect(parsed.mode).toBe('strict');
    expect(parsed.docs).toHaveLength(2);
    expect(parsed.docs[0]?.title).toBe('核心真源');
    expect(parsed.docs[0]?.body).toContain('已截断');
    // Bridge 侧导入的是同一函数
    expect(bridgeTruncateJsonLeaves(huge, 4000)).toBe(out);
  });

  it('传入 JSON 字符串、超大数组、循环引用或极小预算时仍始终输出合法 JSON', () => {
    const hugeJsonString = JSON.stringify({
      keep: 'ok',
      blob: 'x'.repeat(50_000),
    });
    const outFromStr = truncateJsonLeaves(hugeJsonString, 600);
    expect(outFromStr.length).toBeLessThanOrEqual(600);
    const parsedStr = JSON.parse(outFromStr) as { keep: string; blob: string };
    expect(parsedStr.keep).toBe('ok');
    expect(parsedStr.blob.length).toBeLessThan(600);

    const hugeArray = Array.from({ length: 2000 }, (_, i) => ({
      i,
      label: `条目-${i}`,
      text: '一些文本'.repeat(20),
    }));
    const outArr = truncateJsonLeaves(hugeArray, 1500);
    expect(outArr.length).toBeLessThanOrEqual(1500);
    expect(Array.isArray(JSON.parse(outArr))).toBe(true);

    const cyclic: Record<string, unknown> = { ok: true, count: 42n };
    cyclic['self'] = cyclic;
    const outCyclic = truncateJsonLeaves(cyclic, 200);
    expect(JSON.parse(outCyclic)).toEqual({ ok: true, count: '42', self: '[Circular]' });

    expect(() => JSON.parse(truncateJsonLeaves({ a: 'hello' }, 2))).not.toThrow();
  });

  it('Bridge l3_json 构造的【输入数据 JSON】超过 28000 字仍可完整 JSON.parse 且正确承载附带图片', async () => {
    const { buildStepPrompt } = await loadBridgePrompts();
    const img = { name: '需求截图.png', dataUrl: `data:image/png;base64,${'A'.repeat(40_000)}` };
    const enveloped = buildL3BridgeUserPayload(
      { scope: 'weekly', items: Array.from({ length: 10 }, (_, i) => ({ id: i, text: '内容段'.repeat(3000) })) },
      [img],
    );
    const prompt = buildStepPrompt(
      { id: 'l3-1', kind: 'l3_json', stepTitle: 'test_l3' },
      { call: 'test_l3', system: '只输出 JSON', schema: { type: 'object' }, user: enveloped },
      '/tmp/l3-1.json',
    );
    const m = /【输入数据 JSON】\n([\s\S]*?)\n\n【附带图片/.exec(prompt);
    expect(m?.[1]).toBeTruthy();
    expect(m![1]!.length).toBeLessThanOrEqual(28_000);
    const parsed = JSON.parse(m![1]!) as { scope: string; items: unknown[] };
    expect(parsed.scope).toBe('weekly');
    // base64 大图数据不会污染 JSON 输入预算，只通过图片说明指向 taskFile
    expect(prompt).not.toContain('A'.repeat(200));
    expect(prompt).toContain('需求截图.png');
    expect(prompt).toContain('/tmp/l3-1.json');
  });
});

describe('混合召回（rankMaterialsForQuery）与三级预算分配（allocateContextBudget）', () => {
  it('250 篇更新的日常草稿之后埋藏的较老 L0 官方真源仍能排到最前面召回', () => {
    const now = Date.parse('2026-12-10T08:00:00Z');
    const dailyDocs = Array.from({ length: 250 }, (_, i) => ({
      id: `daily-${i + 1}`,
      kind: 'knowledge',
      category: i % 2 === 0 ? '每日素材' : '内容素材',
      title: i % 2 === 0 ? `日更草稿-${i + 1}` : `日常随笔记录-${i + 1}`,
      content: `今天记录一点日常想法与通用工作流水账，顺带提一下产品推广想法 ${i + 1}。`,
      updated_at: new Date(now - i * 60_000).toISOString(),
    }));

    const oldL0Doc = {
      id: 'l0-foundational-truth',
      kind: 'knowledge',
      category: '流程方法',
      title: 'L0 核心产品定价与交付标准口径真源',
      content: '标准版定价 9800 元，包含 1 对 1 交付陪跑与四周落地辅导，所有对外报价与课程口径以此文档为准。',
      updated_at: new Date(now - 240 * 86_400_000).toISOString(), // 240 天前
    };

    const historicalMinutes = {
      id: 'old-minutes',
      kind: 'knowledge',
      category: '会议纪要',
      title: '历史会议纪要：早期讨论定价与交付',
      content: '早期脑暴讨论过标准版定价和交付方式，尚未最终定案。',
      updated_at: new Date(now - 1 * 86_400_000).toISOString(),
    };

    const corpus = [...dailyDocs, historicalMinutes, oldL0Doc];
    const ranked = rankMaterialsForQuery(corpus, '客户咨询标准版定价和交付陪跑口径', { nowMs: now });
    expect(ranked[0]?.id).toBe('l0-foundational-truth');
    const l0Index = ranked.findIndex((d) => d.id === 'l0-foundational-truth');
    const minIndex = ranked.findIndex((d) => d.id === 'old-minutes');
    expect(l0Index).toBeLessThan(minIndex);

    // 即使在宽泛查询下，温和时效也不会让 250 篇新日更把底层 L0 真源挤掉
    const broadRanked = rankMaterialsForQuery(corpus, '整理本周工作', { nowMs: now });
    expect(broadRanked.slice(0, 3).map((d) => d.id)).toContain('l0-foundational-truth');
  });

  it('allocateContextBudget 拦截 6 × 256 KB Skill 爆炸，同时 100% 完整保留 Tier 1 偏好/裁决/样张', () => {
    const giantSkills = Array.from({ length: 6 }, (_, i) => ({
      title: `大型Skill-${i + 1}`,
      text: `Skill-${i + 1} 核心规范：${'规则明细内容。'.repeat(40_000)}`, // ~280 KB each -> > 1.6 MB total
    }));
    const activePrefs = Array.from({ length: 5 }, (_, i) => ({
      类别: '表达语气',
      信号: '正向保留' as const,
      偏好要求: `置顶偏好规则 ${i + 1}：绝不可被截断`,
      适用范围: '通用偏好',
    }));
    const rulings = {
      settled: ['已对齐口径 A：统一使用最新报价', '已对齐口径 B：不承诺具体 ROI'],
      open: ['待确认冲突 C：版本甲 vs 版本乙'],
    };
    const exemplars = [{ 类别: '表达语气', 标杆样张: '标杆样张必须完整保留在 Tier 1。' }];
    const materials = Array.from({ length: 12 }, (_, i) => ({
      id: `m-${i + 1}`,
      title: `资料-${i + 1}`,
      kind: 'knowledge',
      content: `资料 ${i + 1} 正文：${'业务事实详情。'.repeat(1500)}`,
    }));
    const previousOutputs = [
      { step_id: 's1', title: '前序步骤1', content: '成果正文。'.repeat(2500) },
      { step_id: 's2', title: '前序步骤2', content: '成果正文。'.repeat(2500) },
    ];
    const toolBlocks = [{ title: '外部只读工具', content: '工具返回数据。'.repeat(1200) }];

    const res = allocateContextBudget({
      activePrefs,
      rulings,
      exemplars,
      skills: giantSkills,
      materials,
      previousOutputs,
      toolBlocks,
    });

    // Tier 1 零截断
    expect(res.activePrefs).toEqual(activePrefs);
    expect(res.rulings).toEqual(rulings);
    expect(res.exemplars).toEqual(exemplars);

    // Tier 2 严格限制在 24,000 字以内，且 6 个 Skill 均保留（公平水填不饿死后排）
    expect(res.skills).toHaveLength(6);
    expect(res.stats.skillsChars).toBeLessThanOrEqual(DEFAULT_MAX_TOTAL_SKILL_CHARS);
    expect(res.stats.truncatedSkills).toBe(6);

    // 全局总字符预算受控
    expect(res.stats.totalUsedChars).toBeLessThanOrEqual(DEFAULT_TOTAL_CHAR_BUDGET);
    expect(res.materials.length).toBeGreaterThan(0);
    expect(res.previousOutputs.length).toBe(2);
    expect(res.toolBlocks.length).toBe(1);
  });

  it('assembleUnderstandContext 拉取 >200 篇文档并召回排在 250 名后的 L0 真源，assembleStepContext 支持可选出站 PII 脱敏', async () => {
    const prevMask = process.env['MASK_CLIENT_PII_OUTBOUND'];
    const tid = '33333333-3333-4333-8333-333333333333';
    const now = Date.parse('2026-12-10T08:00:00Z');

    const step1: WorkflowStep = {
      id: 's1',
      title: '撰写方案',
      detail: '结合客户资料和官方真源起草',
      kind: 'work',
      requiresConfirmation: true,
      pauseOnQuestion: false,
      needs: [],
      ask: '',
      output: '文档',
      outputName: '',
      outputPath: '',
      skill: null,
    };

    const taskState: TaskState = applyAction(initialTask('给客户林舟出标准版定价方案'), {
      type: 'understood',
      payload: {
        goal: '输出定价方案',
        materials: [],
        deliverables: ['方案'],
        question: null,
        questionWhy: '',
        options: [],
        basis: 'SOP',
        materialIds: ['client-1', 'l0-doc-260'],
        steps: [step1],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: '报价SOP',
        sopSource: 'own',
      },
    });

    const daily250 = Array.from({ length: 250 }, (_, i) => ({
      id: `d-${i + 1}`,
      kind: 'knowledge',
      category: '每日素材',
      title: `日更草稿-${i + 1}`,
      content: '日常流水记录',
      source: '',
      path: '',
      updated_at: new Date(now - i * 1000).toISOString(),
      created_at: new Date(now - i * 1000).toISOString(),
      real_name: '',
      alias: '',
    }));
    const clientMat = {
      id: 'client-1',
      kind: 'client',
      category: '客户资料',
      title: '林舟咨询记录',
      content: '林舟表示希望了解标准版定价与交付周期。',
      source: '',
      path: '',
      updated_at: new Date(now - 300_000).toISOString(),
      created_at: new Date(now - 300_000).toISOString(),
      real_name: '林舟',
      alias: '客户甲',
    };
    const l0Doc260 = {
      id: 'l0-doc-260',
      kind: 'knowledge',
      category: '流程方法',
      title: 'L0 标准版定价官方真源',
      content: '标准版定价 9800 元，交付周期 4 周。',
      source: '',
      path: '',
      updated_at: new Date(now - 200 * 86_400_000).toISOString(),
      created_at: new Date(now - 200 * 86_400_000).toISOString(),
      real_name: '',
      alias: '',
    };
    const allMats = [...daily250, clientMat, l0Doc260];

    const taskRow = {
      id: tid,
      owner_id: USER,
      title: '给客户林舟出标准版定价方案',
      project: '',
      priority: 'high',
      horizon: 'short',
      revision: 1,
      state: taskState,
      created_at: '2026-12-10T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z',
    };

    const makeMockDb = () => ({
      from(table: string) {
        let lim: number | null = null;
        let inIds: string[] | null = null;
        let single = false;
        const b: Record<string, unknown> = {
          select: () => b,
          is: () => b,
          eq: () => b,
          neq: () => b,
          in: (_k: string, vals: string[]) => { inIds = vals; return b; },
          order: () => b,
          limit: (n: number) => { lim = n; return b; },
          maybeSingle: () => { single = true; return b; },
          single: () => { single = true; return b; },
          then(resolve: (v: unknown) => void) {
            if (table === 'workbench_tasks') {
              return resolve({ data: single ? taskRow : [taskRow], error: null });
            }
            if (table === 'workbench_materials') {
              let rows = [...allMats];
              if (inIds) rows = rows.filter((m) => inIds!.includes(m.id));
              if (lim !== null) rows = rows.slice(0, lim);
              return resolve({ data: rows, error: null });
            }
            if (table === 'workbench_settings') {
              return resolve({ data: { owner_id: USER, kb: {} }, error: null });
            }
            return resolve({ data: single ? null : [], error: null });
          },
        };
        return b;
      },
    });

    try {
      process.env['MASK_CLIENT_PII_OUTBOUND'] = '1';
      const db = makeMockDb() as never;
      const uCtx = await assembleUnderstandContext(db, USER, tid);
      expect(uCtx.visibleMaterials.slice(0, 5).map((m) => m.id)).toContain('l0-doc-260');
      const maskedClientInUnderstand = uCtx.visibleMaterials.find((m) => m.id === 'client-1');
      expect(maskedClientInUnderstand?.content).not.toContain('林舟');
      expect(maskedClientInUnderstand?.content).toContain('客户甲');
      expect(uCtx.piiReplacements).toEqual([{ realName: '林舟', alias: '客户甲' }]);

      const sCtx = await assembleStepContext(db, USER, tid, 's1', { runTools: false, recordPreferenceUse: false });
      const maskedClientInStep = sCtx.citedMaterials.find((m) => m.id === 'client-1');
      expect(maskedClientInStep?.content).not.toContain('林舟');
      expect(maskedClientInStep?.content).toContain('客户甲');
      expect(sCtx.budgetStats?.totalUsedChars).toBeLessThanOrEqual(DEFAULT_TOTAL_CHAR_BUDGET);
    } finally {
      if (prevMask === undefined) delete process.env['MASK_CLIENT_PII_OUTBOUND'];
      else process.env['MASK_CLIENT_PII_OUTBOUND'] = prevMask;
    }
  });
});

describe('步骤产出质量审计（auditStepOutputQuality）', () => {
  it('捕获单卡 >3 处【待补充】、原始 Markdown 标题/代码块围栏与问题/占位不匹配，并放行合法纯文本', () => {
    const clean = auditStepOutputQuality(
      [
        {
          title: '周一朋友圈',
          body: '一、核心观点\n今天复盘一个案例，#效率工具 标签不算标题。\n1. 先说结果\n2. 价格为【待补充：标准版价格】',
        },
      ],
      ['标准版价格是多少？'],
    );
    expect(clean.placeholderCount).toBe(1);
    expect(clean.maxPlaceholdersPerCard).toBe(1);
    expect(clean.excessivePlaceholders).toEqual([]);
    expect(clean.bannedMarkdownCards).toEqual([]);
    expect(clean.unmatchedPlaceholders.mismatch).toBe(false);
    expect(clean.warnings).toEqual([]);

    const bad = auditStepOutputQuality(
      [
        {
          title: '过度占位卡',
          body: '价格【待补充：a】，名额【待补充：b】，日期【待补充：c】，地点【待补充：d】',
        },
        {
          title: '含Markdown卡',
          body: '## 一级标题\n这里不该有代码块：\n```ts\nconst x = 1;\n```',
        },
      ],
      [],
    );
    expect(bad.placeholderCount).toBe(4);
    expect(bad.maxPlaceholdersPerCard).toBe(4);
    expect(bad.excessivePlaceholders).toEqual([{ index: 0, title: '过度占位卡', count: 4 }]);
    expect(bad.bannedMarkdownCards).toEqual([
      { index: 1, title: '含Markdown卡', matches: ['heading', 'code_fence'] },
    ]);
    expect(bad.unmatchedPlaceholders.placeholdersWithoutQuestions).toBe(true);
    expect(bad.unmatchedPlaceholders.mismatch).toBe(true);
    expect(bad.warnings.length).toBeGreaterThanOrEqual(3);

    const qWithoutPlaceholder = auditStepOutputQuality(
      [{ title: '完整卡片', body: '已完整写完，没有任何待补充占位。' }],
      ['这条问题没有对应占位？'],
    );
    expect(qWithoutPlaceholder.unmatchedPlaceholders.questionsWithoutPlaceholders).toBe(true);
    expect(qWithoutPlaceholder.unmatchedPlaceholders.mismatch).toBe(true);
  });
});

describe('偏好汇总严格证据溯源（绝不为无依据规则伪造 evidence[0]）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('buildGroundedPreferenceInputs 丢弃空索引或越界索引的规则，只保留有效溯源规则', () => {
    const evidence: MemoryEvidenceItem[] = [
      { date: '2026-12-08', sourceType: 'result_edit', title: '第1条证据', before: '旧A', after: '新A', snippet: '' },
      { date: '2026-12-09', sourceType: 'result_edit', title: '第2条证据', before: '旧B', after: '新B', snippet: '' },
    ];
    const { inputs, droppedUngrounded } = buildGroundedPreferenceInputs(
      [
        { category: '表达语气', rule: '无索引编造规则', rationale: '猜测', target_step_title: '', evidence_count: 1, evidence_indexes: [] },
        { category: '禁词避坑', rule: '越界索引规则', rationale: '越界', target_step_title: '', evidence_count: 1, evidence_indexes: [99] },
        { category: '结构节奏', rule: '开头两句话点题', rationale: '改稿体现', target_step_title: '起草', evidence_count: 2, evidence_indexes: [1, 99] },
      ],
      evidence,
      { playbookId: null, windowDays: 7 },
    );
    expect(droppedUngrounded).toBe(2);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.rule).toBe('开头两句话点题');
    expect(inputs[0]?.evidence).toEqual([evidence[1]]);
  });

  it('summarizePreferencesResponse 端到端丢弃无有效 evidence_indexes 的建议且不会写回假 evidence[0]', async () => {
    const callerMod = await import('@/lib/caller.server');
    const tuningStore = await import('@/lib/tuning-store.server');
    const cognitiveL3 = await import('@/lib/cognitive-l3.server');

    const evidence: MemoryEvidenceItem[] = [
      { date: '2026-12-08', sourceType: 'result_edit', title: '无关证据0', before: '原0', after: '改0', snippet: '' },
      { date: '2026-12-09', sourceType: 'result_edit', title: '真实证据1', before: '原1', after: '改1', snippet: '' },
    ];
    vi.spyOn(callerMod, 'resolveCaller').mockResolvedValue({ db: {} as never, userId: USER });
    vi.spyOn(tuningStore, 'collectPreferenceEvidence').mockResolvedValue({
      collected: {
        evidence,
        ledgerIds: [],
        remarkIds: [],
        stats: { taskCount: 1, editCount: 2, noteCount: 0, ledgerCount: 0 },
      },
      targetPlaybook: null,
      targetSteps: [],
      existingMemories: [],
    });
    vi.spyOn(cognitiveL3, 'runL3Json').mockResolvedValue({
      ok: true,
      engine: 'deepseek',
      engineLabel: '内置 DeepSeek',
      data: {
        summary: '总结趋势',
        suggestions: [
          { category: '禁词避坑', rule: '编造的无依据偏好', rationale: '无', target_step_title: '', evidence_count: 1, evidence_indexes: [] },
          { category: '表达语气', rule: '只用大白话短句', rationale: '证据1体现', target_step_title: '', evidence_count: 1, evidence_indexes: [1] },
        ],
      },
    });
    const proposeSpy = vi.spyOn(tuningStore, 'proposeTuningBatch').mockResolvedValue({
      created: [{ id: 'mem-1', rule: '只用大白话短句' } as never],
      skippedDuplicate: 0,
      settledTargets: [],
    });

    const req = new Request('http://localhost/api/summarize-preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowDays: 7 }),
    });
    const res = await summarizePreferencesResponse(req);
    const bodyText = await res.text();
    expect(res.status).toBe(200);
    expect(bodyText).toContain('event: done');
    expect(proposeSpy).toHaveBeenCalledTimes(1);
    const passedInputs = proposeSpy.mock.calls[0]?.[2] ?? [];
    expect(passedInputs).toHaveLength(1);
    expect(passedInputs[0]?.rule).toBe('只用大白话短句');
    expect(passedInputs[0]?.evidence).toEqual([evidence[1]]);
  });
});

describe('L3 认知路由图片透传与单次确定性格式修复重试（cognitive-l3.server）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Bridge L3 返回非法 JSON 时执行唯一一次格式修复重试并透传 images，二次失败不再重试', async () => {
    const kbSettings = await import('@/lib/kb-settings.server');
    const bridgeMod = await import('@/lib/bridge.server');
    const { kbShape } = await import('@/lib/settings-shape');

    const deviceId = '22222222-2222-4222-8222-222222222222';
    const nowIso = new Date().toISOString();
    vi.spyOn(kbSettings, 'readKb').mockResolvedValue(
      kbShape.parse({
        bridge: {
          primaryEngine: {
            mode: 'device',
            deviceId,
            agentId: 'agy-app',
            model: 'gemini-4-neon-xhigh',
            strictNoFallback: true,
          },
        },
      }),
    );
    vi.spyOn(bridgeMod, 'bridgeSupported').mockReturnValue(true);
    vi.spyOn(bridgeMod, 'getPublicBridgeState').mockResolvedValue({
      supported: true,
      devices: [
        {
          id: deviceId,
          name: 'DevMac',
          role: 'dev',
          platform: 'darwin-arm64',
          hostname: 'dev-mac',
          tags: [],
          agents: [],
          tokenLast4: '1234',
          installTokenExpiresAt: '',
          maxConcurrency: 1,
          maxLoadAvg: 0,
          minFreeMemMb: 0,
          defaultCwd: '',
          sidecarMode: true,
          recentDirs: [],
          sessionVersion: 1,
          createdAt: nowIso,
          lastSeenAt: nowIso,
          revokedAt: '',
          online: true,
          connectionStatus: 'online',
        },
      ],
      jobs: [],
      primaryEngine: {
        mode: 'device',
        deviceId,
        deviceHostname: 'dev-mac',
        deviceName: 'DevMac',
        agentId: 'agy-app',
        model: 'gemini-4-neon-xhigh',
        strictNoFallback: true,
        updatedAt: nowIso,
      },
    });

    const dispatched: { name: string; user: unknown }[] = [];
    let callCount = 0;
    vi.spyOn(bridgeMod, 'dispatchL3JsonToDevice').mockImplementation(async (_caller, input) => {
      callCount += 1;
      dispatched.push({ name: input.name, user: input.user });
      return {
        job: { id: `job-${callCount}` } as never,
        online: true,
      };
    });
    vi.spyOn(bridgeMod, 'waitForBridgeJobCompletion').mockImplementation(async (_caller, jobId) => ({
      id: jobId,
      status: 'done',
      resultSummary: '',
    }) as never);

    // 场景 1：首次返回非法 JSON，重试一次后返回合规 JSON
    vi.spyOn(bridgeMod, 'consumeL3JobResult').mockImplementation((jobId) => {
      if (jobId === 'job-1') return '{broken json';
      if (jobId === 'job-2') return JSON.stringify({ ok: true, label: '修复成功' });
      return null;
    });

    const img = { name: '参考图.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
    const r1 = await runL3Json(
      { db: {} as never, userId: USER },
      {
        name: 'demo_l3',
        system: '输出结构化结论',
        user: { question: '检查图片' },
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, label: { type: 'string' } }, required: ['ok', 'label'] },
        parse: (v) => z.object({ ok: z.boolean(), label: z.string() }).parse(v),
        images: [img],
      },
    );
    expect(r1).toEqual({
      ok: true,
      data: { ok: true, label: '修复成功' },
      engine: 'antigravity',
      engineLabel: expect.stringContaining('Antigravity'),
    });
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]?.name).toBe('demo_l3');
    expect(dispatched[0]?.user).toEqual({
      __l3_envelope: true,
      payload: { question: '检查图片' },
      images: [img],
    });
    expect(dispatched[1]?.name).toBe('demo_l3:repair');
    expect(buildL3RepairRequest({ system: 'sys', user: { a: 1 }, images: [img] }, 'bad', 'SyntaxError').user).toMatchObject({
      __l3_envelope: true,
      images: [img],
    });

    // 场景 2：首次和重试都失败 -> 总共最多派发 2 次，绝不无限重试，且遵守 strictNoFallback
    dispatched.length = 0;
    callCount = 0;
    vi.spyOn(bridgeMod, 'consumeL3JobResult').mockReturnValue('{"wrong_field": 123}');
    const r2 = await runL3Json(
      { db: {} as never, userId: USER },
      {
        name: 'demo_l3_fail',
        system: '输出结构化结论',
        user: { question: '测试失败上限' },
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        parse: (v) => z.object({ ok: z.boolean() }).parse(v),
      },
    );
    expect(dispatched).toHaveLength(2);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.deferred).toBe(true);
  });
});
