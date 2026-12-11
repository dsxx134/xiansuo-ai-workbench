import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OWNER_NOTIFY_SETTINGS,
  OWNER_NOTIFY_BODY_MAX,
  OWNER_NOTIFY_TITLE_MAX,
  buildOwnerNotification,
  isPrivateOrReservedIp,
  isWithinQuietHours,
  pruneOwnerNotifyLogs,
  shouldEmitOwnerNotification,
  validateWebhookUrl,
  type OwnerNotifyLog,
  type OwnerNotifySettings,
} from '@/lib/owner-notify';
import {
  ackOwnerNotifications,
  enqueueOwnerNotification,
  failBridgeJob,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  saveOwnerNotifyConfig,
  sendTestOwnerNotification,
  updatePrimaryEngine,
} from '@/lib/bridge.server';
import { DEFAULT_PRIMARY_ENGINE_MODEL } from '@/lib/device-bridge';
import { kbShape } from '@/lib/settings-shape';

interface NotifyModule {
  buildDesktopNotifyInvocation: (
    item: Record<string, unknown>,
    opts?: { platform?: string; env?: Record<string, string | undefined>; baseUrl?: string },
  ) =>
    | { skipped: true; reason: string }
    | {
        skipped: false;
        command: string;
        args: string[];
        options: { shell: boolean; timeout: number; env?: Record<string, string | undefined> };
      };
  buildFeishuSendArgs: (
    item: Record<string, unknown>,
    openId: string,
    baseUrl?: string,
  ) => { command: string; args: string[]; options: { shell: boolean } };
  buildWebhookRequest: (
    item: Record<string, unknown>,
    baseUrl?: string,
  ) => { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> };
  deliverNotification: (
    item: Record<string, unknown>,
    opts?: { dryRun?: boolean; baseUrl?: string; platform?: string; env?: Record<string, string | undefined> },
  ) => Promise<{
    id: string;
    status: 'sent' | 'failed' | 'skipped';
    channels: string[];
    error: string;
    planned?: {
      feishuBot?: { command: string; args: string[]; shell: boolean };
      desktop?: { command: string; args: string[]; shell: boolean; envTitle?: string; envBody?: string };
      webhook?: { method: string; body: Record<string, unknown> };
    };
  }>;
  detectFeishuReady: (opts?: {
    force?: boolean;
    execFileFn?: () => Promise<{ stdout: string; stderr: string }>;
  }) => Promise<{ ready: boolean; botReady: boolean; openId: string }>;
}

const NOTIFY_URL = pathToFileURL(resolve(process.cwd(), 'scripts/bridge/notify.mjs')).href;
const loadNotifyMod = () => import(/* @vite-ignore */ NOTIFY_URL) as Promise<NotifyModule>;

const USER = '00000000-0000-4000-8000-000000000001';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

function makeEnabledNotifyConfig(overrides: Partial<OwnerNotifySettings> = {}): OwnerNotifySettings {
  return {
    ...DEFAULT_OWNER_NOTIFY_SETTINGS,
    enabled: true,
    channels: {
      feishuBot: { enabled: true, targetOpenId: 'ou_test_owner_123' },
      desktop: { enabled: true },
      webhook: { enabled: false, platform: 'generic', url: '' },
    },
    quietHours: { enabled: false, start: '23:30', end: '07:30' },
    ...overrides,
  };
}

function makeMockDb(initialKb: unknown = {}, opts: { throwOnSettings?: boolean } = {}) {
  let kbRow: Record<string, unknown> = { owner_id: USER, kb: initialKb, updated_at: new Date().toISOString() };
  const queryBuilder = (table: string) => {
    let op: 'select' | 'upsert' | 'update' | 'insert' = 'select';
    let patch: Record<string, unknown> = {};
    let wantSingle = false;
    const b: Record<string, unknown> = {
      select() { return b; },
      upsert(v: Record<string, unknown>) { op = 'upsert'; patch = v; return b; },
      update(v: Record<string, unknown>) { op = 'update'; patch = v; return b; },
      insert() { op = 'insert'; return b; },
      eq() { return b; },
      in() { return b; },
      neq() { return b; },
      is() { return b; },
      order() { return b; },
      limit() { return b; },
      maybeSingle() { wantSingle = true; return b; },
      single() { wantSingle = true; return b; },
      then(resolve: (v: unknown) => void) {
        if (table === 'workbench_settings') {
          if (opts.throwOnSettings) {
            return resolve({ data: null, error: { message: 'db down' } });
          }
          if (op === 'upsert') kbRow = { ...kbRow, ...patch };
          return resolve({ data: kbRow, error: null });
        }
        return resolve({ data: wantSingle ? null : [], error: null });
      },
    };
    return b;
  };
  const db = {
    from(table: string) {
      return queryBuilder(table);
    },
    async rpc() {
      return { data: null, error: null };
    },
  };
  return {
    caller: { db: db as never, userId: USER },
    getKb: () => kbShape.parse(kbRow['kb']),
    setKb: (next: unknown) => {
      kbRow = { ...kbRow, kb: next };
    },
  };
}

describe('owner-notify pure rules', () => {
  it('formats all 4 event kinds + test with length bounds, clickable links, and token redaction', () => {
    const baseUrl = 'https://work.example.com/';
    const cases = [
      { kind: 'needs_review' as const, badge: '【待验收】' },
      { kind: 'needs_input' as const, badge: '【待补充】' },
      { kind: 'step_failed' as const, badge: '【执行受阻】' },
      { kind: 'task_done' as const, badge: '【已完成】' },
      { kind: 'test' as const, badge: '【测试通知】' },
    ];
    for (const c of cases) {
      const built = buildOwnerNotification(
        {
          kind: c.kind,
          taskId: c.kind === 'test' ? '' : TASK_ID,
          taskTitle: 'A'.repeat(200),
          stepId: 's1',
          stepTitle: 'B'.repeat(100),
          summary: `产出就绪 Bearer secret_token_123456 xsb_owner.dev.secretval sk-proj-1234567890 ${'摘要'.repeat(200)}`,
          error: `失败原因 Bearer top_secret_xyz ${'错误'.repeat(200)}`,
        },
        baseUrl,
      );
      expect(built.title.startsWith(c.badge)).toBe(true);
      expect(built.title.length).toBeLessThanOrEqual(OWNER_NOTIFY_TITLE_MAX);
      expect(built.body.length).toBeLessThanOrEqual(OWNER_NOTIFY_BODY_MAX);
      expect(built.body).not.toContain('secret_token_123456');
      expect(built.body).not.toContain('xsb_owner.dev.secretval');
      expect(built.body).not.toContain('sk-proj-1234567890');
      expect(built.body).not.toContain('top_secret_xyz');
      expect(built.url).toBe(
        c.kind === 'test' ? 'https://work.example.com/settings' : `https://work.example.com/tasks/${TASK_ID}`,
      );
    }
  });

  it('enforces master toggle, task_done opt-in, and 60-minute deduplication by (taskId, stepId, kind)', () => {
    const nowMs = Date.parse('2026-12-10T06:00:00.000Z'); // 14:00 Asia/Shanghai
    const disabledCfg = makeEnabledNotifyConfig({ enabled: false });

    expect(
      shouldEmitOwnerNotification({ kind: 'needs_review', taskId: TASK_ID, stepId: 's1' }, [], disabledCfg, nowMs).emit,
    ).toBe(false);
    // test 绕过总开关方便连通性验证
    expect(shouldEmitOwnerNotification({ kind: 'test' }, [], disabledCfg, nowMs).emit).toBe(true);

    const cfg = makeEnabledNotifyConfig({ notifyOnTaskDone: false });
    const taskDoneBlocked = shouldEmitOwnerNotification(
      { kind: 'task_done', taskId: TASK_ID, stepId: 's2' },
      [],
      cfg,
      nowMs,
    );
    expect(taskDoneBlocked.emit).toBe(false);
    expect(taskDoneBlocked.reason).toBe('task_done_disabled');

    const recentSent: OwnerNotifyLog = {
      id: 'n1',
      kind: 'needs_review',
      taskId: TASK_ID,
      stepId: 's1',
      title: 't',
      status: 'sent',
      channels: ['feishuBot'],
      error: '',
      at: new Date(nowMs - 30 * 60_000).toISOString(),
    };
    const deduped = shouldEmitOwnerNotification(
      { kind: 'needs_review', taskId: TASK_ID, stepId: 's1' },
      [recentSent],
      cfg,
      nowMs,
    );
    expect(deduped.emit).toBe(false);
    expect(deduped.reason).toBe('deduplicated_60m');

    // 不同 stepId 或超过 60 分钟允许再次发送
    expect(
      shouldEmitOwnerNotification({ kind: 'needs_review', taskId: TASK_ID, stepId: 's2' }, [recentSent], cfg, nowMs)
        .emit,
    ).toBe(true);
    expect(
      shouldEmitOwnerNotification(
        { kind: 'needs_review', taskId: TASK_ID, stepId: 's1' },
        [recentSent],
        cfg,
        nowMs + 31 * 60_000,
      ).emit,
    ).toBe(true);
  });

  it('handles overnight wrap-around quietHours (23:30–07:30 Asia/Shanghai) cleanly', () => {
    const qh = { enabled: true, start: '23:30', end: '07:30' };
    expect(isWithinQuietHours(Date.parse('2026-12-10T23:29:00+08:00'), qh)).toBe(false);
    expect(isWithinQuietHours(Date.parse('2026-12-10T23:30:00+08:00'), qh)).toBe(true);
    expect(isWithinQuietHours(Date.parse('2026-12-11T02:15:00+08:00'), qh)).toBe(true);
    expect(isWithinQuietHours(Date.parse('2026-12-11T07:29:00+08:00'), qh)).toBe(true);
    expect(isWithinQuietHours(Date.parse('2026-12-11T07:30:00+08:00'), qh)).toBe(false);

    // 飞书 + 桌面同开：免打扰时段静默桌面、保留飞书分流
    const bothCfg = makeEnabledNotifyConfig({ quietHours: qh });
    const at2am = Date.parse('2026-12-11T02:00:00+08:00');
    const split = shouldEmitOwnerNotification({ kind: 'needs_review', taskId: TASK_ID, stepId: 's1' }, [], bothCfg, at2am);
    expect(split.emit).toBe(true);
    expect(split.sendDesktop).toBe(false);
    expect(split.sendFeishu).toBe(true);
    expect(split.reason).toBe('quiet_hours_desktop_muted');

    // 仅开桌面：免打扰时段完全静默
    const desktopOnly = makeEnabledNotifyConfig({
      quietHours: qh,
      channels: {
        feishuBot: { enabled: false, targetOpenId: '' },
        desktop: { enabled: true },
        webhook: { enabled: false, platform: 'generic', url: '' },
      },
    });
    const mutedAll = shouldEmitOwnerNotification(
      { kind: 'needs_review', taskId: TASK_ID, stepId: 's1' },
      [],
      desktopOnly,
      at2am,
    );
    expect(mutedAll.emit).toBe(false);
    expect(mutedAll.reason).toBe('quiet_hours');
  });

  it('prunes notification logs to newest limit', () => {
    const logs: OwnerNotifyLog[] = Array.from({ length: 130 }, (_, i) => ({
      id: `log-${i}`,
      kind: 'needs_review',
      taskId: TASK_ID,
      stepId: 's1',
      title: 't',
      status: 'sent',
      channels: ['desktop'],
      error: '',
      at: new Date(Date.parse('2026-12-10T00:00:00Z') + i * 1000).toISOString(),
    }));
    const pruned = pruneOwnerNotifyLogs(logs, 100);
    expect(pruned).toHaveLength(100);
    expect(pruned[0]?.id).toBe('log-129');
    expect(pruned[99]?.id).toBe('log-30');
  });

  it('blocks SSRF webhook URLs (http, localhost, private/loopback/metadata/CGNAT/IPv6-mapped) and allows public HTTPS webhooks', () => {
    const blockedUrls = [
      'http://127.0.0.1:3300/api/internal/drain',
      'http://localhost/api/internal/run-due-activations',
      'https://localhost/hook',
      'https://sub.localhost/hook',
      'https://printer.local/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://127.0.0.1/hook',
      'https://0.0.0.0/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/hook',
      'https://172.16.0.5/hook',
      'https://192.168.1.10/hook',
      'https://100.64.0.1/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[fc00::1]/hook',
      'https://[fd12:3456::1]/hook',
      'https://[fe80::1]/hook',
      'file:///etc/passwd',
      'http://open.feishu.cn/open-apis/bot/v2/hook/abc',
    ];
    for (const raw of blockedUrls) {
      const res = validateWebhookUrl(raw);
      expect(res.ok, `expected blocked: ${raw}`).toBe(false);
    }

    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.20.30.40')).toBe(true);
    expect(isPrivateOrReservedIp('172.31.255.1')).toBe(true);
    expect(isPrivateOrReservedIp('172.32.0.1')).toBe(false);
    expect(isPrivateOrReservedIp('192.168.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('100.100.100.200')).toBe(true);
    expect(isPrivateOrReservedIp('100.128.0.1')).toBe(false);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fd00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);

    const allowed = validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc-123');
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.url.hostname).toBe('open.feishu.cn');
    }
  });
});

describe('owner-notify server queue & non-blocking guarantees', () => {
  it('enqueues, deduplicates, acknowledges notifications, and never throws on DB failure', async () => {
    const mock = makeMockDb(kbShape.parse({}));
    await saveOwnerNotifyConfig(mock.caller, {
      enabled: true,
      notifyOnTaskDone: false,
      channels: {
        feishuBot: { enabled: true, targetOpenId: 'ou_owner_abc' },
        desktop: { enabled: true },
        webhook: { enabled: false, platform: 'generic', url: '' },
      },
      quietHours: { enabled: false, start: '23:30', end: '07:30' },
    });

    const nowMs = Date.parse('2026-12-10T10:00:00+08:00');
    const first = await enqueueOwnerNotification(
      mock.caller.db,
      USER,
      { kind: 'needs_review', taskId: TASK_ID, taskTitle: '复盘任务', stepId: 's1', stepTitle: '整理纪要', summary: '已产出 3 张卡' },
      { baseUrl: 'http://localhost:3300', nowMs },
    );
    expect(first.queued).toBe(true);
    expect(mock.getKb().ownerNotify.pending).toHaveLength(1);
    expect(mock.getKb().ownerNotify.logs[0]?.status).toBe('queued');

    // 60 分钟内重复事件不重复入队
    const dup = await enqueueOwnerNotification(
      mock.caller.db,
      USER,
      { kind: 'needs_review', taskId: TASK_ID, taskTitle: '复盘任务', stepId: 's1', stepTitle: '整理纪要' },
      { baseUrl: 'http://localhost:3300', nowMs: nowMs + 5 * 60_000 },
    );
    expect(dup.queued).toBe(false);
    expect(dup.reason).toBe('deduplicated_60m');

    await ackOwnerNotifications(mock.caller.db, USER, [
      { id: first.item!.id, status: 'sent', channels: ['feishuBot', 'desktop'], error: '' },
    ]);
    expect(mock.getKb().ownerNotify.pending).toHaveLength(0);
    expect(mock.getKb().ownerNotify.logs[0]?.status).toBe('sent');
    expect(mock.getKb().ownerNotify.logs[0]?.channels).toEqual(['feishuBot', 'desktop']);

    // DB 故障时绝不抛出或阻断主流程
    const broken = makeMockDb(kbShape.parse({}), { throwOnSettings: true });
    const safeRes = await enqueueOwnerNotification(broken.caller.db, USER, {
      kind: 'step_failed',
      taskId: TASK_ID,
      stepId: 's1',
      error: 'boom',
    });
    expect(safeRes.queued).toBe(false);
    expect(safeRes.reason).toBe('error');
  });

  it('queues test notification for online device and enqueues step_failed on failBridgeJob', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    try {
      const mock = makeMockDb(kbShape.parse({}));
      await saveOwnerNotifyConfig(mock.caller, {
        enabled: true,
        channels: {
          feishuBot: { enabled: true, targetOpenId: 'ou_owner_abc' },
          desktop: { enabled: true },
          webhook: { enabled: false, platform: 'generic', url: '' },
        },
        quietHours: { enabled: false, start: '23:30', end: '07:30' },
      });
      const { device } = await registerBridgeDevice(mock.caller, { name: 'Mac', role: 'dev' });
      await recordDeviceHeartbeat(
        { caller: mock.caller, deviceId: device.id, deviceName: device.name },
        { platform: 'darwin-arm64', hostname: 'mac', agents: [], sidecarMode: true, defaultCwd: '', recentDirs: [] },
      );
      await updatePrimaryEngine(mock.caller, { mode: 'device', deviceId: device.id, model: DEFAULT_PRIMARY_ENGINE_MODEL });

      const testRes = await sendTestOwnerNotification(mock.caller, { baseUrl: 'http://localhost:3300' });
      expect(testRes.ok).toBe(true);
      expect(testRes.queued).toBe(true);
      expect(testRes.onlineDeviceCount).toBe(1);

      // 写入一个运行中 job 并触发 failBridgeJob，应自动入队 step_failed 通知
      const failJobId = '55555555-5555-4555-8555-555555555555';
      const kbWithJob = mock.getKb();
      mock.setKb({
        ...kbWithJob,
        bridge: {
          ...kbWithJob.bridge,
          jobs: [
            {
              id: failJobId,
              kind: 'task_step',
              deviceId: device.id,
              deviceName: device.name,
              agentId: 'agy-app',
              agentLabel: 'Antigravity',
              model: DEFAULT_PRIMARY_ENGINE_MODEL,
              cwd: '',
              cwdMode: 'direct',
              deliveryMode: 'mcp_async',
              conversationId: '',
              resumeConversationId: '',
              queueReason: '',
              triggeredBy: '到点自动激活',
              origin: 'auto_schedule',
              taskId: TASK_ID,
              taskTitle: '定时任务',
              stepId: 's1',
              stepTitle: '步骤一',
              chatScope: '',
              chatSessionId: '',
              chatSurface: '',
              playbookId: '',
              citedMaterialIds: [],
              prompt: '',
              status: 'running',
              createdAt: new Date().toISOString(),
              startedAt: new Date().toISOString(),
              finishedAt: '',
              progress: '',
              logs: [],
              resultSummary: '',
              error: '',
              artifacts: [],
            },
          ],
        },
      });

      await failBridgeJob(
        { caller: mock.caller, deviceId: device.id, deviceName: device.name },
        { jobId: failJobId, message: '执行失败测试' },
      );
      const pendingKinds = mock.getKb().ownerNotify.pending.map((p) => p.kind);
      expect(pendingKinds).toContain('step_failed');

      // saveOwnerNotifyConfig 拒绝不安全的内网/明文 Webhook URL
      await expect(
        saveOwnerNotifyConfig(mock.caller, {
          enabled: true,
          channels: {
            feishuBot: { enabled: false, targetOpenId: '' },
            desktop: { enabled: false },
            webhook: { enabled: true, platform: 'generic', url: 'http://127.0.0.1:3300/api/internal/drain' },
          },
          quietHours: { enabled: false, start: '23:30', end: '07:30' },
        }),
      ).rejects.toThrow(/安全校验|HTTPS|本机/);

      // 即使历史配置中残留内网 Webhook，无在线设备直投时 sendWebhookDirectly 仍强拦截
      const offlineMock = makeMockDb({
        ...kbShape.parse({}),
        ownerNotify: {
          ...DEFAULT_OWNER_NOTIFY_SETTINGS,
          enabled: true,
          channels: {
            feishuBot: { enabled: false, targetOpenId: '' },
            desktop: { enabled: false },
            webhook: { enabled: true, platform: 'generic', url: 'https://169.254.169.254/latest/meta-data/' },
          },
        },
      });
      const ssrfDirect = await sendTestOwnerNotification(offlineMock.caller);
      expect(ssrfDirect.ok).toBe(false);
      expect(ssrfDirect.deliveredDirectly).toBe(false);
      expect(ssrfDirect.reason).toContain('不允许');
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
    }
  });
});

describe('scripts/bridge/notify.mjs dryRun & command injection safety', () => {
  it('builds safe shell:false lark-cli and osascript invocations with argv isolation (zero AppleScript injection)', async () => {
    const { buildDesktopNotifyInvocation, deliverNotification } = await loadNotifyMod();
    const maliciousTitle = '-e "do shell script \\"id\\"" `whoami` $(uname)';
    const maliciousBody = 'hello "world" \'single\' $(rm -rf /) `id`';
    const item = {
      id: 'notif-001',
      kind: 'needs_review',
      taskId: TASK_ID,
      stepId: 's1',
      title: maliciousTitle,
      body: maliciousBody,
      url: `/tasks/${TASK_ID}`,
      channels: { feishuBot: true, desktop: true, webhook: true },
      feishuOpenId: 'ou_66283965532f8844a401e2229b71a26a',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
      webhookPlatform: 'feishu_webhook',
      createdAt: '2026-12-10T12:00:00Z',
    };

    const res = await deliverNotification(item, {
      dryRun: true,
      baseUrl: 'http://localhost:3300',
      platform: 'darwin',
    });
    expect(res.status).toBe('sent');
    expect(res.channels).toEqual(['feishuBot', 'desktop', 'webhook']);

    // 验证飞书 CLI 参数与 shell: false
    expect(res.planned?.feishuBot?.command).toBe('lark-cli');
    expect(res.planned?.feishuBot?.shell).toBe(false);
    expect(res.planned?.feishuBot?.args).toContain('im');
    expect(res.planned?.feishuBot?.args).toContain('+messages-send');
    expect(res.planned?.feishuBot?.args).toContain('--as');
    expect(res.planned?.feishuBot?.args).toContain('bot');
    expect(res.planned?.feishuBot?.args).toContain('--user-id');
    expect(res.planned?.feishuBot?.args).toContain('ou_66283965532f8844a401e2229b71a26a');
    const textIdx = res.planned!.feishuBot!.args.indexOf('--text');
    expect(res.planned!.feishuBot!.args[textIdx + 1]).toContain(`http://localhost:3300/tasks/${TASK_ID}`);

    // 验证 macOS osascript 零字符串插值：所有恶意内容严格在 `--` 之后作为 argv 传入
    const desk = res.planned!.desktop!;
    expect(desk.command).toBe('osascript');
    expect(desk.shell).toBe(false);
    const sepIdx = desk.args.indexOf('--');
    expect(sepIdx).toBeGreaterThan(0);
    const scriptPart = desk.args.slice(0, sepIdx).join('\n');
    expect(scriptPart).not.toContain('rm -rf');
    expect(scriptPart).not.toContain('do shell script');
    expect(scriptPart).not.toContain('whoami');
    expect(desk.args[sepIdx + 1]).toBe(maliciousBody);
    expect(desk.args[sepIdx + 2]).toBe(maliciousTitle);

    // 验证 Windows PowerShell 经环境变量传参（零命令插值）
    const winInv = buildDesktopNotifyInvocation(item, { platform: 'win32', env: {} });
    expect(winInv.skipped).toBe(false);
    if (!winInv.skipped) {
      expect(winInv.options.shell).toBe(false);
      expect(winInv.args.join(' ')).not.toContain('rm -rf');
      expect(winInv.options.env?.['XIANSUO_NOTIFY_TITLE']).toBe(maliciousTitle);
      expect(winInv.options.env?.['XIANSUO_NOTIFY_BODY']).toBe(maliciousBody);
    }
  });

  it('rejects malformed openId / non-http webhook URLs and parses lark-cli auth status JSON', async () => {
    const { buildFeishuSendArgs, buildWebhookRequest, detectFeishuReady } = await loadNotifyMod();
    expect(() => buildFeishuSendArgs({ id: '1', title: 't', body: 'b' }, '--inject')).toThrow();
    expect(() => buildFeishuSendArgs({ id: '1', title: 't', body: 'b' }, 'ou_1;whoami')).toThrow();
    expect(() =>
      buildWebhookRequest({ id: '1', title: 't', body: 'b', webhookUrl: 'file:///etc/passwd', webhookPlatform: 'generic' }),
    ).toThrow();

    const dd = buildWebhookRequest({
      id: '1',
      title: '标题',
      body: '摘要',
      url: '/tasks/1',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send',
      webhookPlatform: 'dingtalk',
    }, 'https://work.example.com');
    expect(dd.body).toEqual({
      msgtype: 'text',
      text: { content: '标题\n摘要\n打开工作台：https://work.example.com/tasks/1' },
    });

    const detected = await detectFeishuReady({
      execFileFn: async () => ({
        stdout: JSON.stringify({
          identities: {
            bot: { status: 'ready', available: true },
            user: { status: 'ready', openId: 'ou_detected_999' },
          },
        }),
        stderr: '',
      }),
    });
    expect(detected.ready).toBe(true);
    expect(detected.openId).toBe('ou_detected_999');
  });
});
