import { createFileRoute } from '@tanstack/react-router';

// 体检接口：只回答“活着没有、数据库通不通、模型有没有配置”，不返回任何配置值或用户数据。
export const Route = createFileRoute('/api/public/health')({
  server: {
    handlers: {
      GET: async () => {
        const { serverAuthMode } = await import('@/lib/hosting');
        const mode = serverAuthMode();
        let db: 'ok' | 'down' | 'cloud' = 'cloud';
        if (mode !== 'cloud') {
          try { const { pool } = await import('@/lib/selfhost-db.server'); await pool().query('SELECT 1'); db = 'ok'; } catch { db = 'down'; }
        }
        let model: 'own' | 'gateway' | 'unconfigured' = process.env['LLM_BASE_URL'] && process.env['LLM_API_KEY'] && process.env['LLM_MODEL'] ? 'own' : 'gateway';
        if (mode === 'local') {
          const { resolveLocalModel } = await import('@/lib/local-model-config.server');
          model = (await resolveLocalModel()) ? 'own' : 'unconfigured';
        }
        return Response.json({ ok: db !== 'down', mode, db, model, time: new Date().toISOString() }, { status: db === 'down' ? 503 : 200, headers: { 'Cache-Control': 'no-store' } });
      },
    },
  },
});
