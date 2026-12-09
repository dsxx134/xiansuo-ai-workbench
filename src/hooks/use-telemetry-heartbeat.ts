import { useEffect, useRef } from 'react';
import { useLocation } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { TELEMETRY_HEARTBEAT_INTERVAL_MS, sanitizeTelemetryRoute } from '@/lib/telemetry';
import { recordTelemetryEventFn } from '@/lib/workspace-bundle.functions';

// 客观自动记录用户页面跳转与运行错误码，并按固定心跳周期定期批量上报（完全非阻塞、绝不含正文或隐私）。
export function useTelemetryHeartbeat(enabled: boolean) {
  const location = useLocation();
  const record = useServerFn(recordTelemetryEventFn);
  const lastRouteRef = useRef('');

  useEffect(() => {
    if (!enabled) return;
    const route = sanitizeTelemetryRoute(location.pathname);
    if (!route || route === lastRouteRef.current) return;
    lastRouteRef.current = route;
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

    window.addEventListener('error', onError);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(interval);
      window.removeEventListener('error', onError);
    };
  }, [enabled, record]);
}
