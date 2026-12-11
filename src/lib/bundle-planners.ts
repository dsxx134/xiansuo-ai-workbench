// 工作台快照包同步规划子模块（零 I/O）：
// 负责跨端主 AI 引擎（primaryEngine，不含任何密钥）收敛规划与目标设备 id -> hostname -> agy-app 回配。
import { z } from 'zod';
import { DEFAULT_PRIMARY_ENGINE_MODEL, type PrimaryEngineConfig } from './device-bridge';

export const bundlePrimaryEngineSchema = z.object({
  mode: z.enum(['builtin', 'device']).default('builtin'),
  deviceHostname: z.string().max(120).default(''),
  deviceName: z.string().max(80).default(''),
  agentId: z.string().max(80).default('agy-app'),
  model: z.string().max(120).default(DEFAULT_PRIMARY_ENGINE_MODEL),
  strictNoFallback: z.boolean().default(true),
  updatedAt: z.string().max(64).default(''),
});

export type BundlePrimaryEngine = z.infer<typeof bundlePrimaryEngineSchema>;

function parseTimeMs(iso?: string | null): number {
  if (!iso) return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

export function exportPrimaryEngineForBundle(
  pe: PrimaryEngineConfig,
  devices: readonly { id: string; name: string; hostname: string; revokedAt?: string | null }[],
): BundlePrimaryEngine {
  const matched = pe.deviceId ? devices.find((d) => !d.revokedAt && d.id === pe.deviceId) : undefined;
  return {
    mode: pe.mode,
    deviceHostname: pe.deviceHostname || matched?.hostname || '',
    deviceName: pe.deviceName || matched?.name || '',
    agentId: pe.agentId || 'agy-app',
    model: pe.model || DEFAULT_PRIMARY_ENGINE_MODEL,
    strictNoFallback: pe.strictNoFallback ?? true,
    updatedAt: pe.updatedAt || '',
  };
}

export function planPrimaryEngineMerge(
  incoming: BundlePrimaryEngine | undefined,
  existing: BundlePrimaryEngine | undefined,
  mode: 'converge' | 'append_only',
): BundlePrimaryEngine | null {
  if (!incoming || mode !== 'converge') return null;
  if (!existing) return incoming;
  const inMs = parseTimeMs(incoming.updatedAt);
  const exMs = parseTimeMs(existing.updatedAt);
  const sameConfig =
    incoming.mode === existing.mode &&
    incoming.deviceHostname.toLowerCase() === existing.deviceHostname.toLowerCase() &&
    incoming.agentId === existing.agentId &&
    incoming.model === existing.model &&
    incoming.strictNoFallback === existing.strictNoFallback;
  if (sameConfig) return null;
  if (inMs > exMs) return incoming;
  // 若本地从未主动设置过（updatedAt 为空且仍停留在默认 builtin），而远端已显式配置为 Antigravity 接管，则收敛过来。
  if (exMs === 0 && existing.mode === 'builtin' && incoming.mode === 'device') {
    return incoming;
  }
  return null;
}

// 跨端回配本端设备 ID：优先保持本地已有同 ID 设备 → 按 hostname 匹配 → 匹配本端在线/已登记的 agy-app 设备。
export function resolveSyncedPrimaryEngine(
  incoming: BundlePrimaryEngine,
  current: PrimaryEngineConfig,
  devices: readonly {
    id: string;
    name: string;
    hostname: string;
    revokedAt?: string | null;
    sidecarMode?: boolean;
    agents: readonly { id: string }[];
  }[],
): PrimaryEngineConfig {
  const active = devices.filter((d) => !d.revokedAt);
  const byCurrentId = current.deviceId ? active.find((d) => d.id === current.deviceId) : undefined;
  const byHostname = incoming.deviceHostname
    ? active.find((d) => d.hostname.toLowerCase() === incoming.deviceHostname.toLowerCase())
    : undefined;
  const byName = incoming.deviceName
    ? active.find((d) => d.name.toLowerCase() === incoming.deviceName.toLowerCase())
    : undefined;
  const byAgy = active.find((d) => d.sidecarMode || d.agents.some((a) => a.id === 'agy-app'));
  const matched = byHostname ?? byCurrentId ?? byName ?? byAgy;

  return {
    mode: incoming.mode,
    deviceId: incoming.mode === 'device' ? (matched?.id ?? current.deviceId ?? '') : '',
    deviceHostname: incoming.deviceHostname || matched?.hostname || '',
    deviceName: incoming.deviceName || matched?.name || '',
    agentId: incoming.agentId || 'agy-app',
    model: incoming.model || DEFAULT_PRIMARY_ENGINE_MODEL,
    strictNoFallback: incoming.strictNoFallback ?? true,
    updatedAt: incoming.updatedAt || new Date().toISOString(),
  };
}
