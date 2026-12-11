import { mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askJson, ModelError } from '@/lib/model.server';
import { maskClientMaterialsForLlm, unmaskClientNames } from '@/lib/pii-mask';
import {
  estimateCostRmb,
  getUserQuotaSummary,
  isUnlimitedOwner,
  recordUserTokenUsage,
  resolveUserQuotaAndKey,
  userQuotasPath,
} from '@/lib/quota.server';

type AdaptersModule = {
  validateBridgeCwd: (
    rawCwd: string,
    opts?: {
      allowedRoots?: string[] | string;
      homeDir?: string;
      env?: Record<string, string | undefined>;
      platform?: string;
    },
  ) => string;
  buildSanitizedChildEnv: (baseEnv?: Record<string, string | undefined>) => Record<string, string>;
  assertSafeWindowsCmdArgs: (args: unknown[]) => string[];
  buildSpawnSpec: (exe: string, args: string[], platform?: string) => { bin: string; argv: string[] };
  executeAdapterJob: (params: {
    adapter: { id: string; label: string; detail?: string; runner: unknown };
    adaptersMap?: Map<string, unknown>;
    job: Record<string, unknown>;
    context: Record<string, unknown>;
    homeDir: string;
    defaultCwd: string;
    signal?: AbortSignal;
    onLog: (line: string) => void;
  }) => Promise<unknown>;
};

type SidecarUiModule = {
  writeJobContextFile: (jobsDir: string, jobId: string, job: unknown, context: unknown) => Promise<string>;
  writeSchemaFile: (jobsDir: string, jobId: string, schema: unknown) => Promise<string>;
  stageContextImages: (context: unknown, jobsDir: string, jobId: string) => Promise<string[]>;
  cleanupJobArtifacts: (jobsDir: string, jobId: string) => Promise<{ removed: string[] }>;
  cleanupStaleJobArtifacts: (
    jobsDir: string,
    opts?: { jobId?: string; jobIds?: string[]; maxAgeMs?: number; nowMs?: number },
  ) => Promise<{ removed: string[] }>;
  validateSidecarHttpRequest: (headers?: Record<string, string | undefined>) => { ok: boolean; reason: string };
  startSidecarWebUi: (opts: {
    baseUrl?: string;
    token?: string;
    homeDir?: string;
    port?: number;
  }) => Promise<Server | null>;
};

const ADAPTERS_URL = pathToFileURL(resolve(process.cwd(), 'scripts/bridge/adapters.mjs')).href;
const SIDECAR_UI_URL = pathToFileURL(resolve(process.cwd(), 'scripts/bridge/sidecar-ui.mjs')).href;

async function loadAdapters(): Promise<AdaptersModule> {
  return (await import(/* @vite-ignore */ ADAPTERS_URL)) as AdaptersModule;
}

async function loadSidecarUi(): Promise<SidecarUiModule> {
  return (await import(/* @vite-ignore */ SIDECAR_UI_URL)) as SidecarUiModule;
}

const encoder = new TextEncoder();

function sseJsonResponse(jsonBody: string, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }): Response {
  const lines = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: jsonBody } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    ...(usage ? [`data: ${JSON.stringify({ choices: [], usage })}\n\n`] : []),
    'data: [DONE]\n\n',
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function sendRawLoopbackRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Bridge 本地执行沙箱加固（cwd 越权、环境变量脱敏、Windows 元字符、暂存清理、Sidecar Host/Origin 防护）', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length) {
      const srv = servers.pop()!;
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
    }
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('validateBridgeCwd 拦截敏感系统/凭据目录、控制字符、路径穿越与符号链接越狱，放行合法工作区', async () => {
    const adapters = await loadAdapters();
    const fakeHome = mkdtempSync(join(tmpdir(), 'xs-cwd-home-'));
    const wsDir = join(fakeHome, 'workspace', 'demo');
    const outsideDir = mkdtempSync(join(tmpdir(), 'xs-cwd-outside-'));
    tempDirs.push(fakeHome, outsideDir);
    mkdirSync(wsDir, { recursive: true });

    // 放行合法工作区子目录
    const ok = adapters.validateBridgeCwd(wsDir, { homeDir: fakeHome });
    expect(ok.endsWith('/workspace/demo')).toBe(true);

    // 通过 XIANSUO_BRIDGE_ALLOWED_ROOTS 放行额外受控根目录
    const okExtra = adapters.validateBridgeCwd(outsideDir, {
      homeDir: fakeHome,
      env: { XIANSUO_BRIDGE_ALLOWED_ROOTS: `${fakeHome},${outsideDir}` },
    });
    expect(okExtra).toContain('xs-cwd-outside-');

    // 拦截系统敏感目录
    expect(() => adapters.validateBridgeCwd('/etc', { homeDir: fakeHome })).toThrow(/系统目录|工作区/);
    expect(() => adapters.validateBridgeCwd('/private/etc', { homeDir: fakeHome })).toThrow(/系统目录|工作区/);
    expect(() => adapters.validateBridgeCwd('/System/Library', { homeDir: fakeHome })).toThrow(/系统目录/);
    expect(() => adapters.validateBridgeCwd('/usr/local', { homeDir: fakeHome })).toThrow(/系统目录/);
    expect(() => adapters.validateBridgeCwd('/bin', { homeDir: fakeHome })).toThrow(/系统目录/);
    expect(() => adapters.validateBridgeCwd('/sbin', { homeDir: fakeHome })).toThrow(/系统目录/);
    expect(() => adapters.validateBridgeCwd('C:\\Windows', { homeDir: fakeHome })).toThrow(/系统目录/);
    expect(() => adapters.validateBridgeCwd('C:\\Windows\\System32', { homeDir: fakeHome })).toThrow(/系统目录/);
    expect(() => adapters.validateBridgeCwd('C:\\Program Files\\Git', { homeDir: fakeHome })).toThrow(/系统目录/);

    // 即便显式放开根目录，敏感系统目录仍不可绕过
    expect(() =>
      adapters.validateBridgeCwd('/etc', {
        homeDir: fakeHome,
        allowedRoots: ['/'],
      }),
    ).toThrow(/系统目录/);

    // 拦截用户凭据目录与 .. 路径穿越
    expect(() => adapters.validateBridgeCwd(join(fakeHome, '.ssh'), { homeDir: fakeHome })).toThrow(/凭据目录/);
    expect(() => adapters.validateBridgeCwd('~/.ssh', { homeDir: fakeHome })).toThrow(/凭据目录/);
    expect(() => adapters.validateBridgeCwd('~/.aws/credentials', { homeDir: fakeHome })).toThrow(/凭据目录/);
    expect(() => adapters.validateBridgeCwd('~/.gnupg', { homeDir: fakeHome })).toThrow(/凭据目录/);
    expect(() => adapters.validateBridgeCwd('~/.kube', { homeDir: fakeHome })).toThrow(/凭据目录/);
    expect(() => adapters.validateBridgeCwd(join(wsDir, '..', '..', '.ssh'), { homeDir: fakeHome })).toThrow(/凭据目录/);
    expect(() => adapters.validateBridgeCwd(join(wsDir, ...Array<string>(12).fill('..'), 'etc'), { homeDir: fakeHome })).toThrow(/系统目录/);

    // 拦截空字节与控制字符
    expect(() => adapters.validateBridgeCwd(`${wsDir}\0evil`, { homeDir: fakeHome })).toThrow(/控制字符/);
    expect(() => adapters.validateBridgeCwd(`${wsDir}\nwhoami`, { homeDir: fakeHome })).toThrow(/控制字符/);

    // 拦截越界目录与符号链接越狱
    expect(() => adapters.validateBridgeCwd(outsideDir, { homeDir: fakeHome })).toThrow(/工作区根目录之外/);
    const symToEtc = join(wsDir, 'escape-etc');
    symlinkSync('/etc', symToEtc);
    expect(() => adapters.validateBridgeCwd(symToEtc, { homeDir: fakeHome })).toThrow(/系统目录/);
    const symToOutside = join(wsDir, 'escape-out');
    symlinkSync(outsideDir, symToOutside);
    expect(() => adapters.validateBridgeCwd(symToOutside, { homeDir: fakeHome })).toThrow(/工作区根目录之外/);
  });

  it('buildSanitizedChildEnv 剥离敏感密钥环境变量并保留 PATH / HOME / 代理 / NODE_*', async () => {
    const adapters = await loadAdapters();
    const sanitized = adapters.buildSanitizedChildEnv({
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/tester',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NODE_ENV: 'production',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      LLM_API_KEY: 'sk-master-secret',
      LOVABLE_API_KEY: 'lv-secret',
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'srk-secret',
      SESSION_SECRET: 'sess-secret',
      INTERNAL_DRAIN_SECRET: 'drain-secret',
      NEW_API_ADMIN_TOKEN: 'admin-token',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      AWS_SESSION_TOKEN: 'aws-session',
      GITHUB_TOKEN: 'ghp_secret',
      GH_TOKEN: 'gho_secret',
      OPENAI_API_KEY: 'sk-openai',
      DEEPSEEK_API_KEY: 'sk-deepseek',
      ANTHROPIC_API_KEY: 'sk-anthropic',
    });

    expect(sanitized['PATH']).toBe('/usr/local/bin:/usr/bin');
    expect(sanitized['HOME']).toBe('/Users/tester');
    expect(sanitized['HTTPS_PROXY']).toBe('http://127.0.0.1:7890');
    expect(sanitized['NODE_ENV']).toBe('production');
    expect(sanitized['ANTIGRAVITY_LS_ADDRESS']).toBe('127.0.0.1:9999');

    for (const secretKey of [
      'LLM_API_KEY',
      'LOVABLE_API_KEY',
      'SUPABASE_URL',
      'SUPABASE_SERVICE_ROLE_KEY',
      'SESSION_SECRET',
      'INTERNAL_DRAIN_SECRET',
      'NEW_API_ADMIN_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'OPENAI_API_KEY',
      'DEEPSEEK_API_KEY',
      'ANTHROPIC_API_KEY',
    ]) {
      expect(sanitized[secretKey]).toBeUndefined();
    }
  });

  it('assertSafeWindowsCmdArgs 与 buildSpawnSpec 拦截 Windows .cmd/.bat 元字符注入', async () => {
    const adapters = await loadAdapters();

    expect(adapters.assertSafeWindowsCmdArgs(['-p', '正常文案任务', '--model', 'gemini-4-neon-xhigh'])).toEqual([
      '-p',
      '正常文案任务',
      '--model',
      'gemini-4-neon-xhigh',
    ]);

    for (const bad of ['hello & calc', 'foo | dir', '%TEMP%\\x', 'a > b.txt', 'a < b.txt', 'a^b', 'line1\nwhoami', 'line1\r\nver']) {
      expect(() => adapters.assertSafeWindowsCmdArgs(['-p', bad])).toThrow(/元字符/);
      expect(() => adapters.buildSpawnSpec('C:\\tools\\agent.cmd', ['-p', bad], 'win32')).toThrow(/元字符/);
    }

    const safeWin = adapters.buildSpawnSpec('C:\\tools\\agent.cmd', ['-p', 'clean prompt'], 'win32');
    expect(safeWin.argv).toContain('/d');
    expect(safeWin.argv).toContain('/v:off');
    expect(safeWin.argv).toContain('/s');
    expect(safeWin.argv).toContain('/c');
    expect(safeWin.argv).toContain('C:\\tools\\agent.cmd');
  });

  it('cleanupStaleJobArtifacts 清理指定任务暂存与超过 24h 的孤儿文件，且 executeAdapterJob 失败后也在 finally 清理', async () => {
    const sidecarUi = await loadSidecarUi();
    const adapters = await loadAdapters();
    const homeDir = mkdtempSync(join(tmpdir(), 'xs-bridge-jobs-'));
    tempDirs.push(homeDir);
    const jobsDir = join(homeDir, 'jobs');

    const jobJson = await sidecarUi.writeJobContextFile(jobsDir, 'job-done-1', { id: 'job-done-1' }, { note: 'secret' });
    const jobSchema = await sidecarUi.writeSchemaFile(jobsDir, 'job-done-1', { type: 'object' });
    await sidecarUi.stageContextImages(
      { images: [{ name: 'shot.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }] },
      jobsDir,
      'job-done-1',
    );
    const jobImg = join(jobsDir, 'job-done-1-img-1.png');

    // 创建一个超过 24h 的孤儿文件和一个新文件（<24h）
    const orphanFile = join(jobsDir, 'orphan-old.json');
    const orphanImg = join(jobsDir, 'orphan-old-img-1.png');
    const freshFile = join(jobsDir, 'fresh-other.json');
    writeFileSync(orphanFile, '{}', 'utf8');
    writeFileSync(orphanImg, 'png', 'utf8');
    writeFileSync(freshFile, '{}', 'utf8');

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 25 * 60 * 60 * 1000);
    utimesSync(orphanFile, oldTime, oldTime);
    utimesSync(orphanImg, oldTime, oldTime);

    const swept = await sidecarUi.cleanupStaleJobArtifacts(jobsDir, { jobId: 'job-done-1', nowMs });
    expect(swept.removed).toEqual(
      expect.arrayContaining(['job-done-1.json', 'job-done-1-schema.json', 'job-done-1-img-1.png', 'orphan-old.json', 'orphan-old-img-1.png']),
    );
    expect(existsSync(jobJson)).toBe(false);
    expect(existsSync(jobSchema)).toBe(false);
    expect(existsSync(jobImg)).toBe(false);
    expect(existsSync(orphanFile)).toBe(false);
    expect(existsSync(orphanImg)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);

    // 验证 executeAdapterJob 遇到非法 cwd 抛出后，finally 仍立刻删掉已落盘的 context 与图片
    await expect(
      adapters.executeAdapterJob({
        adapter: { id: 'mock', label: 'Mock', runner: { type: 'cli', exe: '/bin/echo', buildArgs: (p: string) => [p] } },
        job: { id: 'job-fail-clean', agentId: 'mock', kind: 'task_step', cwd: '/etc' },
        context: { images: [{ name: 'a.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }] },
        homeDir,
        defaultCwd: homeDir,
        onLog: () => {},
      }),
    ).rejects.toThrow(/系统目录/);

    expect(existsSync(join(jobsDir, 'job-fail-clean.json'))).toBe(false);
    expect(existsSync(join(jobsDir, 'job-fail-clean-img-1.png'))).toBe(false);
  });

  it('Sidecar Web UI 严格校验回环 Host 并拦截跨站 Origin / Sec-Fetch-Site: cross-site 请求', async () => {
    const sidecarUi = await loadSidecarUi();

    expect(sidecarUi.validateSidecarHttpRequest({ host: '127.0.0.1:4321' }).ok).toBe(true);
    expect(sidecarUi.validateSidecarHttpRequest({ host: 'localhost:4321', origin: 'http://localhost:4321', 'sec-fetch-site': 'same-origin' }).ok).toBe(true);
    expect(sidecarUi.validateSidecarHttpRequest({ host: '[::1]:4321' }).ok).toBe(true);

    expect(sidecarUi.validateSidecarHttpRequest({ host: 'evil.example:4321' }).ok).toBe(false);
    expect(sidecarUi.validateSidecarHttpRequest({ host: '127.0.0.1.evil.com:4321' }).ok).toBe(false);
    expect(sidecarUi.validateSidecarHttpRequest({ host: '127.0.0.1:4321', 'sec-fetch-site': 'cross-site' }).ok).toBe(false);
    expect(sidecarUi.validateSidecarHttpRequest({ host: '127.0.0.1:4321', origin: 'https://attacker.example' }).ok).toBe(false);
    expect(sidecarUi.validateSidecarHttpRequest({ host: '127.0.0.1:4321', origin: 'null' }).ok).toBe(false);

    const homeDir = mkdtempSync(join(tmpdir(), 'xs-sidecar-http-'));
    tempDirs.push(homeDir);
    const srv = await sidecarUi.startSidecarWebUi({ homeDir, port: 0 });
    expect(srv).not.toBeNull();
    servers.push(srv!);
    const addr = srv!.address();
    if (!addr || typeof addr === 'string') throw new Error('expected bound tcp port');

    const okRes = await sendRawLoopbackRequest(addr.port, '/', { Host: `127.0.0.1:${addr.port}` });
    expect(okRes.status).toBe(200);

    const badHost = await sendRawLoopbackRequest(addr.port, '/', { Host: `evil.example:${addr.port}` });
    expect(badHost.status).toBe(403);

    const badOrigin = await sendRawLoopbackRequest(addr.port, '/__sidecar_api/targets', {
      Host: `127.0.0.1:${addr.port}`,
      Origin: 'https://evil.example',
    });
    expect(badOrigin.status).toBe(403);

    const crossSite = await sendRawLoopbackRequest(addr.port, '/__sidecar_api/targets', {
      Host: `127.0.0.1:${addr.port}`,
      'Sec-Fetch-Site': 'cross-site',
    });
    expect(crossSite.status).toBe(403);
  });
});

describe('单用户 ¥5 体验配额治理与上游中转子密钥签发（零 DB 迁移）', () => {
  const origEnv = { ...process.env };
  const tempDirs: string[] = [];

  beforeEach(() => {
    const dataDir = mkdtempSync(join(tmpdir(), 'xs-quota-data-'));
    tempDirs.push(dataDir);
    process.env['XIANSHUO_DATA_DIR'] = dataDir;
    process.env['AUTH_MODE'] = 'wechat';
    process.env['LLM_BASE_URL'] = 'https://mock-llm.example/v1';
    process.env['LLM_API_KEY'] = 'sk-master-global-key-9999';
    process.env['LLM_MODEL'] = 'deepseek-chat';
    delete process.env['LLM_USER_QUOTA_RMB'];
    delete process.env['LLM_UNLIMITED_OWNER_IDS'];
    delete process.env['NEW_API_ADMIN_URL'];
    delete process.env['NEW_API_ADMIN_TOKEN'];
    delete process.env['LLM_PRICE_INPUT_RMB_PER_1M'];
    delete process.env['LLM_PRICE_OUTPUT_RMB_PER_1M'];
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    vi.restoreAllMocks();
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('按模型单价累计消费，达到 ¥5 时抛 HTTP 402 ModelError 且阻断上游 LLM 请求', async () => {
    expect(estimateCostRmb(1_000_000, 0, 'deepseek-chat')).toBe(2);
    expect(estimateCostRmb(0, 1_000_000, 'deepseek-chat')).toBe(8);
    expect(estimateCostRmb(500_000, 500_000, 'deepseek-chat')).toBe(5);
    expect(estimateCostRmb(1_000_000, 0, 'deepseek-reasoner')).toBe(4);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      sseJsonResponse('{"ok":true}', { prompt_tokens: 500_000, completion_tokens: 500_000, total_tokens: 1_000_000 }),
    );

    // 第一次调用消费刚好 ¥5（50万输入=¥1 + 50万输出=¥4）
    const out = await askJson({
      name: 'quota_spend_call',
      ownerId: 'user-trial-1',
      system: '输出 JSON',
      user: { msg: 'hi' },
      schema: { type: 'object' },
      parse: (v) => v as { ok: boolean },
    });
    expect(out).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const summary = await getUserQuotaSummary('user-trial-1');
    expect(summary).toMatchObject({
      ownerId: 'user-trial-1',
      limitRmb: 5,
      spentRmb: 5,
      remainingRmb: 0,
      calls: 1,
      hasSubKey: false,
      unlimited: false,
    });

    // 第二次调用必须在发往上游前被拦截（HTTP 402）
    let caught: unknown;
    try {
      await askJson({
        name: 'quota_blocked_call',
        ownerId: 'user-trial-1',
        system: '输出 JSON',
        user: { msg: 'second' },
        schema: { type: 'object' },
        parse: (v) => v,
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ModelError);
    expect((caught as ModelError).status).toBe(402);
    expect((caught as ModelError).unknownOutcome).toBe(false);
    expect((caught as ModelError).message).toContain('免费体验额度（¥5）已用完');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('LLM_UNLIMITED_OWNER_IDS 豁免机主账号，且 AUTH_MODE=local 完全跳过配额限制', async () => {
    process.env['LLM_UNLIMITED_OWNER_IDS'] = 'boss-owner-01, co-owner-02';
    expect(isUnlimitedOwner('boss-owner-01')).toBe(true);
    expect(isUnlimitedOwner('normal-user')).toBe(false);

    // 即使累计超过 ¥5，白名单机主依然放行
    await recordUserTokenUsage('boss-owner-01', { promptTokens: 2_000_000, completionTokens: 1_000_000, effectiveTokens: 3_000_000 }, 'deepseek-chat');
    const resolvedBoss = await resolveUserQuotaAndKey('boss-owner-01');
    expect(resolvedBoss.unlimited).toBe(true);
    expect(resolvedBoss.spentRmb).toBe(12);

    const bossSummary = await getUserQuotaSummary('boss-owner-01');
    expect(bossSummary.unlimited).toBe(true);
    expect(bossSummary.spentRmb).toBe(12);

    // local 模式（用户自配密钥）直接放行，即使已消费超过 ¥5
    await recordUserTokenUsage('local-user-1', { promptTokens: 2_000_000, completionTokens: 1_000_000, effectiveTokens: 3_000_000 }, 'deepseek-chat');
    process.env['AUTH_MODE'] = 'local';
    const resolvedLocal = await resolveUserQuotaAndKey('local-user-1');
    expect(resolvedLocal.unlimited).toBe(true);
    expect(resolvedLocal.keyOverride).toBeNull();
  });

  it('配置 NEW_API_ADMIN_URL/TOKEN 时自动签发限额子密钥、AES-256-GCM 密文落盘、不写明文日志且后续调用复用子密钥', async () => {
    process.env['NEW_API_ADMIN_URL'] = 'https://newapi.internal';
    process.env['NEW_API_ADMIN_TOKEN'] = 'root-admin-token-secret';
    const provisionedSubKey = 'sk-subkey-user42-SUPERSECRET-7788';

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const authHeadersSentToLlm: string[] = [];
    let newApiProvisionCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://newapi.internal/api/token/') {
        newApiProvisionCalls += 1;
        const headers = init?.headers as Record<string, string>;
        expect(headers['Authorization']).toBe('Bearer root-admin-token-secret');
        const body = JSON.parse(String(init?.body ?? '{}')) as { remain_quota: number; unlimited_quota: boolean };
        expect(body.unlimited_quota).toBe(false);
        expect(body.remain_quota).toBeGreaterThan(0);
        return new Response(JSON.stringify({ success: true, data: { id: 101, key: provisionedSubKey } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://mock-llm.example/v1/chat/completions') {
        const headers = init?.headers as Record<string, string>;
        authHeadersSentToLlm.push(headers['Authorization'] ?? '');
        return sseJsonResponse('{"reply":"ok"}', { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    });

    // 第 1 次调用：签发子密钥并使用子密钥请求 LLM（绝不使用全局主 Key）
    const res1 = await askJson({
      name: 'subkey_call_1',
      ownerId: 'user-42',
      system: 's',
      user: { q: 1 },
      schema: { type: 'object' },
      parse: (v) => v as { reply: string },
    });
    expect(res1).toEqual({ reply: 'ok' });
    expect(newApiProvisionCalls).toBe(1);
    expect(authHeadersSentToLlm[0]).toBe(`Bearer ${provisionedSubKey}`);
    expect(authHeadersSentToLlm[0]).not.toContain('sk-master-global-key-9999');

    // 检查磁盘文件为密文，绝不含明文子密钥；日志也不含明文子密钥
    const rawDisk = readFileSync(userQuotasPath(), 'utf8');
    expect(rawDisk).not.toContain(provisionedSubKey);
    expect(rawDisk).toContain('7788');
    const allLogs = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(allLogs).not.toContain(provisionedSubKey);
    expect(allLogs).not.toContain('root-admin-token-secret');

    const summary = await getUserQuotaSummary('user-42');
    expect(summary.hasSubKey).toBe(true);
    expect(summary.calls).toBe(1);

    // 第 2 次调用：解密复用已缓存子密钥，不再重复调用中转管理接口
    const res2 = await askJson({
      name: 'subkey_call_2',
      ownerId: 'user-42',
      system: 's',
      user: { q: 2 },
      schema: { type: 'object' },
      parse: (v) => v as { reply: string },
    });
    expect(res2).toEqual({ reply: 'ok' });
    expect(newApiProvisionCalls).toBe(1);
    expect(authHeadersSentToLlm[1]).toBe(`Bearer ${provisionedSubKey}`);
  });
});

describe('出站 LLM 客户隐私脱敏与还原（pii-mask.ts）', () => {
  it('支持手工别名与自动 客户A/B/C 编号、处理长短前缀不串台并无损往返还原', () => {
    const materials = [
      { id: 'c1', kind: 'client', title: '张伟跟进记录', content: '张伟本周预算 5 万，与张伟强一起决策。', real_name: '张伟', alias: '客户A' },
      { id: 'c2', kind: 'client', title: '张伟强企业版咨询', content: '张伟强希望先试用两周。', real_name: '张伟强', alias: '' },
      { id: 'c3', kind: 'client', title: '李明复盘', content: '李明已签约，感谢张伟推荐。', real_name: '李明', alias: '' },
      { id: 'k1', kind: 'knowledge', title: '内部话术', content: '参考张伟与李明的真实成交案例。', real_name: '', alias: '' },
    ];

    const promptText = '请对比张伟强、张伟和李明三位客户的需求差异，并给张伟写一段回访话术。';
    const masked = maskClientMaterialsForLlm(materials, { text: promptText });

    expect(masked.replacements).toEqual([
      { realName: '张伟', alias: '客户A' },
      { realName: '张伟强', alias: '客户B' },
      { realName: '李明', alias: '客户C' },
    ]);

    // 确认出站文本与资料结构均不含真实客户姓名，且 张伟强 没有被误拆成 客户A强
    expect(masked.maskedText).toBe('请对比客户B、客户A和客户C三位客户的需求差异，并给客户A写一段回访话术。');
    expect(masked.maskedText).not.toContain('张伟');
    expect(masked.maskedText).not.toContain('李明');
    expect(masked.maskedMaterials[0]?.real_name).toBe('客户A');
    expect(masked.maskedMaterials[1]?.title).toBe('客户B企业版咨询');
    expect(masked.maskedMaterials[3]?.content).toBe('参考客户A与客户C的真实成交案例。');

    // 模型返回后单趟还原回真实客户姓名
    const restored = unmaskClientNames(masked.maskedText, masked.replacements);
    expect(restored).toBe(promptText);

    // 未传 text 时自动拼装脱敏资料正文，且支持 enabled: false 原样透传
    const withoutText = maskClientMaterialsForLlm(materials);
    expect(withoutText.maskedText).not.toContain('张伟');
    expect(withoutText.maskedText).toContain('客户B企业版咨询');

    const disabled = maskClientMaterialsForLlm(materials, { text: promptText, enabled: false });
    expect(disabled.maskedText).toBe(promptText);
    expect(disabled.replacements).toEqual([]);
  });
});
