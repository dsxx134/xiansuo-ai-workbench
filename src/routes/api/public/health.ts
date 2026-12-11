import { createFileRoute } from '@tanstack/react-router';

// 体检接口：只回答“活着没有、数据库通不通、是否在排空、模型有没有配置”，不返回任何配置值或用户数据。
export const Route = createFileRoute('/api/public/health')({
  server: {
    handlers: {
      GET: async () => {
        const { serverCapabilities } = await import('@/lib/edition');
        const { isDraining } = await import('@/lib/runtime-drain.server');
        const { getUptimeSec, recordMetricEvent, sendOpsAlert } = await import('@/lib/observability.server');
        const caps = serverCapabilities();
        let db: 'ok' | 'down' | 'cloud' = 'cloud';
        let dbMs: number | null = null;
        if (!caps.isCloud) {
          const started = performance.now();
          try {
            const { pool } = await import('@/lib/selfhost-db.server');
            await pool().query('SELECT 1');
            db = 'ok';
            dbMs = Math.round((performance.now() - started) * 100) / 100;
          } catch (err) {
            db = 'down';
            dbMs = Math.round((performance.now() - started) * 100) / 100;
            const code =
              typeof err === 'object' &&
              err !== null &&
              'code' in err &&
              (typeof err.code === 'string' || typeof err.code === 'number')
                ? String(err.code)
                : 'DB_PROBE_FAILED';
            recordMetricEvent('db_error', { route: '/api/public/health', ms: dbMs, error: code });
            void sendOpsAlert(
              'health.db_down',
              'Workbench health DB probe failed',
              `mode=${caps.mode} dbMs=${dbMs} code=${code}`,
              { severity: 'critical' },
            );
          }
        }
        let model: 'own' | 'gateway' | 'unconfigured' = process.env['LLM_BASE_URL'] && process.env['LLM_API_KEY'] && process.env['LLM_MODEL'] ? 'own' : 'gateway';
        if (caps.localModelConfigEnabled) {
          const { resolveLocalModel } = await import('@/lib/local-model-config.server');
          model = (await resolveLocalModel()) ? 'own' : 'unconfigured';
        }
        const draining = isDraining();
        const uptimeSec = getUptimeSec();
        const ok = db !== 'down' && !draining;
        return Response.json(
          { ok, mode: caps.mode, db, dbMs, model, draining, uptimeSec, time: new Date().toISOString() },
          { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
        );
      },
    },
  },
});
