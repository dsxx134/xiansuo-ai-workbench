import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { countPreviewChanges } from '@/lib/workspace-bundle';
import {
  getCloudSyncStatusFn,
  runBidirectionalSyncFn,
} from '@/lib/workspace-bundle.functions';
import { WORKSPACE_SYNC_CHANNEL } from '@/lib/workspace-sync';
import { useWorkbench } from '@/lib/workbench-store';

export type CloudSyncPillPhase = 'hidden' | 'synced' | 'syncing' | 'paused' | 'offline' | 'error';

const AUTO_SYNC_DEBOUNCE_MS = 5_000;
const AUTO_SYNC_INTERVAL_MS = 60_000;
const AUTO_SYNC_STARTUP_MS = 4_000;

export function notifyLocalWorkspaceWrite() {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('xiansuo-local-write'));
  } catch {
    // ignore
  }
}

export function useCloudAutoSync(enabled: boolean) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const getStatus = useServerFn(getCloudSyncStatusFn);
  const runBi = useServerFn(runBidirectionalSyncFn);

  const statusQ = useQuery({
    queryKey: ['cloud-sync-status'],
    queryFn: () => getStatus(),
    enabled,
    staleTime: 15_000,
  });

  const [syncing, setSyncing] = useState(false);
  const [offlineState, setOfflineState] = useState(false);
  const [lastErr, setLastErr] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const wbRefreshRef = useRef(wb.refresh);
  wbRefreshRef.current = wb.refresh;

  const st = statusQ.data;
  const active = Boolean(enabled && st?.supported && st?.connected);
  const autoEnabled = Boolean(active && st?.autoSyncEnabled);

  const executeSync = useCallback(
    async (opts: { force?: boolean; respectAutoFlag?: boolean; showToast?: boolean } = {}) => {
      if (!active || inFlightRef.current) return null;
      inFlightRef.current = true;
      setSyncing(true);
      try {
        const res = await runBi({
          data: {
            force: Boolean(opts.force),
            respectAutoFlag: Boolean(opts.respectAutoFlag),
          },
        });
        if (res.ok) {
          setOfflineState(false);
          setLastErr(null);
          if (res.changedLocal) {
            await Promise.all([
              wbRefreshRef.current().catch(() => undefined),
              qc.invalidateQueries({ queryKey: ['saved-skills'] }),
            ]);
          }
          if (!res.skipped) {
            await qc.invalidateQueries({ queryKey: ['cloud-sync-status'] });
          }
          if (opts.showToast) {
            if (res.skipped) {
              toast.success('本机与云端已是最新一致状态');
            } else {
              const pullTotal = countPreviewChanges(res.pulled);
              const pushTotal = countPreviewChanges(res.pushed);
              toast.success(
                pullTotal || pushTotal
                  ? `双向对齐完成（拉入 ${pullTotal} 项、同步云端 ${pushTotal} 项）`
                  : '本机与云端已是最新一致状态',
              );
            }
          }
        } else {
          setOfflineState(Boolean(res.offline));
          setLastErr(res.error ?? '云端同步失败');
          if (opts.showToast) toast.error(res.error ?? '云端同步失败');
        }
        return res;
      } catch (e) {
        const msg = e instanceof Error ? e.message : '云端同步失败';
        setOfflineState(/fetch|network|offline/i.test(msg));
        setLastErr(msg);
        if (opts.showToast) toast.error(msg);
        return null;
      } finally {
        inFlightRef.current = false;
        setSyncing(false);
      }
    },
    [active, qc, runBi],
  );

  const scheduleDebouncedSync = useCallback(() => {
    if (!autoEnabled) return;
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void executeSync({ force: false, respectAutoFlag: true });
    }, AUTO_SYNC_DEBOUNCE_MS);
  }, [autoEnabled, executeSync]);

  useEffect(() => {
    if (!autoEnabled) return;

    const startup = window.setTimeout(() => {
      void executeSync({ force: false, respectAutoFlag: true });
    }, AUTO_SYNC_STARTUP_MS);

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void executeSync({ force: false, respectAutoFlag: true });
      }
    }, AUTO_SYNC_INTERVAL_MS);

    const onLocalWrite = () => scheduleDebouncedSync();
    const onOnline = () => void executeSync({ force: false, respectAutoFlag: true });
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void executeSync({ force: false, respectAutoFlag: true });
      }
    };

    window.addEventListener('xiansuo-local-write', onLocalWrite);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVis);

    // 监听其他标签页的写入广播
    let bc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
        bc.addEventListener('message', onLocalWrite);
      }
    } catch {
      bc = null;
    }

    // 监听 React Query 变更（覆盖 Skill/调优等不经 workbench-store 的写操作）
    const unsubMutations = qc.getMutationCache().subscribe((ev) => {
      if (ev?.type === 'updated' && ev.mutation?.state.status === 'success') {
        scheduleDebouncedSync();
      }
    });

    return () => {
      window.clearTimeout(startup);
      window.clearInterval(interval);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      window.removeEventListener('xiansuo-local-write', onLocalWrite);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVis);
      if (bc) {
        bc.removeEventListener('message', onLocalWrite);
        try { bc.close(); } catch { /* ignore */ }
      }
      unsubMutations();
    };
  }, [autoEnabled, executeSync, qc, scheduleDebouncedSync]);

  let phase: CloudSyncPillPhase = 'hidden';
  if (active) {
    if (syncing) phase = 'syncing';
    else if (offlineState) phase = 'offline';
    else if (lastErr || st?.lastError) phase = 'error';
    else if (!st?.autoSyncEnabled) phase = 'paused';
    else phase = 'synced';
  }

  return {
    status: st ?? null,
    phase,
    lastError: lastErr ?? st?.lastError ?? null,
    syncNow: () => executeSync({ force: true, respectAutoFlag: false, showToast: true }),
  };
}
