import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMetricsSnapshot,
  recordMetricEvent,
  resetMetricsForTest,
} from '@/lib/observability.server';
import { auditStepOutputQuality } from '@/lib/step-output-validator';
import {
  normalizeEngineTag,
  recordStepQualityTelemetry,
  recordUnderstandQualityTelemetry,
} from '@/lib/task-execution.server';
import {
  TELEMETRY_MAX_META_KEYS,
  buildTelemetryEvent,
  sanitizeTelemetryMeta,
} from '@/lib/telemetry';
import {
  flushTelemetryHeartbeat,
  recordInteractionEvent,
  recordServerTrajectoryEvent,
  setTelemetryEnabled,
} from '@/lib/telemetry.server';
import { findSupersededPreferences } from '@/lib/tuning';
import { settleTuningItem } from '@/lib/tuning-store.server';
import { computeReviseDiffPct } from '@/lib/workbench-ai.server';

const tempDirs: string[] = [];
const originalAuthMode = process.env['AUTH_MODE'];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetMetricsForTest(1_700_000_000_000);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMetricsForTest();
  if (originalAuthMode === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = originalAuthMode;
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('脱敏遥测白名单扩展（安全数值/枚举、零正文与零 PII）', () => {
  it('允许 AI 质量与 UX 交互安全键（最多 12 个），仍严格剔除自由文本、中文与非法键', () => {
    const meta = sanitizeTelemetryMeta({
      engine: 'antigravity',
      model: 'gemini-4-neon',
      placeholders: 2,
      excessive: 0,
      bannedMd: 1,
      diffPct: 48.6,
      lazy: false,
      truncated: true,
      prefs: 5,
      skills: 2,
      fallback: false,
      dwellMs: 12345.4,
      // 超过 12 键上限的额外白名单键应被截断
      edited: 1,
      // 非白名单键与含中文/空格的值一律丢弃
      prompt: '绝不能落盘的正文内容',
      clientName: '示例客户甲',
      secret: 'sk-1234567890abcdef',
    });

    expect(meta).toEqual({
      engine: 'antigravity',
      model: 'gemini-4-neon',
      placeholders: 2,
      excessive: 0,
      bannedMd: 1,
      diffPct: 49,
      lazy: false,
      truncated: true,
      prefs: 5,
      skills: 2,
      fallback: false,
      dwellMs: 12345,
    });
    expect(Object.keys(meta ?? {})).toHaveLength(TELEMETRY_MAX_META_KEYS);

    // 白名单键若塞入中文/空白自由文本，仍会被 SAFE_META_STR_RE 拦掉
    const rejected = sanitizeTelemetryMeta({
      engine: '包含中文和空格的脏文本',
      model: 'sk-bad key with space',
      firstPass: true,
      redos: 1,
      backs: 2,
      superseded: 3,
      edited: 4,
    });
    expect(rejected).toEqual({
      firstPass: true,
      redos: 1,
      backs: 2,
      superseded: 3,
      edited: 4,
    });

    const ev = buildTelemetryEvent({
      event: 'route.leave',
      route: '/tasks/11111111-2222-4333-8444-555555555555?view=cards',
      ok: true,
      ms: 4321.7,
      meta: { dwellMs: 4321.7, body: '禁止泄露的正文' },
    });
    expect(ev?.route).toBe('/tasks/:id');
    expect(ev?.ms).toBe(4322);
    expect(ev?.meta).toEqual({ dwellMs: 4322 });
  });
});

describe('本地 30 天滚动轨迹归档与服务端通用轨迹写入', () => {
  it('recordInteractionEvent 同步追加 telemetry-local-YYYY-MM-DD.jsonl，清队列后仍保留本地历史，并自动清扫超 30 天旧档', async () => {
    const baseDir = makeTempDir('xiansuo-local-traj-');
    process.env['AUTH_MODE'] = 'local';

    // 预埋一份超 30 天旧归档与一份近期归档
    const archiveDir = join(baseDir, 'telemetry');
    mkdirSync(archiveDir, { recursive: true });
    const expiredFile = join(archiveDir, 'telemetry-local-2020-01-01.jsonl');
    const recentDay = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const recentFile = join(archiveDir, `telemetry-local-${recentDay}.jsonl`);
    writeFileSync(expiredFile, '{"ts":"2020-01-01T00:00:00.000Z","event":"route.view"}\n', 'utf8');
    writeFileSync(recentFile, `{"ts":"${recentDay}T00:00:00.000Z","event":"route.view"}\n`, 'utf8');

    const r1 = await recordInteractionEvent(
      { event: 'route.leave', route: '/tasks/11111111-2222-4333-8444-555555555555', ok: true, ms: 8500, meta: { dwellMs: 8500 } },
      baseDir,
    );
    const r2 = await recordInteractionEvent(
      { event: 'ux.step.confirm', route: '/tasks/:id', ok: true, meta: { firstPass: true, edited: 0, redos: 0 } },
      baseDir,
    );
    expect(r1).toEqual({ queued: true, size: 1 });
    expect(r2).toEqual({ queued: true, size: 2 });

    // 过期旧档已被 30 天滚动清扫，近期归档仍在
    expect(existsSync(expiredFile)).toBe(false);
    expect(existsSync(recentFile)).toBe(true);

    // 心跳上报清空 telemetry-queue.json 后，本地日归档依然保留
    const flushed = await flushTelemetryHeartbeat({
      baseDir,
      force: true,
      endpointOverride: 'https://example.test/api/public/telemetry',
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, accepted: 2 }), { status: 200 }),
    });
    expect(flushed).toEqual({ sent: true, count: 2 });

    const today = new Date().toISOString().slice(0, 10);
    const todayArchive = join(archiveDir, `telemetry-local-${today}.jsonl`);
    expect(existsSync(todayArchive)).toBe(true);
    const lines = readFileSync(todayArchive, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; route?: string; ms?: number; meta?: Record<string, unknown> });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ event: 'route.leave', route: '/tasks/:id', ms: 8500, meta: { dwellMs: 8500 } });
    expect(lines[1]).toMatchObject({ event: 'ux.step.confirm', meta: { firstPass: true, edited: 0, redos: 0 } });

    // 关闭遥测后不再向本地归档追加
    await setTelemetryEnabled(false, baseDir);
    const blocked = await recordInteractionEvent({ event: 'ux.task.redo', route: '/tasks/:id', ok: true }, baseDir);
    expect(blocked.queued).toBe(false);
    const linesAfterDisable = readFileSync(todayArchive, 'utf8').trim().split('\n');
    expect(linesAfterDisable).toHaveLength(2);
  });

  it('recordServerTrajectoryEvent 在本机模式同时写结构化日志与本地归档，在云端模式仅写结构化日志且不抛错', async () => {
    const baseDir = makeTempDir('xiansuo-srv-traj-');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    process.env['AUTH_MODE'] = 'local';
    const localRes = await recordServerTrajectoryEvent(
      {
        event: 'ai.quality.revise',
        route: '/api/revise',
        ok: true,
        ms: 1420,
        meta: { mode: 'rewrite', diffPct: 12, lazy: true, engine: 'builtin' },
      },
      { baseDir, extraLogFields: { metaPreserved: true } },
    );
    expect(localRes.logged).toBe(true);
    expect(localRes.archived).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const loggedObj = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? '{}')) as Record<string, unknown>;
    expect(loggedObj).toMatchObject({
      event: 'ai.quality.revise',
      mode: 'rewrite',
      diffPct: 12,
      lazy: true,
      metaPreserved: true,
      ms: 1420,
    });

    const files = readdirSync(join(baseDir, 'telemetry')).filter((f) => f.startsWith('telemetry-local-'));
    expect(files).toHaveLength(1);

    // 切到云端/微信模式：依然写结构化日志，不写本地文件且不抛错
    process.env['AUTH_MODE'] = 'wechat';
    const cloudDir = makeTempDir('xiansuo-cloud-traj-');
    const cloudRes = await recordServerTrajectoryEvent(
      { event: 'ux.fallback.builtin', route: '/api/run-step', ok: true, meta: { fallback: true } },
      { baseDir: cloudDir, extraLogFields: { call: 'run_step' } },
    );
    expect(cloudRes.logged).toBe(true);
    expect(cloudRes.archived).toBe(false);
    expect(existsSync(join(cloudDir, 'telemetry'))).toBe(false);
  });
});

describe('observability.server.ts 运行时 AI 质量与 UX 摩擦计数', () => {
  it('准确累计 aiQuality 与 ux 全部指标，并在 resetMetricsForTest 后彻底归零', () => {
    recordMetricEvent('ai_quality_step', { excessivePlaceholders: true, bannedMarkdown: false, budgetTruncated: true });
    recordMetricEvent('ai_quality_step', { excessivePlaceholders: false, bannedMarkdown: true, budgetTruncated: false });
    recordMetricEvent('ai_quality_revise', { lazyRewrite: true });
    recordMetricEvent('ai_quality_revise', { lazyRewrite: false });
    recordMetricEvent('ux_first_pass');
    recordMetricEvent('ux_first_pass');
    recordMetricEvent('ux_redo');
    recordMetricEvent('ux_back');
    recordMetricEvent('ux_manual_edit');
    recordMetricEvent('ux_manual_edit');
    recordMetricEvent('ux_manual_edit');
    recordMetricEvent('ux_fallback');

    const snap = getMetricsSnapshot();
    expect(snap.aiQuality).toEqual({
      stepsEvaluated: 2,
      excessivePlaceholderSteps: 1,
      bannedMarkdownSteps: 1,
      revisesEvaluated: 2,
      lazyRewrites: 1,
      budgetTruncations: 1,
    });
    expect(snap.ux).toEqual({
      firstPassConfirms: 2,
      redos: 1,
      backs: 1,
      manualEdits: 3,
      fallbacks: 1,
    });

    resetMetricsForTest(1_700_000_000_000);
    const cleared = getMetricsSnapshot();
    expect(cleared.aiQuality).toEqual({
      stepsEvaluated: 0,
      excessivePlaceholderSteps: 0,
      bannedMarkdownSteps: 0,
      revisesEvaluated: 0,
      lazyRewrites: 0,
      budgetTruncations: 0,
    });
    expect(cleared.ux).toEqual({
      firstPassConfirms: 0,
      redos: 0,
      backs: 0,
      manualEdits: 0,
      fallbacks: 0,
    });
  });

  it('recordStepQualityTelemetry / recordUnderstandQualityTelemetry 与 computeReviseDiffPct 产出脱敏指标', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env['AUTH_MODE'] = 'wechat';

    const audit = auditStepOutputQuality(
      [
        {
          title: '卡片一',
          body: '# 违规标题\n第一处【待补充】第二处【待补充】第三处【待补充】第四处【待补充】',
        },
      ],
      ['请补充关键数据'],
    );
    recordStepQualityTelemetry({
      engineLabel: 'Antigravity · Gemini 4 Neon',
      itemsCount: 1,
      qualityAudit: audit,
      prefsCount: 4,
      skillsCount: 2,
      budgetStats: {
        totalCharBudget: 90_000,
        tier1Chars: 1000,
        tier2Chars: 5000,
        tier3Chars: 12000,
        totalUsedChars: 18000,
        skillsChars: 5000,
        materialsChars: 10000,
        previousOutputsChars: 2000,
        humanEditsChars: 0,
        toolBlocksChars: 0,
        truncatedSkills: 0,
        droppedSkills: 0,
        truncatedMaterials: 1,
        droppedMaterials: 0,
        truncatedPreviousOutputs: 0,
        droppedPreviousOutputs: 0,
        truncatedHumanEdits: 0,
        droppedHumanEdits: 0,
        truncatedToolBlocks: 0,
        droppedToolBlocks: 0,
      },
      ms: 2300,
      route: '/api/run-step',
    });

    recordUnderstandQualityTelemetry({
      engineLabel: '内置 DeepSeek（单次手动）',
      materialsRanked: 24,
      totalCandidates: 180,
      ms: 910,
      route: '/api/understand',
    });

    const snap = getMetricsSnapshot();
    expect(snap.aiQuality.stepsEvaluated).toBe(1);
    expect(snap.aiQuality.excessivePlaceholderSteps).toBe(1);
    expect(snap.aiQuality.bannedMarkdownSteps).toBe(1);
    expect(snap.aiQuality.budgetTruncations).toBe(1);

    const stepLog = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? '{}')) as Record<string, unknown>;
    expect(stepLog).toMatchObject({
      event: 'ai.quality.step',
      engine: 'antigravity',
      items: 1,
      placeholders: 4,
      maxPlaceholders: 4,
      excessive: 1,
      bannedMd: 1,
      unmatched: false,
      prefs: 4,
      skills: 2,
      truncated: true,
      ms: 2300,
    });
    expect(JSON.stringify(stepLog)).not.toContain('违规标题');

    const understandLog = JSON.parse(String(logSpy.mock.calls[1]?.[0] ?? '{}')) as Record<string, unknown>;
    expect(understandLog).toMatchObject({
      event: 'ai.quality.understand',
      engine: 'builtin_fallback',
      materialsRanked: 24,
      totalCandidates: 180,
    });

    expect(normalizeEngineTag('内置 DeepSeek')).toBe('builtin');
    expect(normalizeEngineTag('Antigravity · Gemini 4 Neon')).toBe('antigravity');

    const lazyDiff = computeReviseDiffPct(
      '今天下午我们整理了客户常见提问，准备发到群里帮助大家快速理解流程。',
      '今天下午我们梳理了客户常见提问，准备发到群里帮助大家快速理解流程。',
    );
    expect(lazyDiff).toBeLessThan(25);

    const realRewriteDiff = computeReviseDiffPct(
      '今天下午我们整理了客户常见提问，准备发到群里帮助大家快速理解流程。',
      '与其等客户反复追问，不如直接把最常卡壳的三件事写成一页对照卡：看懂门槛、算清账、马上能上手。',
    );
    expect(realRewriteDiff).toBeGreaterThanOrEqual(25);
  });
});

describe('偏好时序失效（Graphiti/Zep 风格，零改表保留完整历史）', () => {
  it('findSupersededPreferences 按 2-gram 相似度与反极性主题识别被覆盖旧偏好，并严格隔离 playbook_id 作用域', () => {
    const existing = [
      { id: 'p-similar', rule: '朋友圈开头不要太长，控制在两行以内', playbook_id: null, target: 'preference', status: 'confirmed', enabled: true },
      { id: 'p-opposing', rule: '回复禁止使用感叹号', playbook_id: null, target: 'preference', status: 'confirmed', enabled: true },
      { id: 'p-unrelated', rule: '朋友圈配图优先用真实客户现场照片', playbook_id: null, target: 'preference', status: 'confirmed', enabled: true },
      { id: 'p-other-pb', rule: '回复禁止使用感叹号', playbook_id: 'pb-1', target: 'preference', status: 'confirmed', enabled: true },
      { id: 'p-disabled', rule: '回复禁止使用感叹号', playbook_id: null, target: 'preference', status: 'confirmed', enabled: false },
      { id: 'p-sop', rule: '回复禁止使用感叹号', playbook_id: null, target: 'sop', status: 'confirmed', enabled: true },
    ];

    // 1. 高 2-gram 相似改写 -> 覆盖 p-similar
    const hitSimilar = findSupersededPreferences('朋友圈开头不要太长，最好控制在一行以内', existing);
    expect(hitSimilar.map((r) => r.id)).toEqual(['p-similar']);

    // 2. 反极性同主题（必须 vs 禁止）-> 覆盖全局 p-opposing，不影响 pb-1、disabled 或 sop
    const hitOpposing = findSupersededPreferences('回复必须适当使用感叹号增强感染力', existing);
    expect(hitOpposing.map((r) => r.id)).toEqual(['p-opposing']);

    // 3. 指定 playbookId='pb-1' 时仅匹配 pb-1 作用域
    const hitScoped = findSupersededPreferences('回复一定加感叹号', existing, { playbookId: 'pb-1' });
    expect(hitScoped.map((r) => r.id)).toEqual(['p-other-pb']);

    // 4. 同平台但不同主题绝不误伤
    const noFalsePositive = findSupersededPreferences('朋友圈不要写太长', [
      { id: 'p-excl', rule: '朋友圈不要用感叹号', playbook_id: null, target: 'preference', status: 'confirmed', enabled: true },
    ]);
    expect(noFalsePositive).toEqual([]);

    const noOppositeFalsePositive = findSupersededPreferences('朋友圈必须用真实案例', [
      { id: 'p-excl', rule: '朋友圈禁止使用感叹号', playbook_id: null, target: 'preference', status: 'confirmed', enabled: true },
    ]);
    expect(noOppositeFalsePositive).toEqual([]);
  });

  it('settleTuningItem 确认新偏好时将旧偏好置 enabled=false 并写入 evidence.supersededBy 与 validUntil（绝不删行）', async () => {
    const USER = '00000000-0000-4000-8000-000000000099';
    const oldEvidence = [{ date: '2026-12-01', sourceType: 'result_edit', title: '历史改稿', before: 'A', after: 'B', snippet: '' }];
    const rows: Record<string, unknown>[] = [
      {
        id: '10000000-0000-4000-8000-000000000001',
        owner_id: USER,
        playbook_id: null,
        target: 'preference',
        category: '表达语气',
        rule: '每条回复禁止使用感叹号',
        status: 'confirmed',
        enabled: true,
        used_in: [],
        evidence: oldEvidence,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: '10000000-0000-4000-8000-000000000002',
        owner_id: USER,
        playbook_id: null,
        target: 'preference',
        category: '表达语气',
        rule: '回复必须适当使用感叹号增强语气',
        status: 'pending',
        enabled: true,
        used_in: [],
        evidence: [],
        updated_at: '2026-12-10T00:00:00.000Z',
      },
      {
        id: '10000000-0000-4000-8000-000000000003',
        owner_id: USER,
        playbook_id: null,
        target: 'preference',
        category: '结构节奏',
        rule: '结尾保留一个轻量互动提问',
        status: 'confirmed',
        enabled: true,
        used_in: [],
        evidence: [],
        updated_at: '2026-12-05T00:00:00.000Z',
      },
    ];

    function makeMockDb() {
      function query() {
        let op: 'select' | 'update' = 'select';
        let payload: Record<string, unknown> | null = null;
        const filters: ((r: Record<string, unknown>) => boolean)[] = [];
        let lim: number | null = null;
        const run = () => {
          const matched = rows.filter((r) => filters.every((fn) => fn(r)));
          if (op === 'update' && payload) {
            for (const r of matched) Object.assign(r, payload);
            return matched;
          }
          return lim !== null ? matched.slice(0, lim) : matched;
        };
        const chain: Record<string, unknown> = {
          select: () => chain,
          update: (v: Record<string, unknown>) => {
            op = 'update';
            payload = v;
            return chain;
          },
          eq: (col: string, val: unknown) => {
            filters.push((r) => r[col] === val);
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            filters.push((r) => vals.includes(r[col]));
            return chain;
          },
          order: () => chain,
          limit: (n: number) => {
            lim = n;
            return chain;
          },
          single: async () => ({ data: run()[0] ?? null, error: null }),
          then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) =>
            resolve({ data: run(), error: null }),
        };
        return chain;
      }
      return { from: () => query() } as never;
    }

    process.env['AUTH_MODE'] = 'wechat';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const res = await settleTuningItem(makeMockDb(), USER, {
      id: '10000000-0000-4000-8000-000000000002',
      action: 'confirm',
    });

    expect(res.memory.status).toBe('confirmed');
    expect(res.memory.enabled).toBe(true);
    expect(res.supersededIds).toEqual(['10000000-0000-4000-8000-000000000001']);

    // 历史行绝不删除，且 enabled 置为 false，evidence 完整保留原证据并附带 supersededBy 与 validUntil
    expect(rows).toHaveLength(3);
    const oldRow = rows.find((r) => r['id'] === '10000000-0000-4000-8000-000000000001')!;
    expect(oldRow['enabled']).toBe(false);
    expect(oldRow['status']).toBe('confirmed');
    const evObj = oldRow['evidence'] as { items: unknown[]; supersededBy: string; validUntil: string };
    expect(evObj.supersededBy).toBe('10000000-0000-4000-8000-000000000002');
    expect(typeof evObj.validUntil).toBe('string');
    expect(Number.isFinite(Date.parse(evObj.validUntil))).toBe(true);
    expect(evObj.items).toEqual(oldEvidence);

    // 无关活跃偏好不受影响
    const untouched = rows.find((r) => r['id'] === '10000000-0000-4000-8000-000000000003')!;
    expect(untouched['enabled']).toBe(true);

    // 发射了 memory.preference_superseded 日志
    const parsedLogs = logSpy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(parsedLogs.some((l) => l['event'] === 'memory.preference_superseded' && l['count'] === 1)).toBe(true);
  });
});
