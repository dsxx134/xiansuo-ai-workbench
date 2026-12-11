import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error ESM script module without .d.ts
import { buildStepPrompt, isSameWorkbenchOrigin, resolveBridgeDeliveryTarget } from '../../scripts/bridge/prompts.mjs';
// @ts-expect-error ESM script module without .d.ts
import { detectConversationIdleState, parseTranscriptLines, redactSensitiveText } from '../../scripts/bridge/transcript-watcher.mjs';
import type { BridgeAgentTraceItem } from '@/lib/device-bridge';

const execFileAsync = promisify(execFile);
const BRIDGE_SCRIPT = resolve(process.cwd(), 'scripts/xiansuo-bridge.mjs');
const tempDirs: string[] = [];
const mockServers: Server[] = [];

afterEach(async () => {
  while (mockServers.length) {
    const srv = mockServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('bridge target delivery & local-vs-cloud MCP split-brain guard', () => {
  it('detects matching vs mismatched workbench origins accurately', () => {
    expect(isSameWorkbenchOrigin('https://work.xiansuoai.com', 'https://work.xiansuoai.com/mcp')).toBe(true);
    expect(isSameWorkbenchOrigin('http://localhost:3300', 'http://127.0.0.1:3300/mcp')).toBe(true);
    expect(isSameWorkbenchOrigin('http://localhost:3300', 'https://work.xiansuoai.com/mcp')).toBe(false);
    expect(isSameWorkbenchOrigin('http://localhost:3300', '')).toBe(false);
  });

  it('switches agy-app prompt from Cloud MCP to bridge CLI submit when local workbench differs from MCP target', () => {
    const target = resolveBridgeDeliveryTarget({
      connBaseUrl: 'http://localhost:3300',
      mcpBaseUrl: 'https://work.xiansuoai.com/mcp',
      bridgeScriptPath: '/repo/scripts/xiansuo-bridge.mjs',
      homeDir: '/Users/demo/.xiansuo-bridge',
      jobId: '11111111-1111-4111-8111-111111111111',
    });
    expect(target.channel).toBe('bridge_cli');
    expect(target.mismatch).toBe(true);

    const prompt = buildStepPrompt(
      {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'task_understand',
        taskId: 'b896c6c0-20e3-41f2-b84e-ecff580e8fd7',
        taskTitle: '工作台健康修复',
        prompt: '修复知识库低分问题',
      },
      {
        task_id: 'b896c6c0-20e3-41f2-b84e-ecff580e8fd7',
        revision: 1,
        request: '修复知识库低分问题',
        materials: [],
        own_sops: [],
        reference_sops: [],
      },
      '/Users/demo/.xiansuo-bridge/jobs/11111111.json',
      { mcpAsync: true, deliveryTarget: target },
    );

    expect(prompt).toContain('http://localhost:3300');
    expect(prompt).toContain('submit --home');
    expect(prompt).toContain('11111111-1111-4111-8111-111111111111-result.json');
    expect(prompt).toContain('请勿调用 xiansuo-ai MCP');
    // Must never embed bearer tokens in prompt
    expect(prompt).not.toMatch(/Bearer\s+[a-zA-Z0-9_-]{8,}/);
  });

  it('keeps native MCP instructions when workbench origin matches MCP target', () => {
    const target = resolveBridgeDeliveryTarget({
      connBaseUrl: 'https://work.xiansuoai.com',
      mcpBaseUrl: 'https://work.xiansuoai.com/mcp',
      bridgeScriptPath: '/repo/scripts/xiansuo-bridge.mjs',
      homeDir: '/Users/demo/.xiansuo-bridge',
      jobId: '11111111-1111-4111-8111-111111111111',
    });
    expect(target.channel).toBe('mcp');
    expect(target.mismatch).toBe(false);

    const prompt = buildStepPrompt(
      {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'task_understand',
        taskId: 'b896c6c0-20e3-41f2-b84e-ecff580e8fd7',
        taskTitle: '工作台健康修复',
      },
      { task_id: 'b896c6c0-20e3-41f2-b84e-ecff580e8fd7', revision: 1, request: '修复知识库' },
      '/Users/demo/.xiansuo-bridge/jobs/11111111.json',
      { mcpAsync: true, deliveryTarget: target },
    );

    expect(prompt).toContain('submit_task_understanding');
    expect(prompt).toContain('https://work.xiansuoai.com');
  });
});

describe('Antigravity transcript watcher parsing, redaction & deadlock detection', () => {
  it('parses thinking, tool calls, user steering, replies, errors while skipping step-0 prompt & redacting secrets', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T05:49:04Z',
        content: '<USER_REQUEST>巨型系统派发模板</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-10T05:49:04Z',
        content: 'SessionStart hook',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T05:49:10Z',
        thinking: '先查一下工作台里的任务和知识库，避免 Bearer xb_secret_token_12345 泄露',
        tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'xiansuo-ai', ToolName: 'get_task' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T05:49:12Z',
        content: 'Encountered error in step execution: 没找到这件事',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T05:49:20Z',
        content: '别跑云端了，按本机那份知识库口径来',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T05:49:35Z',
        content: '收到，已经切到本机工作台口径并完成 33 项问题核对。',
      }),
    ].join('\n');

    const trace = parseTranscriptLines(jsonl, { maxItems: 30 }) as BridgeAgentTraceItem[];
    // Step 0 & SYSTEM_MESSAGE skipped
    expect(trace.some((x) => x.text.includes('巨型系统派发模板'))).toBe(false);
    expect(trace.some((x) => x.text.includes('SessionStart'))).toBe(false);

    // Thinking + Tool + Error + Steering User + Final Reply captured in order
    expect(trace.map((x) => x.kind)).toEqual(['thinking', 'tool', 'error', 'user', 'reply']);
    expect(trace[0]?.text).not.toContain('xb_secret_token_12345');
    expect(trace[0]?.text).toContain('[已脱敏]');
    expect(trace[1]?.title).toBe('读取当前任务');
    expect(trace[1]?.text).toBe('get_task');
    expect(trace[2]?.text).toContain('没找到这件事');
    expect(trace[3]?.text).toContain('按本机那份知识库口径来');
    expect(trace[4]?.text).toContain('33 项问题核对');
  });

  it('converts update_focus into clean status focus line instead of noisy raw tool call', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T06:37:01Z',
        tool_calls: [
          { name: 'update_focus', args: { focus: '"正在拆解知识库 33 项健康扣分"' } },
          { name: 'read_file', args: { Path: '"/repo/src/lib/workbench-audit.ts"' } },
        ],
      }),
    ].join('\n');

    const trace = parseTranscriptLines(jsonl, { maxItems: 30 }) as BridgeAgentTraceItem[];
    expect(trace.map((x) => x.kind)).toEqual(['status', 'tool']);
    expect(trace[0]?.text).toBe('正在拆解知识库 33 项健康扣分');
    expect(trace[1]?.title).toBe('读取本地文件');
    expect(trace[1]?.text).toBe('workbench-audit.ts');
  });

  it('redactSensitiveText strips bearer tokens, bridge keys, and api keys', () => {
    const clean = redactSensitiveText('Authorization: Bearer eyJhbGciOi.abc.def xbi_1234567890 xb_abcdef123456 sk-live-9876543210');
    expect(clean).not.toContain('eyJhbGciOi');
    expect(clean).not.toContain('xbi_1234567890');
    expect(clean).not.toContain('xb_abcdef123456');
    expect(clean).not.toContain('sk-live-9876543210');
  });

  it('detectConversationIdleState distinguishes active tool-calling vs finished stalled conversation (c3e98649 repro)', () => {
    const nowMs = Date.parse('2026-12-10T05:53:00Z');

    // Case 1: Planner finished with final reply and no tool_calls, quiet > 15s -> idleFinished!
    const finishedJsonl = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T05:49:04Z', content: 'prompt' }),
      JSON.stringify({
        step_index: 66,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T05:52:33Z',
        content: '任务无法交回：当前 xiansuo-ai MCP 连接的是云端，返回 没找到这件事。',
      }),
    ].join('\n');
    const idle = detectConversationIdleState(finishedJsonl, { nowMs, fileMtimeMs: Date.parse('2026-12-10T05:52:33Z'), idleGraceMs: 15_000 });
    expect(idle.finished).toBe(true);
    expect(idle.lastReply).toContain('任务无法交回');

    // Case 2: Planner emitted tool_calls -> still executing tool!
    const runningToolJsonl = [
      JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T05:52:10Z',
        tool_calls: [{ name: 'run_command', args: {} }],
      }),
    ].join('\n');
    const running = detectConversationIdleState(runningToolJsonl, { nowMs, fileMtimeMs: Date.parse('2026-12-10T05:52:10Z'), idleGraceMs: 15_000 });
    expect(running.finished).toBe(false);

    // Case 3: Just replied 2 seconds ago -> wait for grace window before declaring idle
    const justFinished = detectConversationIdleState(finishedJsonl, {
      nowMs: Date.parse('2026-12-10T05:52:35Z'),
      fileMtimeMs: Date.parse('2026-12-10T05:52:33Z'),
      idleGraceMs: 15_000,
    });
    expect(justFinished.finished).toBe(false);
  });

  it('xiansuo-bridge.mjs submit & fail route to the exact originating peer via -target.json without exposing tokens', async () => {
    const received: { path: string; auth: string; body: Record<string, unknown> }[] = [];
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      received.push({ path: req.url || '', auth: String(req.headers.authorization || ''), body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'done' }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    mockServers.push(srv);
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bad addr');
    const localUrl = `http://127.0.0.1:${addr.port}`;

    const homeDir = mkdtempSync(join(tmpdir(), 'xiansuo-submit-test-'));
    tempDirs.push(homeDir);
    mkdirSync(join(homeDir, 'peers'), { recursive: true });
    mkdirSync(join(homeDir, 'jobs'), { recursive: true });

    // Primary points to Cloud, peer local points to our mock local workbench
    writeFileSync(
      join(homeDir, 'credentials.json'),
      JSON.stringify({ baseUrl: 'https://work.xiansuoai.com', token: 'tok-cloud-wrong' }),
    );
    writeFileSync(
      join(homeDir, 'peers', 'local.json'),
      JSON.stringify({ baseUrl: localUrl, token: 'tok-local-right' }),
    );

    const jobId = '11111111-1111-4111-8111-111111111111';
    const targetPath = join(homeDir, 'jobs', `${jobId}-target.json`);
    const resultPath = join(homeDir, 'jobs', `${jobId}-result.json`);
    writeFileSync(targetPath, JSON.stringify({ jobId, baseUrl: localUrl, kind: 'task_understand' }));
    writeFileSync(
      resultPath,
      JSON.stringify({ title: '健康修复', goal: '清理知识库 33 项扣分', deliverables: ['修复清单'] }),
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [BRIDGE_SCRIPT, 'submit', '--home', homeDir, '--job', jobId, '--file', resultPath],
      { encoding: 'utf8' },
    );
    expect(stdout).toContain('"ok":true');
    expect(stdout).not.toContain('tok-local-right');
    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe('/api/bridge/complete');
    expect(received[0]?.auth).toBe('Bearer tok-local-right');
    expect((received[0]?.body['understanding'] as Record<string, unknown>)?.['goal']).toBe('清理知识库 33 项扣分');
    expect(existsSync(resultPath)).toBe(false);
    expect(existsSync(targetPath)).toBe(false);

    // Also test fail subcommand
    const jobId2 = '22222222-2222-4222-8222-222222222222';
    writeFileSync(join(homeDir, 'jobs', `${jobId2}-target.json`), JSON.stringify({ jobId: jobId2, baseUrl: localUrl }));
    await execFileAsync(
      process.execPath,
      [BRIDGE_SCRIPT, 'fail', '--home', homeDir, '--job', jobId2, '--message', '缺少源资料'],
      { encoding: 'utf8' },
    );
    expect(received).toHaveLength(2);
    expect(received[1]?.path).toBe('/api/bridge/fail');
    expect(received[1]?.body['message']).toBe('缺少源资料');
  });
});
