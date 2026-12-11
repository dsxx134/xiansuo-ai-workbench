import { useEffect, useRef } from 'react';
import { useLocation } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { TELEMETRY_HEARTBEAT_INTERVAL_MS, sanitizeTelemetryRoute } from '@/lib/telemetry';
import { recordTelemetryEventFn } from '@/lib/workspace-bundle.functions';

const MIN_DWELL_MS = 100;
const MAX_DWELL_MS = 3_600_000;

function clampDwellMs(rawMs: number): number {
  return Math.min(MAX_DWELL_MS, Math.max(MIN_DWELL_MS, Math.round(rawMs)));
}

// 客观自动记录用户页面跳转、停留时长与运行错误码，并按固定心跳周期定期批量上报（完全非阻塞、绝不含正文或隐私）。
export function useTelemetryHeartbeat(enabled: boolean) {
  const location = useLocation();
  const record = useServerFn(recordTelemetryEventFn);
  const lastRouteRef = useRef('');
  const enteredAtRef = useRef(0);

  useEffect(() => {
    if (!enabled) {
      lastRouteRef.current = '';
      enteredAtRef.current = 0;
      return;
    }
    const route = sanitizeTelemetryRoute(location.pathname);
    if (!route || route === lastRouteRef.current) return;
    const now = Date.now();
    const prevRoute = lastRouteRef.current;
    if (prevRoute && enteredAtRef.current > 0) {
      const dwellMs = clampDwellMs(now - enteredAtRef.current);
      void record({
        data: { event: 'route.leave', route: prevRoute, ok: true, ms: dwellMs, meta: { dwellMs } },
      }).catch(() => undefined);
    }
    lastRouteRef.current = route;
    enteredAtRef.current = now;
    void record({ data: { event: 'route.view', route, ok: true } }).catch(() => undefined);
  }, [enabled, location.pathname, record]);

  useEffect(() => {
    if (!enabled) return;
    const startup = window.setTimeout(() => {
      void record({
        data: { event: 'app.heartbeat', route: sanitizeTelemetryRoute(window.location.pathname), ok: true, flush: true },
      }).catch(() => undefined);
    }, 10_000);

    const interval = window.setInterval(() => {
      void record({
        data: { event: 'app.heartbeat', route: sanitizeTelemetryRoute(window.location.pathname), ok: true, flush: true },
      }).catch(() => undefined);
    }, TELEMETRY_HEARTBEAT_INTERVAL_MS);

    const onError = (ev: ErrorEvent) => {
      const code = ev.error?.name ? String(ev.error.name).slice(0, 32) : 'WindowError';
      void record({
        data: { event: 'ui.error', route: sanitizeTelemetryRoute(window.location.pathname), ok: false, code },
      }).catch(() => undefined);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        const prevRoute = lastRouteRef.current;
        if (!prevRoute || enteredAtRef.current <= 0) return;
        const dwellMs = clampDwellMs(Date.now() - enteredAtRef.current);
        enteredAtRef.current = 0;
        void record({
          data: { event: 'route.leave', route: prevRoute, ok: true, ms: dwellMs, meta: { dwellMs } },
        }).catch(() => undefined);
      } else if (document.visibilityState === 'visible') {
        if (lastRouteRef.current && enteredAtRef.current === 0) {
          enteredAtRef.current = Date.now();
        }
      }
    };

    window.addEventListener('error', onError);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(interval);
      window.removeEventListener('error', onError);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, record]);
}
