import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyPromptForWorkbench,
  extractWriteToolFromCall,
  handlePostToolUse,
  handlePreInvocation,
  handleSessionStart,
  handleStop,
  hasSyncReceipt,
  loadSnapshotSummary,
} from '../../plugins/xiansuo-workbench/hooks/lib.mjs';

const HOOK_SCRIPT = resolve(process.cwd(), 'plugins/xiansuo-workbench/hooks/workbench-hook.mjs');
const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runHookCli(event: string, payload: unknown) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT, event], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  expect(res.status).toBe(0);
  return JSON.parse(res.stdout.trim() || '{}');
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Antigravity 工作台插件钩子分类与工具识别', () => {
  it('纯底层代码任务即使提到工作台文件名或 Vitest 也不误触发强提醒', () => {
    expect(classifyPromptForWorkbench('修复工作台 src/test/workbench-delta.test.ts 里 vitest 报错').shouldTrack).toBe(false);
    expect(classifyPromptForWorkbench('git diff 检查一下 hooks.json 和 plugin.json').shouldTrack).toBe(false);
  });

  it('业务增量与改稿偏好消息准确命中跟踪', () => {
    const hard = classifyPromptForWorkbench('记住以后写朋友圈都不要用感叹号，顺便建个任务跟进周五沙龙');
    expect(hard.shouldTrack).toBe(true);
    expect(hard.signals.length).toBeGreaterThanOrEqual(1);

    const soft = classifyPromptForWorkbench('把今天的客户沟通结论整理进知识库');
    expect(soft.shouldTrack).toBe(true);
  });

  it('识别 call_mcp_tool 与直连 MCP 工具名，且忽略非工作台写工具', () => {
    expect(
      extractWriteToolFromCall({
        name: 'call_mcp_tool',
        args: { ServerName: 'xiansuo-ai', ToolName: 'sync_workbench_delta' },
      }),
    ).toBe('sync_workbench_delta');
    expect(extractWriteToolFromCall({ name: 'mcp__xiansuo-ai__propose_tuning_note', args: {} })).toBe('propose_tuning_note');
    expect(
      extractWriteToolFromCall({
        name: 'mcp_tool',
        args: { server_name: 'xiansuo-ai', tool_name: 'sync_workbench_delta' },
      }),
    ).toBe('sync_workbench_delta');
    expect(extractWriteToolFromCall({ name: 'mcp_xiansuo-ai_sync_workbench_delta', args: {} })).toBe('sync_workbench_delta');
    expect(
      extractWriteToolFromCall({
        name: 'call_mcp_tool',
        args: { ServerName: 'xiansuo-ai', ToolName: 'list_tasks' },
      }),
    ).toBeNull();
    expect(
      extractWriteToolFromCall({
        name: 'call_mcp_tool',
        args: { ServerName: 'memory', ToolName: 'create_entities' },
      }),
    ).toBeNull();
  });

  it('hasSyncReceipt 与 loadSnapshotSummary 正确处理极简同步标记、旧回执标记和 7 天过期快照', () => {
    expect(hasSyncReceipt('正文完成。\n✅ 已同步工作台：新增 1 份资料')).toBe(true);
    expect(hasSyncReceipt('纯规划讨论，无需写入工作台。')).toBe(true);
    expect(hasSyncReceipt('正文完成。\n**工作台同步回执**\n- 知识库：新建《报价》')).toBe(true);
    expect(hasSyncReceipt('工作台同步回执：本轮无新增业务增量')).toBe(true);
    expect(hasSyncReceipt('好的，我帮你改好了')).toBe(false);

    const dir = makeTempDir('xiansuo-snap-');
    const snapFile = join(dir, 'agent-snapshot.json');
    const now = Date.parse('2026-12-09T12:00:00Z');
    writeFileSync(
      snapFile,
      JSON.stringify({
        updatedAt: '2026-12-09T11:55:00Z',
        activeTasksCount: 3,
        pendingTuningCount: 2,
        activeTasks: [{ title: '私域日更' }],
        sops: [{ title: '朋友圈日更 SOP' }],
        folders: ['我的业务/产品'],
      }),
    );
    const fresh = loadSnapshotSummary(snapFile, now);
    expect(fresh).toContain('未完成任务 3 件，待确认调优 2 条');
    expect(fresh).toContain('私域日更');
    expect(fresh).toContain('朋友圈日更 SOP');

    writeFileSync(snapFile, JSON.stringify({ updatedAt: '2026-11-20T00:00:00Z', activeTasksCount: 9 }));
    expect(loadSnapshotSummary(snapFile, now)).toBe('');
  });
});

describe('Antigravity 四段式钩子闭环与 CLI 真实执行', () => {
  it('SessionStart 注入摘要；PreInvocation 仅在 invocationNum=0 注入且后续 Stop 正确拦回/放行', () => {
    const dir = makeTempDir('xiansuo-hook-');
    const artifactDir = join(dir, 'artifact');
    mkdirSync(artifactDir, { recursive: true });
    const transcriptPath = join(dir, 'transcript.jsonl');

    const startOut = handleSessionStart({ conversationId: 'c1' }, { snapshotSummary: '本机工作台快照：未完成任务 1 件' });
    expect(startOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('未完成任务 1 件');

    const basePre = {
      conversationId: 'c1',
      invocationNum: 0,
      artifactDirectoryPath: artifactDir,
      lastUserInput: '以后我们的客单价统一按 9800 写，同步到工作台',
    };
    const pre0 = handlePreInvocation(basePre);
    expect(pre0.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('工作台增量提醒');
    expect(handlePreInvocation({ ...basePre, invocationNum: 1 })).toEqual({});

    writeFileSync(transcriptPath, `${JSON.stringify({ role: 'assistant', text: '好的，我记住了！' })}\n`);
    const blocked = handleStop({
      conversationId: 'c1',
      artifactDirectoryPath: artifactDir,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    });
    expect(blocked.decision).toBe('continue');
    expect('reason' in blocked ? blocked.reason : '').toContain('sync_workbench_delta');

    // continuationActive = true 时最多拦回一次，防止死循环
    expect(
      handleStop({
        conversationId: 'c1',
        artifactDirectoryPath: artifactDir,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true,
      }),
    ).toEqual({ decision: '' });

    // 调用工作台写入工具后放行
    handlePostToolUse({
      conversationId: 'c1',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'xiansuo-ai', ToolName: 'sync_workbench_delta' } },
    });
    expect(
      handleStop({
        conversationId: 'c1',
        artifactDirectoryPath: artifactDir,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
    ).toEqual({ decision: '' });
  });

  it('通过 workbench-hook.mjs CLI 实跑：未写工具但显式说明工作台同步回执时放行；纯代码回合不拦截', () => {
    const dir = makeTempDir('xiansuo-cli-');
    const artifactDir = join(dir, 'artifact');
    mkdirSync(artifactDir, { recursive: true });
    const transcriptPath = join(dir, 'transcript.jsonl');

    const startRes = runHookCli('SessionStart', { conversationId: 'c2' });
    expect(startRes.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('线索 AI 工作台插件已启用');

    const preBiz = runHookCli('PreInvocation', {
      conversationId: 'c2',
      invocationNum: 0,
      artifactDirectoryPath: artifactDir,
      lastUserInput: '帮我查一下工作台任务清单并同步最新客户画像',
    });
    expect(preBiz.injectSteps).toHaveLength(1);

    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        plannerResponse: { response: '核实已有内容，工作台同步回执：本轮无新增业务增量' },
      })}\n`,
    );
    const stopAfterReceipt = runHookCli('Stop', {
      conversationId: 'c2',
      artifactDirectoryPath: artifactDir,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    });
    expect(stopAfterReceipt).toEqual({ decision: '' });

    // 纯代码任务不注入也不拦截
    const preCode = runHookCli('PreInvocation', {
      conversationId: 'c2',
      invocationNum: 0,
      artifactDirectoryPath: artifactDir,
      lastUserInput: '跑一下 vitest 看看 agent-api.server.ts 报错',
    });
    expect(preCode).toEqual({});
    writeFileSync(transcriptPath, `${JSON.stringify({ role: 'assistant', text: '测试全部通过。' })}\n`);
    const stopCode = runHookCli('Stop', {
      conversationId: 'c2',
      artifactDirectoryPath: artifactDir,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    });
    expect(stopCode).toEqual({ decision: '' });
  });

  it('兼容 Antigravity 真实 transcript.jsonl (PLANNER_RESPONSE/USER_INPUT) 且跨回合不误放行', () => {
    const dir = makeTempDir('xiansuo-real-tr-');
    const artifactDir = join(dir, 'artifact');
    mkdirSync(artifactDir, { recursive: true });
    const transcriptPath = join(dir, 'transcript.jsonl');

    handlePreInvocation({
      conversationId: 'c3',
      invocationNum: 0,
      artifactDirectoryPath: artifactDir,
      lastUserInput: '把这段客户反馈写入工作台知识库',
    });

    // 当前回合出现 PLANNER_RESPONSE 且包含工作台同步回执 -> 允许结束
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: '把这段客户反馈写入工作台知识库' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '已核实处理。\n**工作台同步回执**\n- 知识库：新建《客户反馈》' }),
      ].join('\n') + '\n',
    );
    expect(
      handleStop({
        conversationId: 'c3',
        artifactDirectoryPath: artifactDir,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
    ).toEqual({ decision: '' });

    // 上一回合有回执，但新一轮 USER_INPUT 后没有写入也没附回执 -> 必须拦回，不能穿透 USER_INPUT
    handlePreInvocation({
      conversationId: 'c3',
      invocationNum: 0,
      artifactDirectoryPath: artifactDir,
      lastUserInput: '记住以后朋友圈都不要用感叹号',
    });
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: '上一轮问题' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '工作台同步回执：上一轮已同步' }),
        JSON.stringify({ type: 'USER_INPUT', content: '记住以后朋友圈都不要用感叹号' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '好的，我记住了！' }),
      ].join('\n') + '\n',
    );
    const blockedCrossTurn = handleStop({
      conversationId: 'c3',
      artifactDirectoryPath: artifactDir,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    });
    expect(blockedCrossTurn.decision).toBe('continue');
  });

  it('内置快捷指令技能（morning / daily-moments / capture）齐备且带有效 frontmatter', () => {
    for (const name of ['morning', 'daily-moments', 'capture', 'xiansuo-workbench-commander']) {
      const p = resolve(process.cwd(), 'plugins/xiansuo-workbench/skills', name, 'SKILL.md');
      expect(existsSync(p)).toBe(true);
      const text = readFileSync(p, 'utf8');
      expect(text).toMatch(new RegExp(`^---\\s*[\\s\\S]*name:\\s*${name}\\b`));
      expect(text).toMatch(/description:\s*.+/);
    }
  });
});
