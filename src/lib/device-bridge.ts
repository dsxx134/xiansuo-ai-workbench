// 跨设备 CLI 桥与多设备实例管理纯规则（零 Node / DB 依赖，浏览器与服务端共用）。
// 所有内部地址、tokenHash 不出服务端；危险步骤（publish/contact/spend）永远不能委派给外部设备。
import { z } from 'zod';

export const BRIDGE_DEVICE_LIMIT = 20;
export const BRIDGE_JOB_LIMIT = 40;
export const BRIDGE_LOG_LIMIT = 20;
export const DEVICE_ONLINE_TTL_MS = 45_000;
export const BRIDGE_POLL_WAIT_MAX_SEC = 25;
export const BRIDGE_RECORD_SEC_MIN = 5;
export const BRIDGE_RECORD_SEC_MAX = 300;
export const BRIDGE_RECORD_SEC_DEFAULT = 15;

export const BRIDGE_DEVICE_ROLES = ['dev', 'test', 'general'] as const;
export type BridgeDeviceRole = (typeof BRIDGE_DEVICE_ROLES)[number];

export const BRIDGE_ROLE_LABEL: Record<BridgeDeviceRole, string> = {
  dev: '开发机',
  test: '测试机',
  general: '通用电脑',
};

export interface BridgeAgentPreset {
  id: string;
  label: string;
  kind: 'agent' | 'recorder' | 'script';
  hint: string;
}

export const BRIDGE_AGENT_PRESETS: readonly BridgeAgentPreset[] = [
  { id: 'deepseek', label: 'DeepSeek（自动化）', kind: 'agent', hint: 'dsh CLI、DeepSeek 包装脚本或本机直连接口' },
  { id: 'claude', label: 'Claude Code', kind: 'agent', hint: '本地 claude CLI 无头执行' },
  { id: 'codex', label: 'Codex', kind: 'agent', hint: '本地 codex exec 自动化执行' },
  { id: 'hermes', label: 'Hermes', kind: 'agent', hint: '本地 hermes chat 命令行执行' },
  { id: 'agy', label: 'Antigravity CLI', kind: 'agent', hint: '本地 agy 官方 CLI' },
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
});
export type StepExecutor = z.infer<typeof stepExecutorSchema>;

export function isDeviceExecutor(exec: StepExecutor | null | undefined): exec is StepExecutor & { mode: 'device' } {
  return !!exec && exec.mode === 'device' && !!exec.deviceId.trim() && !!exec.agentId.trim();
}

export function executorKey(exec: StepExecutor | null | undefined): string {
  if (!isDeviceExecutor(exec)) return 'builtin';
  return `device::${exec.deviceId}::${exec.agentId}`;
}

export function executorLabel(exec: StepExecutor | null | undefined): string {
  if (!isDeviceExecutor(exec)) return '工作台内置 AI';
  const dev = exec.deviceName.trim() || '指定设备';
  const ag = exec.agentLabel.trim() || exec.agentId;
  return `${dev} · ${ag}`;
}

export const bridgeAgentSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  kind: z.enum(['agent', 'recorder', 'script']).default('agent'),
  available: z.boolean().default(true),
  detail: z.string().max(240).default(''),
});
export type BridgeAgent = z.infer<typeof bridgeAgentSchema>;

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
  sessionVersion: z.number().int().nonnegative().default(1),
  createdAt: z.string().max(40).default(''),
  lastSeenAt: z.string().max(40).default(''),
  revokedAt: z.string().max(40).default(''),
});
export type BridgeDevice = z.infer<typeof bridgeDeviceSchema>;
export type PublicBridgeDevice = Omit<BridgeDevice, 'tokenHash'> & { online: boolean };

export const bridgeArtifactSchema = z.object({
  kind: z.enum(['video', 'file', 'image']).default('file'),
  name: z.string().min(1).max(160),
  localPath: z.string().max(500).default(''),
  bytes: z.number().int().nonnegative().optional(),
  durationSec: z.number().nonnegative().optional(),
});
export type BridgeArtifact = z.infer<typeof bridgeArtifactSchema>;

export const bridgeJobSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['task_step', 'probe']).default('task_step'),
  deviceId: z.string().uuid(),
  deviceName: z.string().max(80).default(''),
  agentId: z.string().min(1).max(80),
  agentLabel: z.string().max(120).default(''),
  cwd: z.string().max(300).default(''),
  taskId: z.string().max(80).default(''),
  taskTitle: z.string().max(120).default(''),
  stepId: z.string().max(80).default(''),
  stepTitle: z.string().max(120).default(''),
  prompt: z.string().max(8000).default(''),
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
});
export type BridgeJob = z.infer<typeof bridgeJobSchema>;

export const bridgeStateSchema = z.object({
  devices: z.array(bridgeDeviceSchema).max(BRIDGE_DEVICE_LIMIT).catch([]).default([]),
  jobs: z.array(bridgeJobSchema).max(BRIDGE_JOB_LIMIT).catch([]).default([]),
});
export type BridgeState = z.infer<typeof bridgeStateSchema>;

export interface PublicBridgeState {
  supported: boolean;
  devices: PublicBridgeDevice[];
  jobs: BridgeJob[];
}

export function isDeviceOnline(device: Pick<BridgeDevice, 'lastSeenAt' | 'revokedAt'>, nowMs = Date.now()): boolean {
  if (device.revokedAt || !device.lastSeenAt) return false;
  const ts = Date.parse(device.lastSeenAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts <= DEVICE_ONLINE_TTL_MS;
}

export function stripBridgeSecrets(state: BridgeState): { devices: Omit<BridgeDevice, 'tokenHash'>[]; jobs: BridgeJob[] } {
  return {
    devices: state.devices.map(({ tokenHash: _hash, ...rest }) => rest),
    jobs: state.jobs,
  };
}

export function toPublicBridgeDevices(devices: BridgeDevice[], nowMs = Date.now()): PublicBridgeDevice[] {
  return devices
    .filter((d) => !d.revokedAt)
    .map(({ tokenHash: _hash, ...rest }) => ({
      ...rest,
      online: isDeviceOnline(rest, nowMs),
    }));
}

export function activeJobForStep(jobs: readonly BridgeJob[], taskId: string, stepId: string): BridgeJob | null {
  return jobs.find((j) => j.kind === 'task_step' && j.taskId === taskId && j.stepId === stepId && (j.status === 'queued' || j.status === 'running')) ?? null;
}

export function latestJobForStep(jobs: readonly BridgeJob[], taskId: string, stepId: string): BridgeJob | null {
  return jobs.find((j) => j.kind === 'task_step' && j.taskId === taskId && j.stepId === stepId) ?? null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL_RE = /^[A-Za-z0-9_-]{16,128}$/;

function uuidToBase64Url(uuid: string): string {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUuid(raw: string): string | null {
  if (!B64URL_RE.test(raw)) return null;
  try {
    const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
    const bin = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + pad);
    if (bin.length !== 16) return null;
    const hex = Array.from(bin, (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch {
    return null;
  }
}

export function formatBridgeToken(ownerId: string, deviceId: string, secret: string): string {
  if (!UUID_RE.test(ownerId) || !UUID_RE.test(deviceId) || !B64URL_RE.test(secret)) {
    throw new Error('设备凭据参数不合法');
  }
  return `xsb_${uuidToBase64Url(ownerId)}.${deviceId}.${secret}`;
}

export function parseBridgeToken(raw: string): { ownerId: string; deviceId: string; secret: string } | null {
  const token = raw.trim();
  if (!token.startsWith('xsb_') || token.length > 260) return null;
  const parts = token.slice(4).split('.');
  if (parts.length !== 3) return null;
  const ownerId = base64UrlToUuid(parts[0] ?? '');
  const deviceId = parts[1] ?? '';
  const secret = parts[2] ?? '';
  if (!ownerId || !UUID_RE.test(deviceId) || !B64URL_RE.test(secret)) return null;
  return { ownerId, deviceId, secret };
}
