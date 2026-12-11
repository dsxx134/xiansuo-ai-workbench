// 客户端跨设备桥接状态轮询 Hook（独立于纯规则模块 device-bridge.ts，避免与 bridge.functions.ts 循环依赖）。
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useAuth } from '@/lib/auth-context';
import { getBridgeStateFn } from '@/lib/bridge.functions';

export function useBridgeState(fast = false, explicitUserId?: string | null) {
  const { user } = useAuth();
  const resolvedUserId = explicitUserId !== undefined ? explicitUserId : (user?.id ?? null);
  const fetchBridge = useServerFn(getBridgeStateFn);
  return useQuery({
    queryKey: ['bridge-state', resolvedUserId],
    queryFn: () => fetchBridge(),
    enabled: !!resolvedUserId,
    refetchOnMount: 'always',
    refetchInterval: (q) => {
      const jobs = q.state.data?.jobs ?? [];
      const active = jobs.some((j) => j.status === 'queued' || j.status === 'running');
      if (active) return 2500;
      return fast ? 8000 : 20_000;
    },
  });
}
