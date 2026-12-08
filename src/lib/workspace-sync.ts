export const WORKSPACE_SYNC_CHANNEL = 'xiansuo-workspace-sync';

export function isConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('已在其他页面变化') ||
    msg.includes('已在其他页面更新') ||
    msg.includes('做法已变化')
  );
}

export function sameTimestamp(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return true;
  return ta === tb;
}

export function createWorkspaceBroadcaster(
  tabId: string,
  onRemoteChange: () => void,
): { notify: () => void; close: () => void } {
  if (typeof BroadcastChannel === 'undefined') {
    return { notify: () => undefined, close: () => undefined };
  }
  let ch: BroadcastChannel;
  try {
    ch = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
  } catch {
    return { notify: () => undefined, close: () => undefined };
  }
  const onMessage = (e: MessageEvent) => {
    const data = e.data as { tabId?: string; type?: string } | null;
    if (data?.type === 'changed' && data.tabId && data.tabId !== tabId) {
      onRemoteChange();
    }
  };
  ch.addEventListener('message', onMessage);
  return {
    notify: () => {
      try {
        ch.postMessage({ type: 'changed', tabId, at: Date.now() });
      } catch {
        // Ignore closed channel
      }
    },
    close: () => {
      ch.removeEventListener('message', onMessage);
      try {
        ch.close();
      } catch {
        // Ignore close errors
      }
    },
  };
}
