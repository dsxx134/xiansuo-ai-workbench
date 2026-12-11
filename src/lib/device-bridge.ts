// 跨设备 CLI 桥与多设备实例管理纯规则（浏览器与服务端共用；客户端轮询 Hook 位于 src/hooks/use-bridge-state.ts）。
// 所有内部地址、tokenHash / installTokenHash 永不出服务端；危险步骤（publish/contact/spend）永远不能委派给外部设备。
import { z } from 'zod';

export const BRIDGE_DEVICE_LIMIT = 20;
export const BRIDGE_JOB_LIMIT = 40;
export const BRIDGE_LOG_LIMIT = 20;
export const BRIDGE_TRACE_LIMIT = 30;
export const DEVICE_ONLINE_TTL_MS = 45_000;
export const DEVICE_RECONNECTING_TTL_MS = 120_000;
export const INSTALL_TOKEN_TTL_MS = 15 * 60_000;
export const BRIDGE_POLL_WAIT_MAX_SEC = 25;
export const BRIDGE_MCP_ASYNC_TIMEOUT_MS = 30 * 60_000;
export const BRIDGE_EXEC_TIMEOUT_MS = 30 * 60_000;
export const BRIDGE_CONCURRENCY_MAX = 8;
export const BRIDGE_RECORD_SEC_MIN = 5;
export const BRIDGE_RECORD_SEC_MAX = 300;
export const BRIDGE_RECORD_SEC_DEFAULT = 15;
export const DEFAULT_PRIMARY_ENGINE_MODEL = 'gemini-4-neon-xhigh';
export const FORBIDDEN_BRIDGE_MODEL_RE = /(?:hydrogen|flash)/i;

export function isForbiddenBridgeModel(model: string | null | undefined): boolean {
  const clean = (model ?? '').trim();
  return Boolean(clean && FORBIDDEN_BRIDGE_MODEL_RE.test(clean));
}

export function assertAllowedBridgeModel(model: string | null | undefined, fallback = ''): string {
  const clean = (model ?? '').trim().slice(0, 120);
  const resolved = clean || fallback.trim().slice(0, 120);
  if (!resolved) return '';
  if (FORBIDDEN_BRIDGE_MODEL_RE.test(resolved)) {
    throw new Error(`拒绝使用或降级到模型「${resolved}」：根据 Gemini 4 Neon 锁定策略，禁止切换到 hydrogen / flash / flash_lite`);
  }
  return resolved;
}

export const primaryEngineSchema = z.object({
  mode: z.enum(['builtin', 'device']).default('builtin'),
  deviceId: z.string().max(80).default(''),
  deviceHostname: z.string().max(120).default(''),
  deviceName: z.string().max(80).default(''),
  agentId: z.string().max(80).default('agy-app'),
  model: z.string().max(120).default(DEFAULT_PRIMARY_ENGINE_MODEL),
  strictNoFallback: z.boolean().default(true),
  updatedAt: z.string().max(40).default(''),
});
export type PrimaryEngineConfig = z.infer<typeof primaryEngineSchema>;

export const DEFAULT_PRIMARY_ENGINE: PrimaryEngineConfig = {
  mode: 'builtin',
  deviceId: '',
  deviceHostname: '',
  deviceName: '',
  agentId: 'agy-app',
  model: DEFAULT_PRIMARY_ENGINE_MODEL,
  strictNoFallback: true,
  updatedAt: '',
};

export function isPrimaryDeviceEngine(engine: PrimaryEngineConfig | null | undefined): boolean {
  return !!engine && engine.mode === 'device' && !!(engine.deviceId.trim() || engine.deviceHostname.trim());
}

export function isStrictAntigravityLock(engine: PrimaryEngineConfig | null | undefined): boolean {
  return !!engine && engine.mode === 'device' && engine.strictNoFallback !== false;
}

export function formatEngineModelLabel(model?: string | null): string {
  const m = (model ?? '').trim();
  if (!m) return 'Gemini 4 Neon';
  if (/gemini-4-neon-xhigh/i.test(m)) return 'Gemini 4 Neon (XHigh)';
  if (/gemini-4-neon-high/i.test(m)) return 'Gemini 4 Neon (High)';
  if (/gemini-4-neon/i.test(m)) return 'Gemini 4 Neon';
  return m;
}

export function primaryEngineBadgeLabel(engine: PrimaryEngineConfig | null | undefined): string {
  if (engine?.mode === 'device') {
    return `Antigravity · ${formatEngineModelLabel(engine.model)}`;
  }
  return '内置 DeepSeek';
}

export const BRIDGE_DEVICE_ROLES = ['dev', 'test', 'general'] as const;
export type BridgeDeviceRole = (typeof BRIDGE_DEVICE_ROLES)[number];

export const BRIDGE_ROLE_LABEL: Record<BridgeDeviceRole, string> = {
  dev: '开发机',
  test: '测试机',
  general: '通用电脑',
};

// 去重设备展示名：若设备名已包含角色词（如「开发机」），不再拼成「开发机（开发机）」。
export function formatDeviceShortLabel(device: { name: string; role: BridgeDeviceRole }): string {
  const name = device.name.trim() || '外部设备';
  const roleLabel = BRIDGE_ROLE_LABEL[device.role];
  if (device.role === 'general' || !roleLabel || name.includes(roleLabel)) return name;
  return `${name} · ${roleLabel}`;
}

// 压缩深层工程路径用于快捷药丸展示，保留完整路径于 tooltip。
export function shortenDirLabel(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  const home = clean
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~');
  const sep = home.includes('\\') && !home.includes('/') ? '\\' : '/';
  const parts = home.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return home;
  const head = parts[0] === '~' ? '~' : parts[0]!;
  const tail = parts[parts.length - 1]!;
  return `${head}${sep}…${sep}${tail}`;
}

export const BRIDGE_CWD_MODES = ['direct', 'worktree'] as const;
export type BridgeCwdMode = (typeof BRIDGE_CWD_MODES)[number];

export const BRIDGE_CWD_MODE_LABEL: Record<BridgeCwdMode, string> = {
  direct: '直接目录（串行）',
  worktree: 'Git Worktree（并行隔离）',
};

export const BRIDGE_RUNTIME_STATUSES = ['available', 'missing', 'unauthenticated', 'error', 'offline'] as const;
export type BridgeRuntimeStatus = (typeof BRIDGE_RUNTIME_STATUSES)[number];

export const BRIDGE_RUNTIME_STATUS_LABEL: Record<BridgeRuntimeStatus, string> = {
  available: '可用',
  missing: '未检测到',
  unauthenticated: '未登录授权',
  error: '检测失败',
  offline: '需 Sidecar/离线',
};

export type DeviceConnectionStatus = 'online' | 'reconnecting' | 'offline' | 'pending' | 'revoked';

export const BRIDGE_CONN_STATUS_LABEL: Record<DeviceConnectionStatus, string> = {
  online: '在线',
  reconnecting: '最近失联',
  offline: '离线',
  pending: '待上线',
  revoked: '已断开',
};

export interface BridgeAgentPreset {
  id: string;
  label: string;
  kind: 'agent' | 'recorder' | 'script';
  hint: string;
}

export const BRIDGE_AGENT_PRESETS: readonly BridgeAgentPreset[] = [
  { id: 'agy-app', label: 'Antigravity App（可见会话）', kind: 'agent', hint: '经官方 Sidecar + agentapi 拉起桌面可见会话，支持原会话续跑与 MCP 自动回传' },
  { id: 'deepseek', label: 'DeepSeek（自动化）', kind: 'agent', hint: 'dsh CLI、DeepSeek 包装脚本或本机直连接口' },
  { id: 'claude', label: 'Claude Code', kind: 'agent', hint: '本地 claude CLI 无头执行' },
  { id: 'codex', label: 'Codex', kind: 'agent', hint: '本地 codex exec 自动化执行' },
  { id: 'hermes', label: 'Hermes', kind: 'agent', hint: '本地 hermes chat 命令行执行' },
  { id: 'agy', label: 'Antigravity CLI', kind: 'agent', hint: '本地 agy 官方 CLI 无头执行' },
  { id: 'screen-record', label: '软件操作录屏（ffmpeg）', kind: 'recorder', hint: '采集测试机屏幕操作视频并抽帧预览' },
  { id: 'custom', label: '自定义本机脚本', kind: 'script', hint: '~/.xiansuo-bridge/config.json 登记的白名单命令' },
] as const;

export const stepExecutorSchema = z.object({
  mode: z.enum(['builtin', 'device']).default('builtin'),
  deviceId: z.string().max(80).default(''),
  deviceName: z.string().max(120).default(''),
  agentId: z.string().max(80).default(''),
  agentLabel: z.string().max(120).default(''),
  cwd: z.string().max(300).default(''),
  cwdMode: z.enum(BRIDGE_CWD_MODES).default('direct'),
});
export type StepExecutor = z.infer<typeof stepExecutorSchema>;

export function isDeviceExecutor(exec: StepExecutor | null | undefined): exec is StepExecutor & { mode: 'device' } {
  return !!exec && exec.mode === 'device' && !!exec.deviceId.trim() && !!exec.agentId.trim();
}

export function executorKey(exec: StepExecutor | null | undefined): string {
  if (!isDeviceExecutor(exec)) return 'builtin';
  return `device::${exec.deviceId}::${exec.agentId}::${exec.cwdMode || 'direct'}::${exec.cwd.trim()}`;
}

export function executorLabel(exec: StepExecutor | null | undefined): string {
  if (!isDeviceExecutor(exec)) return '工作台内置 AI';
  const dev = exec.deviceName.trim() || '指定设备';
  const ag = exec.agentLabel.trim() || exec.agentId;
  return `${dev} · ${ag}`;
}

export const bridgeModelOptionSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(160),
});
export type BridgeModelOption = z.infer<typeof bridgeModelOptionSchema>;

export const bridgeAgentSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  kind: z.enum(['agent', 'recorder', 'script']).default('agent'),
  available: z.boolean().default(true),
  status: z.enum(BRIDGE_RUNTIME_STATUSES).optional(),
  detail: z.string().max(240).default(''),
  loginHint: z.string().max(240).default(''),
  version: z.string().max(60).default(''),
  supportsResume: z.boolean().default(false),
  models: z.array(bridgeModelOptionSchema).max(60).optional(),
});
export type BridgeAgent = z.infer<typeof bridgeAgentSchema>;

export function runtimeStatusOf(agent: Pick<BridgeAgent, 'available' | 'status'>): BridgeRuntimeStatus {
  if (agent.status) return agent.status;
  return agent.available ? 'available' : 'missing';
}

export const bridgeDeviceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(80),
  role: z.enum(BRIDGE_DEVICE_ROLES).default('general'),
  platform: z.string().max(80).default(''),
  hostname: z.string().max(120).default(''),
  tags: z.array(z.string().max(40)).max(12).catch([]).default([]),
  agents: z.array(bridgeAgentSchema).max(30).catch([]).default([]),
  tokenHash: z.string().max(128).default(''),
  tokenLast4: z.string().max(12).default(''),
  installTokenHash: z.string().max(128).default(''),
  installTokenExpiresAt: z.string().max(40).default(''),
  maxConcurrency: z.number().int().min(1).max(BRIDGE_CONCURRENCY_MAX).default(1),
  maxLoadAvg: z.number().nonnegative().default(0),
  minFreeMemMb: z.number().int().nonnegative().default(0),
  defaultCwd: z.string().max(300).default(''),
  sidecarMode: z.boolean().default(false),
  recentDirs: z.array(z.string().max(300)).max(20).catch([]).default([]),
  loadAvg: z.number().nonnegative().optional(),
  freeMemMb: z.number().int().nonnegative().optional(),
  feishuReady: z.boolean().optional(),
  sessionVersion: z.number().int().nonnegative().default(1),
  createdAt: z.string().max(40).default(''),
  lastSeenAt: z.string().max(40).default(''),
  revokedAt: z.string().max(40).default(''),
});
export type BridgeDevice = z.infer<typeof bridgeDeviceSchema>;
export type PublicBridgeDevice = Omit<BridgeDevice, 'tokenHash' | 'installTokenHash'> & {
  online: boolean;
  connectionStatus: DeviceConnectionStatus;
};

export const bridgeArtifactSchema = z.object({
  kind: z.enum(['video', 'file', 'image']).default('file'),
  name: z.string().min(1).max(160),
  localPath: z.string().max(500).default(''),
  bytes: z.number().int().nonnegative().optional(),
  durationSec: z.number().nonnegative().optional(),
});
export type BridgeArtifact = z.infer<typeof bridgeArtifactSchema>;

export const bridgeAgentTraceItemSchema = z.object({
  seq: z.number().int().nonnegative(),
  kind: z.enum(['thinking', 'tool', 'reply', 'user', 'error', 'status']),
  title: z.string().max(120).default(''),
  text: z.string().max(4500).default(''),
  at: z.string().max(40).default(''),
});
export type BridgeAgentTraceItem = z.infer<typeof bridgeAgentTraceItemSchema>;

export const bridgeChatReplySchema = z.object({
  reply: z.string().max(8000).default(''),
  messageIds: z.array(z.string().max(80)).max(10).default([]),
  kind: z.enum(['opinion', 'question']).default('opinion'),
  suggestions: z.array(z.string().max(60)).max(6).default([]),
  layout: z
    .array(
      z.object({
        id: z.string(),
        project: z.string(),
        priority: z.enum(['low', 'medium', 'high']),
        horizon: z.enum(['short', 'long']),
      }),
    )
    .max(60)
    .default([]),
  taskPlan: z
    .object({
      create: z.array(z.string().max(120)).max(10).default([]),
      remove: z.array(z.string().max(80)).max(10).default([]),
    })
    .optional(),
  sop: z
    .object({
      mode: z.enum(['create', 'update']),
      playbookId: z.string().nullable(),
      title: z.string().max(120),
      purpose: z.string().max(500),
      note: z.string().max(500),
      steps: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            detail: z.string(),
            kind: z.enum(['work', 'publish', 'contact', 'spend']),
            requiresConfirmation: z.boolean(),
            pauseOnQuestion: z.boolean(),
            needs: z.array(z.enum(['business', 'client', 'knowledge'])),
            ask: z.string(),
            output: z.string(),
            outputName: z.string(),
            outputPath: z.string(),
            status: z.enum(['todo', 'doing', 'done']).optional(),
          }),
        )
        .max(20),
    })
    .nullable()
    .optional(),
  taskProposal: z
    .object({
      type: z.enum(['back', 'redo', 'attach', 'edit_step', 'handoff_sop', 'handoff_knowledge', 'handoff_tasks']),
      summary: z.string().max(160),
      note: z.string().max(1500),
      stepTitle: z.string().max(160).default(''),
    })
    .nullable()
    .optional(),
  kbChanged: z.number().int().min(0).default(0),
});
export type BridgeChatReply = z.infer<typeof bridgeChatReplySchema>;

export const bridgeJobSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['task_understand', 'task_step', 'task_revise', 'chat_turn', 'probe', 'l3_json']).default('task_step'),
  deviceId: z.string().uuid(),
  deviceName: z.string().max(80).default(''),
  agentId: z.string().min(1).max(80),
  agentLabel: z.string().max(120).default(''),
  model: z.string().max(120).default(''),
  cwd: z.string().max(300).default(''),
  cwdMode: z.enum(BRIDGE_CWD_MODES).default('direct'),
  deliveryMode: z.enum(['bridge_complete', 'mcp_async']).default('bridge_complete'),
  conversationId: z.string().max(120).default(''),
  resumeConversationId: z.string().max(120).default(''),
  parentConversationId: z.string().max(120).optional(),
  sessionMode: z.string().max(40).optional(),
  sessionReason: z.string().max(120).optional(),
  sessionAnchorKey: z.string().max(240).optional(),
  queueReason: z.string().max(240).default(''),
  triggeredBy: z.string().max(80).default(''),
  origin: z.enum(['manual', 'auto_schedule']).optional(),
  taskId: z.string().max(80).default(''),
  taskTitle: z.string().max(120).default(''),
  stepId: z.string().max(80).default(''),
  stepTitle: z.string().max(120).default(''),
  itemIndex: z.number().int().min(0).optional(),
  chatScope: z.string().max(80).default(''),
  chatSessionId: z.string().max(60).default(''),
  chatSurface: z.string().max(40).default(''),
  playbookId: z.string().max(80).default(''),
  citedMaterialIds: z.array(z.string().uuid()).max(20).catch([]).default([]),
  prompt: z.string().max(16000).default(''),
  recordSeconds: z.number().int().min(BRIDGE_RECORD_SEC_MIN).max(BRIDGE_RECORD_SEC_MAX).optional(),
  status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']).default('queued'),
  createdAt: z.string().max(40).default(''),
  startedAt: z.string().max(40).default(''),
  finishedAt: z.string().max(40).default(''),
  progress: z.string().max(300).default(''),
  logs: z.array(z.string().max(400)).max(BRIDGE_LOG_LIMIT).catch([]).default([]),
  resultSummary: z.string().max(2000).default(''),
  error: z.string().max(500).default(''),
  artifacts: z.array(bridgeArtifactSchema).max(20).catch([]).default([]),
  agentTrace: z.array(bridgeAgentTraceItemSchema).max(BRIDGE_TRACE_LIMIT).optional(),
  replyPayload: bridgeChatReplySchema.optional(),
});
export type BridgeJob = z.infer<typeof bridgeJobSchema>;

export const bridgeStateSchema = z.object({
  devices: z.array(bridgeDeviceSchema).max(BRIDGE_DEVICE_LIMIT).catch([]).default([]),
  jobs: z.array(bridgeJobSchema).max(BRIDGE_JOB_LIMIT).catch([]).default([]),
  primaryEngine: primaryEngineSchema.catch(DEFAULT_PRIMARY_ENGINE).default(DEFAULT_PRIMARY_ENGINE),
});
export type BridgeState = z.infer<typeof bridgeStateSchema>;

export interface PublicBridgeState {
  supported: boolean;
  devices: PublicBridgeDevice[];
  jobs: BridgeJob[];
  primaryEngine: PrimaryEngineConfig;
}

export function deviceConnectionStatus(
  device: Pick<BridgeDevice, 'lastSeenAt' | 'revokedAt'>,
  nowMs = Date.now(),
): DeviceConnectionStatus {
  if (device.revokedAt) return 'revoked';
  if (!device.lastSeenAt) return 'pending';
  const ts = Date.parse(device.lastSeenAt);
  if (!Number.isFinite(ts)) return 'pending';
  const delta = nowMs - ts;
  if (delta <= DEVICE_ONLINE_TTL_MS) return 'online';
  if (delta <= DEVICE_RECONNECTING_TTL_MS) return 'reconnecting';
  return 'offline';
}

export function isDeviceOnline(device: Pick<BridgeDevice, 'lastSeenAt' | 'revokedAt'>, nowMs = Date.now()): boolean {
  return deviceConnectionStatus(device, nowMs) === 'online';
}

export function stripBridgeSecrets(state: BridgeState): {
  devices: Omit<BridgeDevice, 'tokenHash' | 'installTokenHash'>[];
  jobs: BridgeJob[];
  primaryEngine: PrimaryEngineConfig;
} {
  return {
    devices: state.devices.map(({ tokenHash: _hash, installTokenHash: _ih, ...rest }) => rest),
    jobs: state.jobs,
    primaryEngine: state.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
  };
}

export function toPublicBridgeDevices(devices: BridgeDevice[], nowMs = Date.now()): PublicBridgeDevice[] {
  return devices
    .filter((d) => !d.revokedAt)
    .map(({ tokenHash: _hash, installTokenHash: _ih, ...rest }) => {
      const connectionStatus = deviceConnectionStatus(rest, nowMs);
      return {
        ...rest,
        online: connectionStatus === 'online',
        connectionStatus,
      };
    });
}

export function normalizeDirKey(cwd: string): string {
  return cwd.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

export function activeJobForStep(jobs: readonly BridgeJob[], taskId: string, stepId: string): BridgeJob | null {
  return jobs.find((j) => j.kind === 'task_step' && j.taskId === taskId && j.stepId === stepId && (j.status === 'queued' || j.status === 'running')) ?? null;
}

export function activeJobForUnderstand(jobs: readonly BridgeJob[], taskId: string): BridgeJob | null {
  return jobs.find((j) => j.kind === 'task_understand' && j.taskId === taskId && (j.status === 'queued' || j.status === 'running')) ?? null;
}

export function activeJobForRevise(jobs: readonly BridgeJob[], taskId: string, stepId: string, itemIndex: number): BridgeJob | null {
  return (
    jobs.find(
      (j) =>
        j.kind === 'task_revise' &&
        j.taskId === taskId &&
        j.stepId === stepId &&
        j.itemIndex === itemIndex &&
        (j.status === 'queued' || j.status === 'running'),
    ) ?? null
  );
}

export function activeJobForChat(jobs: readonly BridgeJob[], scope: string, sessionId?: string): BridgeJob | null {
  return (
    jobs.find(
      (j) =>
        j.kind === 'chat_turn' &&
        j.chatScope === scope &&
        (!sessionId || j.chatSessionId === sessionId) &&
        (j.status === 'queued' || j.status === 'running'),
    ) ?? null
  );
}

export function isBridgeJobStale(job: Pick<BridgeJob, 'status' | 'deliveryMode' | 'startedAt' | 'createdAt'>, nowMs = Date.now()): boolean {
  if (job.status !== 'running') return false;
  const ts = Date.parse(job.startedAt || job.createdAt);
  if (!Number.isFinite(ts)) return false;
  const ttl = job.deliveryMode === 'mcp_async' ? BRIDGE_MCP_ASYNC_TIMEOUT_MS : BRIDGE_EXEC_TIMEOUT_MS;
  return nowMs - ts >= ttl;
}

export function latestJobForStep(jobs: readonly BridgeJob[], taskId: string, stepId: string): BridgeJob | null {
  return jobs.find((j) => j.kind === 'task_step' && j.taskId === taskId && j.stepId === stepId) ?? null;
}

export function latestJobForRevise(jobs: readonly BridgeJob[], taskId: string, stepId: string, itemIndex: number): BridgeJob | null {
  return (
    jobs.find(
      (j) =>
        j.kind === 'task_revise' &&
        j.taskId === taskId &&
        j.stepId === stepId &&
        j.itemIndex === itemIndex,
    ) ?? null
  );
}

export function latestConversationForTask(jobs: readonly BridgeJob[], taskId: string, deviceId?: string): BridgeJob | null {
  const validConv = (j: BridgeJob) => {
    const cid = j.conversationId.trim();
    return Boolean(cid && cid !== j.taskId && cid !== j.id);
  };
  return (
    jobs.find(
      (j) =>
        j.taskId === taskId &&
        j.status !== 'failed' &&
        validConv(j) &&
        (!deviceId || j.deviceId === deviceId),
    ) ??
    jobs.find(
      (j) =>
        j.taskId === taskId &&
        validConv(j) &&
        (!deviceId || j.deviceId === deviceId),
    ) ??
    null
  );
}

/**
 * 裁剪跨设备任务列表时保底留存：
 * 1) 所有运行中 / 排队中任务永不被 L3 治理任务冲掉；
 * 2) 每个活跃任务最近一条携带 conversationId（或 agentTrace）的锚点记录（最多保底 10 个任务），防止切页回来丢会话关联；
 * 3) 剩余名额优先留给非 l3_json 的业务任务，再补最近 l3_json，最终保持原始新到旧顺序。
 */
export function pruneBridgeJobs(jobs: readonly BridgeJob[], limit = BRIDGE_JOB_LIMIT): BridgeJob[] {
  if (jobs.length <= limit) return [...jobs];
  const keepIdx = new Set<number>();

  // 1. 所有活跃（queued / running）任务强制保留
  for (let i = 0; i < jobs.length; i += 1) {
    const j = jobs[i]!;
    if (j.status === 'queued' || j.status === 'running') keepIdx.add(i);
  }

  // 2. 保底每个任务最近一条带 conversationId 或 agentTrace 的锚点（最多 10 个任务）
  const anchoredTasks = new Set<string>();
  for (let i = 0; i < jobs.length && keepIdx.size < limit && anchoredTasks.size < 10; i += 1) {
    const j = jobs[i]!;
    if (!j.taskId || j.kind === 'l3_json' || j.kind === 'probe') continue;
    const cid = j.conversationId.trim();
    const hasValidConv = Boolean(cid && cid !== j.taskId && cid !== j.id);
    const hasTrace = Boolean(j.agentTrace && j.agentTrace.length > 0);
    if (!hasValidConv && !hasTrace) continue;
    if (anchoredTasks.has(j.taskId)) continue;
    anchoredTasks.add(j.taskId);
    keepIdx.add(i);
  }

  // 3. 剩余槽位优先非 l3_json 业务作业
  for (let i = 0; i < jobs.length && keepIdx.size < limit; i += 1) {
    if (keepIdx.has(i)) continue;
    if (jobs[i]!.kind !== 'l3_json') keepIdx.add(i);
  }

  // 4. 最后回填最近的 l3_json 作业
  for (let i = 0; i < jobs.length && keepIdx.size < limit; i += 1) {
    if (keepIdx.has(i)) continue;
    keepIdx.add(i);
  }

  const ordered = [...keepIdx].sort((a, b) => a - b);
  return ordered.slice(0, limit).map((i) => jobs[i]!);
}

/**
 * 为任务右侧对话栏挑出可映射的 Agent 思考与历史会话记录：
 * 按步骤去重（同 kind + stepId 保留最新），优先活跃进行中任务，其次当前步骤，再按时间倒序。
 */
export function mappedAgentJobsForTask(
  jobs: readonly BridgeJob[],
  taskId: string,
  activeStepId?: string,
): { primary: BridgeJob | null; jobs: BridgeJob[] } {
  if (!taskId) return { primary: null, jobs: [] };
  const candidates = jobs.filter((j) => {
    if (j.taskId !== taskId) return false;
    if (j.kind === 'l3_json' || j.kind === 'probe') return false;
    const cid = j.conversationId.trim();
    const hasConv = Boolean(cid && cid !== j.taskId && cid !== j.id);
    const hasTrace = Boolean(j.agentTrace && j.agentTrace.length > 0);
    const isActiveOrFailed = j.status === 'running' || j.status === 'queued' || j.status === 'failed';
    return hasConv || hasTrace || isActiveOrFailed;
  });

  // 按 (kind, stepId) 保留每个步骤最近一条，但保留活跃任务优先
  const byBucket = new Map<string, BridgeJob>();
  for (const j of candidates) {
    const bucket = j.kind === 'chat_turn' ? `chat:${j.conversationId || j.id}` : `${j.kind}:${j.stepId || ''}`;
    const prev = byBucket.get(bucket);
    if (!prev) {
      byBucket.set(bucket, j);
      continue;
    }
    const prevActive = prev.status === 'running' || prev.status === 'queued';
    const curActive = j.status === 'running' || j.status === 'queued';
    if (curActive && !prevActive) {
      byBucket.set(bucket, j);
    }
  }

  const deduped = [...byBucket.values()];
  const rank = (j: BridgeJob): number => {
    const isActive = j.status === 'running' || j.status === 'queued';
    const isCurStep =
      Boolean(activeStepId) &&
      ((activeStepId === 'understand' && j.kind === 'task_understand') || j.stepId === activeStepId);
    if (isActive && isCurStep) return 0;
    if (isActive) return 1;
    if (isCurStep) return 2;
    if (j.agentTrace?.length) return 3;
    return 4;
  };
  deduped.sort((a, b) => rank(a) - rank(b));
  return { primary: deduped[0] ?? null, jobs: deduped };
}

export function latestConversationForScope(
  jobs: readonly BridgeJob[],
  sessions: readonly { id: string; scope: string; conversationId?: string; deviceId?: string }[],
  scope: string,
  sessionId: string,
  deviceId?: string,
  opts?: { isExplicitNewChat?: boolean | undefined },
): string {
  if (opts?.isExplicitNewChat) return '';
  const bound = sessions.find(
    (s) => s.scope === scope && s.id === sessionId && !!s.conversationId?.trim() && (!deviceId || !s.deviceId || s.deviceId === deviceId),
  );
  if (bound?.conversationId) return bound.conversationId.trim();
  const jobHit = jobs.find(
    (j) => j.chatScope === scope && j.chatSessionId === sessionId && !!j.conversationId.trim() && (!deviceId || j.deviceId === deviceId),
  );
  if (jobHit?.conversationId) return jobHit.conversationId.trim();
  // 若该 sessionId 已经存在于 chatSessions 但尚未绑定独立 conversationId，说明它是用户显式新开的旁路会话，绝不强行劫持任务主会话
  if (scope.startsWith('task:')) {
    const existingOtherSessions = sessions.filter((s) => s.scope === scope);
    const hasOwnRecord = existingOtherSessions.some((s) => s.id === sessionId);
    if (hasOwnRecord && existingOtherSessions.length > 1) return '';
    const taskId = scope.slice(5);
    return latestConversationForTask(jobs, taskId, deviceId)?.conversationId.trim() ?? '';
  }
  return '';
}

/**
 * 统一解析单个任务的专属执行 conversationId（严格按 taskId / `task:<taskId>` 隔离，绝不跨任务串用）：
 * 优先级：持久化任务主锚点（sessionAnchors）→ 同任务活跃/最近有效 BridgeJob → 同任务 scope 已绑定会话。
 */
export function resolveTaskExecutionConversation(
  jobs: readonly BridgeJob[],
  sessions: readonly { id: string; scope: string; conversationId?: string; deviceId?: string }[],
  taskId: string,
  opts?: {
    deviceId?: string | undefined;
    agentId?: string | undefined;
    anchors?: readonly {
      kind?: string | undefined;
      taskId?: string | undefined;
      deviceId?: string | undefined;
      agentId?: string | undefined;
      conversationId?: string | undefined;
      status?: string | undefined;
    }[] | undefined;
  },
): { conversationId: string; deviceId: string } {
  const cleanTaskId = taskId.trim();
  if (!cleanTaskId) return { conversationId: '', deviceId: '' };
  const devFilter = opts?.deviceId?.trim() || '';
  const agentFilter = opts?.agentId?.trim() || '';
  const valid = (cid?: string | null, extraExclude = '') => {
    const c = (cid ?? '').trim();
    return Boolean(c && c !== cleanTaskId && (!extraExclude || c !== extraExclude));
  };

  // 1. 优先读取持久化任务锚点（task_primary / task_runtime_fork，跳过 broken/superseded）
  if (opts?.anchors?.length) {
    const exactAnchor = opts.anchors.find(
      (a) =>
        a.taskId === cleanTaskId &&
        (a.kind === 'task_primary' || a.kind === 'task_runtime_fork') &&
        a.status === 'active' &&
        valid(a.conversationId) &&
        (!devFilter || a.deviceId === devFilter) &&
        (!agentFilter || a.agentId === agentFilter),
    );
    if (exactAnchor?.conversationId) {
      return { conversationId: exactAnchor.conversationId.trim(), deviceId: (exactAnchor.deviceId ?? '').trim() };
    }
  }

  // 2. 其次取该任务最新有效 BridgeJob（严格限定 j.taskId === cleanTaskId）
  const jobHit = latestConversationForTask(jobs, cleanTaskId, devFilter || undefined);
  if (jobHit && valid(jobHit.conversationId, jobHit.id) && (!agentFilter || !jobHit.agentId || jobHit.agentId === agentFilter)) {
    return { conversationId: jobHit.conversationId.trim(), deviceId: jobHit.deviceId.trim() };
  }

  // 3. 兜底读 `task:<taskId>` 绑定会话（严格按 scope === `task:${cleanTaskId}`）
  const scope = `task:${cleanTaskId}`;
  const sessHit = sessions.find(
    (s) => s.scope === scope && valid(s.conversationId) && (!devFilter || !s.deviceId || s.deviceId === devFilter),
  );
  if (sessHit?.conversationId) {
    return { conversationId: sessHit.conversationId.trim(), deviceId: (sessHit.deviceId ?? '').trim() };
  }
  return { conversationId: '', deviceId: '' };
}

export function computeJobQueueReason(
  device: Pick<BridgeDevice, 'maxConcurrency' | 'maxLoadAvg' | 'minFreeMemMb' | 'loadAvg' | 'freeMemMb' | 'lastSeenAt' | 'revokedAt'>,
  runningJobs: readonly Pick<BridgeJob, 'cwd' | 'cwdMode' | 'deliveryMode'>[],
  queuedAheadCount: number,
  targetJob: Pick<BridgeJob, 'cwd' | 'cwdMode'>,
  nowMs = Date.now(),
): string {
  if (!isDeviceOnline(device, nowMs)) {
    return '设备当前离线，上线后自动领取';
  }
  const occupying = runningJobs.filter((j) => j.deliveryMode !== 'mcp_async');
  if (device.maxLoadAvg > 0 && device.loadAvg !== undefined && device.loadAvg > device.maxLoadAvg) {
    return `设备负载 ${device.loadAvg.toFixed(1)} 超过保护上限 ${device.maxLoadAvg}，回落后自动开始`;
  }
  if (device.minFreeMemMb > 0 && device.freeMemMb !== undefined && device.freeMemMb < device.minFreeMemMb) {
    return `可用内存 ${device.freeMemMb}MB 低于阈值 ${device.minFreeMemMb}MB，释放后自动开始`;
  }
  if (occupying.length >= device.maxConcurrency) {
    return `设备并发已满（运行中 ${occupying.length}/${device.maxConcurrency}），完成后自动接力`;
  }
  const dirKey = targetJob.cwdMode === 'direct' ? normalizeDirKey(targetJob.cwd) : '';
  if (dirKey && occupying.some((j) => j.cwdMode === 'direct' && normalizeDirKey(j.cwd) === dirKey)) {
    return `工作目录正在运行其他任务，串行锁等待释放…`;
  }
  if (queuedAheadCount > 0) {
    return `前面还有 ${queuedAheadCount} 件排队中，马上领取…`;
  }
  return '等待设备心跳领取…';
}

export {
  formatBridgeToken,
  formatInstallToken,
  parseBridgeToken,
  parseInstallToken,
} from './device-bridge-tokens';
