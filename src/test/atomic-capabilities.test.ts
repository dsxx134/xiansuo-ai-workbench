import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLOCKER_TRIAGE_PROTOCOL,
  GOAL_LOOP_EXECUTION_PROTOCOL,
  SKILL_REFERENCE_PATH_DECLARATION,
} from '@/lib/ai-prompt-contracts';
import {
  ATOMIC_CAPABILITY_REGISTRY,
  formatCapabilitiesForPrompt,
  resolveAvailableCapabilities,
  suggestFallbackCapabilities,
  type CapabilityDomain,
  type ResolvedCapability,
} from '@/lib/atomic-capabilities';
import mcp from '@/lib/mcp/index';
import listCapabilities, { buildCapabilitiesManifest } from '@/lib/mcp/tools/list-capabilities';

type BridgePromptsModule = {
  GOAL_LOOP_EXECUTION_PROTOCOL: string;
  BLOCKER_TRIAGE_PROTOCOL: string;
  SKILL_REFERENCE_PATH_DECLARATION: string;
  SYSTEM_SAFETY_INSTRUCTIONS: string;
  resolveBridgeDeliveryTarget: (opts?: Record<string, unknown>) => Record<string, unknown>;
  buildStepPrompt: (
    job: Record<string, unknown>,
    context: Record<string, unknown> | null,
    taskFile: string,
    opts?: { mcpAsync?: boolean; imagePaths?: string[]; deliveryTarget?: Record<string, unknown> | null },
  ) => string;
};

async function loadBridgePrompts(): Promise<BridgePromptsModule> {
  const spec = '../../scripts/bridge/prompts.mjs';
  return (await import(/* @vite-ignore */ spec)) as BridgePromptsModule;
}

describe('Atomic Capability Registry Invariants', () => {
  it('has unique IDs, valid non-self-loop fallbackIds, all 5 domains, and zero risky auto-fallbacks', () => {
    const ids = ATOMIC_CAPABILITY_REGISTRY.map((c) => c.id);
    const idSet = new Set(ids);
    expect(idSet.size).toBe(ATOMIC_CAPABILITY_REGISTRY.length);
    expect(ATOMIC_CAPABILITY_REGISTRY.length).toBeGreaterThanOrEqual(10);

    const domains = new Set<CapabilityDomain>();
    for (const cap of ATOMIC_CAPABILITY_REGISTRY) {
      domains.add(cap.domain);
      expect(cap.id.trim().length).toBeGreaterThan(0);
      expect(cap.safety).not.toBe('risky');
      if (cap.availability === 'connector') {
        expect(cap.connectorId).toBeTruthy();
      }
      for (const fbId of cap.fallbackIds) {
        expect(idSet.has(fbId)).toBe(true);
        expect(fbId).not.toBe(cap.id);
        const fbCap = ATOMIC_CAPABILITY_REGISTRY.find((x) => x.id === fbId);
        expect(fbCap?.safety).not.toBe('risky');
      }
    }

    expect([...domains].sort()).toEqual(['connector', 'kb', 'media', 'quality', 'workbench']);

    // Verify full fallback graph is strictly acyclic (DAG) via 3-color DFS
    const byId = new Map(ATOMIC_CAPABILITY_REGISTRY.map((c) => [c.id, c]));
    const color = new Map<string, 0 | 1 | 2>();
    const dfs = (id: string) => {
      color.set(id, 1);
      for (const next of byId.get(id)?.fallbackIds ?? []) {
        expect(color.get(next)).not.toBe(1);
        if (!color.get(next)) dfs(next);
      }
      color.set(id, 2);
    };
    for (const cap of ATOMIC_CAPABILITY_REGISTRY) {
      if (!color.get(cap.id)) dfs(cap.id);
    }
  });
});

describe('resolveAvailableCapabilities & Dynamic Fallback Pruning', () => {
  it('filters availability by hasMcp, hasLocalBridge, connectedConnectors and prunes unavailable fallbacks', () => {
    // Built-in / minimal (hasMcp=false, hasLocalBridge=false): ONLY builtin capabilities are available, zero MCP tools leaked
    const minimal = resolveAvailableCapabilities({});
    const byIdMinimal = new Map(minimal.map((c) => [c.id, c]));

    expect(minimal.filter((c) => c.available).map((c) => c.id)).toEqual([
      'media.reuse_replay_snapshot',
      'quality.rubric_and_conflict_check',
    ]);
    expect(minimal.filter((c) => c.transport === 'mcp').every((c) => !c.available)).toBe(true);
    expect(byIdMinimal.get('kb.search_full')?.available).toBe(false);
    expect(byIdMinimal.get('kb.search_full')?.unavailableReason).toBe(
      '当前为内置模型直出，不支持直接调用 MCP 工具',
    );
    expect(byIdMinimal.get('workbench.read_results')?.available).toBe(false);
    expect(byIdMinimal.get('quality.workbench_health_audit')?.available).toBe(false);
    expect(byIdMinimal.get('media.reuse_replay_snapshot')?.available).toBe(true);
    expect(byIdMinimal.get('quality.rubric_and_conflict_check')?.available).toBe(true);
    expect(byIdMinimal.get('workbench.draft_and_delta_sync')?.available).toBe(false);
    expect(byIdMinimal.get('workbench.draft_and_delta_sync')?.unavailableReason).toBeTruthy();
    expect(byIdMinimal.get('media.capture_device_screen')?.available).toBe(false);
    expect(byIdMinimal.get('connector.feishu_read')?.available).toBe(false);
    // Without local bridge, capture_device_screen prunes media.generate_mindmap and keeps media.reuse_replay_snapshot
    expect(byIdMinimal.get('media.capture_device_screen')?.availableFallbackIds).toEqual([
      'media.reuse_replay_snapshot',
    ]);
    // Without MCP or tmeet connected, connector.feishu_read prunes both unavailable fallbacks
    expect(byIdMinimal.get('connector.feishu_read')?.availableFallbackIds).toEqual([]);

    // MCP without bridge/connectors: kb.search_full is available and connector.feishu_read falls back to kb.search_full
    const mcpOnly = resolveAvailableCapabilities({ hasMcp: true });
    const byIdMcp = new Map(mcpOnly.map((c) => [c.id, c]));
    expect(byIdMcp.get('kb.search_full')?.available).toBe(true);
    expect(byIdMcp.get('connector.feishu_read')?.available).toBe(false);
    expect(byIdMcp.get('connector.feishu_read')?.availableFallbackIds).toEqual(['kb.search_full']);

    const rich = resolveAvailableCapabilities({
      hasMcp: true,
      hasLocalBridge: true,
      connectedConnectors: ['FEISHU', 'tmeet'],
    });
    const byIdRich = new Map(rich.map((c) => [c.id, c]));
    expect(byIdRich.get('workbench.draft_and_delta_sync')?.available).toBe(true);
    expect(byIdRich.get('media.capture_device_screen')?.available).toBe(true);
    expect(byIdRich.get('media.capture_device_screen')?.availableFallbackIds).toEqual([
      'media.generate_mindmap',
      'media.reuse_replay_snapshot',
    ]);
    expect(byIdRich.get('connector.feishu_read')?.available).toBe(true);
    expect(byIdRich.get('connector.feishu_read')?.availableFallbackIds).toEqual([
      'kb.search_full',
      'connector.tmeet_read',
    ]);
    expect(byIdRich.get('connector.dedao_read')?.available).toBe(false);
  });

  it('filters cleanly by domain and safety while keeping cross-domain availableFallbackIds accurate', () => {
    const connectorOnly = resolveAvailableCapabilities({
      hasMcp: true,
      hasLocalBridge: true,
      connectedConnectors: ['feishu'],
      domain: 'connector',
    });
    expect(connectorOnly.length).toBeGreaterThan(0);
    expect(connectorOnly.every((c) => c.domain === 'connector')).toBe(true);
    const feishu = connectorOnly.find((c) => c.id === 'connector.feishu_read');
    expect(feishu?.availableFallbackIds).toEqual(['kb.search_full']);

    const draftOnly = resolveAvailableCapabilities({
      hasMcp: true,
      hasLocalBridge: true,
      safety: 'draft',
    });
    expect(draftOnly.length).toBeGreaterThan(0);
    expect(draftOnly.every((c) => c.safety === 'draft')).toBe(true);

    const riskyOnly = resolveAvailableCapabilities({
      hasMcp: true,
      hasLocalBridge: true,
      connectedConnectors: ['feishu', 'tmeet', 'dedao'],
      safety: 'risky',
    });
    expect(riskyOnly).toEqual([]);
  });
});

describe('suggestFallbackCapabilities & formatCapabilitiesForPrompt', () => {
  it('maps failed capability IDs, connector hints, and screenshot keywords cleanly to available fallbacks', () => {
    const withBridge = resolveAvailableCapabilities({
      hasMcp: true,
      hasLocalBridge: true,
      connectedConnectors: ['feishu'],
    });

    const fromId = suggestFallbackCapabilities('connector.feishu_read', withBridge);
    expect(fromId.map((c) => c.id)).toEqual(['kb.search_full']);

    const fromFeishuHint = suggestFallbackCapabilities('feishu', withBridge);
    expect(fromFeishuHint.map((c) => c.id)).toEqual(['kb.search_full']);

    const fromScreenshot = suggestFallbackCapabilities('screenshot', withBridge);
    expect(fromScreenshot.map((c) => c.id)).toEqual([
      'media.generate_mindmap',
      'media.reuse_replay_snapshot',
    ]);

    const unknownFallbackWithMcp = suggestFallbackCapabilities('some_unknown_tool', withBridge);
    expect(unknownFallbackWithMcp.map((c) => c.id)).toEqual(['kb.search_full', 'workbench.read_results']);

    const withoutBridge = resolveAvailableCapabilities({ hasMcp: false, hasLocalBridge: false });
    const screenshotFallbackNoBridge = suggestFallbackCapabilities('screenshot', withoutBridge);
    expect(screenshotFallbackNoBridge.map((c) => c.id)).toEqual(['media.reuse_replay_snapshot']);

    // When hasMcp=false, unknown tool fallback stays strictly within builtin capabilities (never recommends MCP tools)
    const unknownFallbackNoMcp = suggestFallbackCapabilities('some_unknown_tool', withoutBridge);
    expect(unknownFallbackNoMcp.map((c) => c.id)).toEqual([
      'media.reuse_replay_snapshot',
      'quality.rubric_and_conflict_check',
    ]);
    expect(suggestFallbackCapabilities('connector.feishu_read', withoutBridge)).toEqual([]);
  });

  it('formatCapabilitiesForPrompt excludes unavailable, MCP (when hasMcp=false), and risky entries cleanly', () => {
    const resolved = resolveAvailableCapabilities({ hasMcp: false, hasLocalBridge: false });
    const injectedRisky: ResolvedCapability = {
      id: 'risky.publish_external',
      title: '禁止暴露的自动发布',
      domain: 'workbench',
      purpose: '测试 risky 过滤',
      safety: 'risky',
      transport: 'mcp',
      entry: 'forbidden_publish',
      fallbackIds: [],
      errorBypassHint: '无',
      availability: 'always',
      available: true,
      availableFallbackIds: [],
    };

    const formatted = formatCapabilitiesForPrompt([...resolved, injectedRisky], { maxItems: 20 });
    expect(formatted.some((c) => c.id === 'risky.publish_external')).toBe(false);
    expect(formatted.some((c) => c.id === 'media.capture_device_screen')).toBe(false);
    expect(formatted.some((c) => c.id === 'kb.search_full')).toBe(false);
    expect(formatted.map((c) => c.id)).toEqual([
      'media.reuse_replay_snapshot',
      'quality.rubric_and_conflict_check',
    ]);

    const limited = formatCapabilitiesForPrompt(resolved, { maxItems: 1 });
    expect(limited).toHaveLength(1);
  });
});

describe('MCP list_capabilities Tool & Registration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is registered in MCP server as read-only and referenced in server instructions', () => {
    const toolNames = (mcp.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain('list_capabilities');
    expect(mcp.instructions).toContain('list_capabilities');
    expect(listCapabilities.name).toBe('list_capabilities');
    expect(listCapabilities.annotations?.readOnlyHint).toBe(true);
    expect(listCapabilities.annotations?.idempotentHint).toBe(true);
  });

  it('buildCapabilitiesManifest preserves cross-domain suggested_fallbacks even when domain filter is applied', () => {
    const manifest = buildCapabilitiesManifest({
      hasMcp: true,
      hasLocalBridge: true,
      connectedConnectors: ['feishu'],
      domain: 'connector',
      failedCapability: 'connector.feishu_read',
    });

    expect(manifest.capabilities.every((c) => c.domain === 'connector')).toBe(true);
    expect(manifest.suggested_fallbacks.map((c) => c.id)).toEqual(['kb.search_full']);
    expect(manifest.protocol).toEqual({
      referencePathOnly: true,
      blockerTiers: ['path_blocked', 'quality_gap', 'true_blocker'],
    });
  });

  it('handler honestly derives bridge and Feishu readiness from online devices and degrades safely when readKb fails', async () => {
    const prevAuthMode = process.env['AUTH_MODE'];
    const callerMod = await import('@/lib/caller.server');
    const kbMod = await import('@/lib/kb-settings.server');
    const { kbShape } = await import('@/lib/settings-shape');
    const parseToolText = (res: Awaited<ReturnType<typeof listCapabilities.handler>>) => {
      const first = res.content?.[0];
      expect(first?.type).toBe('text');
      return JSON.parse(first && 'text' in first ? first.text : '{}') as {
        capabilities: ResolvedCapability[];
        suggested_fallbacks: ResolvedCapability[];
        protocol: { referencePathOnly: boolean; blockerTiers: string[] };
      };
    };

    try {
      process.env['AUTH_MODE'] = 'wechat';
      vi.spyOn(callerMod, 'agentCaller').mockResolvedValue({
        db: {} as never,
        userId: '00000000-0000-4000-8000-000000000009',
      });

      // 1) Offline device (even with feishuReady=true) in cloud/wechat mode -> bridge & Feishu BOTH unavailable
      const offlineAt = new Date(Date.now() - 10 * 60_000).toISOString();
      vi.spyOn(kbMod, 'readKb').mockResolvedValue(
        kbShape.parse({
          bridge: {
            devices: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                name: '离线设备',
                lastSeenAt: offlineAt,
                feishuReady: true,
              },
            ],
          },
        }),
      );
      const offlineParsed = parseToolText(
        await listCapabilities.handler({ domain: undefined, safety: undefined, failed_capability: 'screenshot' }, {} as never),
      );
      expect(offlineParsed.capabilities.find((c) => c.id === 'media.capture_device_screen')?.available).toBe(false);
      expect(offlineParsed.capabilities.find((c) => c.id === 'connector.feishu_read')?.available).toBe(false);
      expect(offlineParsed.suggested_fallbacks.map((c) => c.id)).toEqual(['media.reuse_replay_snapshot']);

      // 2) Online device with feishuReady=false -> bridge available, Feishu STILL unavailable
      const onlineAt = new Date().toISOString();
      vi.spyOn(kbMod, 'readKb').mockResolvedValue(
        kbShape.parse({
          bridge: {
            devices: [
              {
                id: '22222222-2222-4222-8222-222222222222',
                name: '在线未接飞书',
                lastSeenAt: onlineAt,
                feishuReady: false,
              },
            ],
          },
        }),
      );
      const onlineNoFeishu = parseToolText(
        await listCapabilities.handler({ domain: undefined, safety: undefined, failed_capability: undefined }, {} as never),
      );
      expect(onlineNoFeishu.capabilities.find((c) => c.id === 'media.capture_device_screen')?.available).toBe(true);
      expect(onlineNoFeishu.capabilities.find((c) => c.id === 'connector.feishu_read')?.available).toBe(false);

      // 3) Online device with feishuReady=true -> bridge & Feishu both available, failed_capability='feishu' falls back to kb.search_full
      vi.spyOn(kbMod, 'readKb').mockResolvedValue(
        kbShape.parse({
          bridge: {
            devices: [
              {
                id: '33333333-3333-4333-8333-333333333333',
                name: '在线已接飞书',
                lastSeenAt: onlineAt,
                feishuReady: true,
              },
            ],
          },
        }),
      );
      const onlineWithFeishu = parseToolText(
        await listCapabilities.handler({ domain: 'connector', safety: undefined, failed_capability: 'feishu' }, {} as never),
      );
      expect(onlineWithFeishu.capabilities.some((c) => c.id === 'connector.feishu_read' && c.available)).toBe(true);
      expect(onlineWithFeishu.suggested_fallbacks.map((c) => c.id)).toEqual(['kb.search_full']);
      expect(onlineWithFeishu.protocol).toEqual({
        referencePathOnly: true,
        blockerTiers: ['path_blocked', 'quality_gap', 'true_blocker'],
      });

      // 4) Safe degradation when readKb throws: wechat -> hasLocalBridge=false; local -> hasLocalBridge=true, connectedConnectors=[]
      vi.spyOn(kbMod, 'readKb').mockRejectedValue(new Error('kb unavailable'));
      const degradedRemote = parseToolText(
        await listCapabilities.handler({ domain: undefined, safety: undefined, failed_capability: 'screenshot' }, {} as never),
      );
      expect(degradedRemote.capabilities.find((c) => c.id === 'media.capture_device_screen')?.available).toBe(false);
      expect(degradedRemote.capabilities.find((c) => c.id === 'connector.feishu_read')?.available).toBe(false);
      expect(degradedRemote.suggested_fallbacks.map((c) => c.id)).toEqual(['media.reuse_replay_snapshot']);

      process.env['AUTH_MODE'] = 'local';
      const degradedLocal = parseToolText(
        await listCapabilities.handler({ domain: undefined, safety: undefined, failed_capability: 'screenshot' }, {} as never),
      );
      expect(degradedLocal.capabilities.find((c) => c.id === 'media.capture_device_screen')?.available).toBe(true);
      expect(degradedLocal.capabilities.find((c) => c.id === 'connector.feishu_read')?.available).toBe(false);
      expect(degradedLocal.suggested_fallbacks.map((c) => c.id)).toEqual([
        'media.generate_mindmap',
        'media.reuse_replay_snapshot',
      ]);
    } finally {
      if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuthMode;
    }
  });
});

describe('Bridge Prompts Goal+Loop Parity (scripts/bridge/prompts.mjs)', () => {
  it('re-exports Goal-Loop contracts and embeds them in SYSTEM_SAFETY_INSTRUCTIONS', async () => {
    const prompts = await loadBridgePrompts();
    expect(prompts.GOAL_LOOP_EXECUTION_PROTOCOL).toBe(GOAL_LOOP_EXECUTION_PROTOCOL);
    expect(prompts.BLOCKER_TRIAGE_PROTOCOL).toBe(BLOCKER_TRIAGE_PROTOCOL);
    expect(prompts.SKILL_REFERENCE_PATH_DECLARATION).toBe(SKILL_REFERENCE_PATH_DECLARATION);
    expect(prompts.SYSTEM_SAFETY_INSTRUCTIONS).toContain(GOAL_LOOP_EXECUTION_PROTOCOL);
    expect(prompts.SYSTEM_SAFETY_INSTRUCTIONS).toContain(BLOCKER_TRIAGE_PROTOCOL);
    expect(prompts.SYSTEM_SAFETY_INSTRUCTIONS).toContain('绝不代机主确认任务理解或步骤');
  });

  it('injects Goal-Loop, list_capabilities, blocker_tier, bypassed_paths, self_check_rounds and reframed Skill headers', async () => {
    const { buildStepPrompt, resolveBridgeDeliveryTarget } = await loadBridgePrompts();
    const capsSummary = formatCapabilitiesForPrompt(
      resolveAvailableCapabilities({ hasMcp: true, hasLocalBridge: true, connectedConnectors: ['feishu'] }),
      { maxItems: 4 },
    );

    const stepPrompt = buildStepPrompt(
      { id: 'job-gl-1', kind: 'task_step', taskId: 't-gl-1', taskTitle: '撰写沙龙招募文案', stepId: 's1', stepTitle: '起草文案' },
      {
        task_id: 't-gl-1',
        revision: 2,
        goal: '输出杭州实体获客沙龙招募朋友圈',
        step: {
          id: 's1',
          title: '起草文案',
          goal: '产出可直接发布的痛点开场朋友圈成稿',
          acceptance: ['包含早鸟票199元', '末尾留评论区互动引导'],
          detail: '结合官方简章起草纯文本正文',
          output: '内容',
        },
        skills: [
          { title: '朋友圈写作方法', text: '开头抛痛点，短句收尾。' },
          { title: '口径核对方法', text: '所有数字以知识库为准。' },
        ],
        available_capabilities: capsSummary,
      },
      '/tmp/job-gl-1.json',
      { mcpAsync: true },
    );

    expect(stepPrompt).toContain(GOAL_LOOP_EXECUTION_PROTOCOL);
    expect(stepPrompt).toContain(BLOCKER_TRIAGE_PROTOCOL);
    expect(stepPrompt).toContain(SKILL_REFERENCE_PATH_DECLARATION);
    expect(stepPrompt).toContain('参考路径（遇阻可绕路）');
    expect(stepPrompt).not.toContain('必须遵守的 Skill');
    expect(stepPrompt).not.toContain('必须同时遵守的 Skill');
    expect(stepPrompt).toContain('【本步终态目标（Goal）】产出可直接发布的痛点开场朋友圈成稿');
    expect(stepPrompt).toContain('包含早鸟票199元');
    expect(stepPrompt).toContain('kb.search_full');
    expect(stepPrompt).toContain('list_capabilities');
    expect(stepPrompt).toContain('blocker_tier: "true_blocker"');
    expect(stepPrompt).toContain('attempted_paths');
    expect(stepPrompt).toContain('bypassed_paths');
    expect(stepPrompt).toContain('self_check_rounds');

    const understandPrompt = buildStepPrompt(
      { id: 'job-gl-2', kind: 'task_understand', taskId: 't-gl-2', taskTitle: '梳理体验课方案' },
      { task_id: 't-gl-2', revision: 1, request: '整理下周体验课招募安排' },
      '/tmp/job-gl-2.json',
      { mcpAsync: true },
    );
    expect(understandPrompt).toContain(GOAL_LOOP_EXECUTION_PROTOCOL);
    expect(understandPrompt).toContain(BLOCKER_TRIAGE_PROTOCOL);
    expect(understandPrompt).toContain('list_capabilities');
    expect(understandPrompt).toContain('blocker_tier: "true_blocker"');
    expect(understandPrompt).toContain('attempted_paths');

    const revisePrompt = buildStepPrompt(
      { id: 'job-gl-3', kind: 'task_revise', taskId: 't-gl-3', taskTitle: '改稿', stepId: 's1', prompt: '去掉套话' },
      { task_id: 't-gl-3', revision: 3, step_id: 's1', item_id: 'i1', item_title: '周一文案', current_body: '旧稿内容' },
      '/tmp/job-gl-3.json',
      { mcpAsync: true },
    );
    expect(revisePrompt).toContain(GOAL_LOOP_EXECUTION_PROTOCOL);
    expect(revisePrompt).toContain(BLOCKER_TRIAGE_PROTOCOL);
    expect(revisePrompt).toContain('list_capabilities');

    // Split-brain bridge_cli mode still keeps MCP guard intact while carrying Goal-Loop guidance
    const splitTarget = resolveBridgeDeliveryTarget({
      connBaseUrl: 'http://localhost:3300',
      mcpBaseUrl: 'https://workbench.example.invalid/mcp',
      bridgeScriptPath: '/repo/scripts/xiansuo-bridge.mjs',
      homeDir: '/tmp/bridge-home',
      jobId: '11111111-1111-4111-8111-111111111111',
    });
    const splitPrompt = buildStepPrompt(
      { id: '11111111-1111-4111-8111-111111111111', kind: 'task_step', taskId: 't-split', taskTitle: '本机步骤', stepId: 's1', stepTitle: '执行' },
      { task_id: 't-split', revision: 1, step: { id: 's1', title: '执行' } },
      '/tmp/bridge-home/jobs/11111111.json',
      { mcpAsync: true, deliveryTarget: splitTarget },
    );
    expect(splitPrompt).toContain('请勿调用 xiansuo-ai MCP');
    expect(splitPrompt).toContain('bypassed_paths');
    expect(splitPrompt).toContain('true_blocker');
  });

  it('recognizes both snake_case execution_style and camelCase executionStyle for strict_checklist in Bridge prompts', async () => {
    const { buildStepPrompt } = await loadBridgePrompts();

    const snakePrompt = buildStepPrompt(
      { id: 'job-sc-1', kind: 'task_step', taskId: 't-sc-1', taskTitle: '财务核对', stepId: 's1', stepTitle: '逐项对账' },
      {
        task_id: 't-sc-1',
        revision: 1,
        goal: '逐项核对开票金额',
        step: {
          id: 's1',
          title: '逐项对账',
          detail: '核对发票抬头、税号与打款流水',
          execution_style: 'strict_checklist',
        },
      },
      '/tmp/job-sc-1.json',
      { mcpAsync: true },
    );
    expect(snakePrompt).toContain('【步骤要求 · 严格清单模式，请逐项核对】');
    expect(snakePrompt).not.toContain('【步骤要求 · 参考路径（遇阻可绕路）】');

    const camelPrompt = buildStepPrompt(
      { id: 'job-sc-2', kind: 'task_step', taskId: 't-sc-2', taskTitle: '合规核对', stepId: 's1', stepTitle: '合规检查' },
      {
        task_id: 't-sc-2',
        revision: 1,
        goal: '逐项核对合规条款',
        step: {
          id: 's1',
          title: '合规检查',
          detail: '逐条检查宣传合规项',
          executionStyle: 'strict_checklist',
        },
      },
      '/tmp/job-sc-2.json',
      { mcpAsync: true },
    );
    expect(camelPrompt).toContain('【步骤要求 · 严格清单模式，请逐项核对】');

    const goalLoopPrompt = buildStepPrompt(
      { id: 'job-sc-3', kind: 'task_step', taskId: 't-sc-3', taskTitle: '写朋友圈', stepId: 's1', stepTitle: '起草' },
      {
        task_id: 't-sc-3',
        revision: 1,
        goal: '起草朋友圈',
        step: {
          id: 's1',
          title: '起草',
          detail: '结合案例写正文',
          execution_style: 'goal_loop',
        },
      },
      '/tmp/job-sc-3.json',
      { mcpAsync: true },
    );
    expect(goalLoopPrompt).toContain('【步骤要求 · 参考路径（遇阻可绕路）】');
  });
});
