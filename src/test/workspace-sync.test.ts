import { describe, expect, it, vi, afterEach } from 'vitest';
import { WORKSPACE_SYNC_CHANNEL, createWorkspaceBroadcaster, isConflictError, sameTimestamp } from '@/lib/workspace-sync';

describe('workspace-sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('matches timestamps across ISO format differences and rejects changed ones', () => {
    expect(sameTimestamp('2026-12-08T09:50:00.123Z', '2026-12-08T17:50:00.123+08:00')).toBe(true);
    expect(sameTimestamp('2026-12-08T09:50:00.123Z', '2026-12-08T09:50:01.123Z')).toBe(false);
    expect(sameTimestamp(undefined, '2026-12-08T09:50:00Z')).toBe(true);
    expect(sameTimestamp('2026-12-08T09:50:00Z', null)).toBe(true);
  });

  it('detects optimistic concurrency conflict errors', () => {
    expect(isConflictError(new Error('这件事已在其他页面变化，请刷新后重试'))).toBe(true);
    expect(isConflictError(new Error('这份资料已在其他页面更新，请刷新后再修改'))).toBe(true);
    expect(isConflictError(new Error('做法已变化，请刷新后重试'))).toBe(true);
    expect(isConflictError(new Error('网络错误'))).toBe(false);
  });

  it('degrades gracefully when BroadcastChannel is unavailable', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const b = createWorkspaceBroadcaster('tab-a', () => undefined);
    expect(() => b.notify()).not.toThrow();
    expect(() => b.close()).not.toThrow();
  });

  it('notifies remote tabs while ignoring self broadcasts', () => {
    const listeners = new Map<string, Set<(e: MessageEvent) => void>>();
    class MockChannel {
      name: string;
      private fnListeners = new Set<(e: MessageEvent) => void>();
      constructor(name: string) {
        this.name = name;
        if (!listeners.has(name)) listeners.set(name, new Set());
      }
      addEventListener(_type: string, cb: (e: MessageEvent) => void) {
        this.fnListeners.add(cb);
        listeners.get(this.name)!.add(cb);
      }
      removeEventListener(_type: string, cb: (e: MessageEvent) => void) {
        this.fnListeners.delete(cb);
        listeners.get(this.name)?.delete(cb);
      }
      postMessage(data: unknown) {
        for (const cb of listeners.get(this.name) ?? []) {
          cb({ data } as MessageEvent);
        }
      }
      close() {
        for (const cb of this.fnListeners) listeners.get(this.name)?.delete(cb);
      }
    }
    vi.stubGlobal('BroadcastChannel', MockChannel);

    const onA = vi.fn();
    const onB = vi.fn();
    const a = createWorkspaceBroadcaster('tab-a', onA);
    const b = createWorkspaceBroadcaster('tab-b', onB);

    a.notify();
    expect(onA).not.toHaveBeenCalled();
    expect(onB).toHaveBeenCalledTimes(1);
    expect(listeners.get(WORKSPACE_SYNC_CHANNEL)?.size).toBe(2);

    a.close();
    b.close();
    expect(listeners.get(WORKSPACE_SYNC_CHANNEL)?.size).toBe(0);
  });
});
