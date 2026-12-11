import { createFileRoute } from '@tanstack/react-router';

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function html(title: string, body: string, ok: boolean): Response {
  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(body);
  const color = ok ? '#0f766e' : '#b91c1c';
  const script = ok
    ? `<script>try{if(window.opener){window.opener.postMessage({type:'xiansuo-cloud-sync-done'},window.location.origin);}}catch(e){}</script>`
    : '';
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safeTitle}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}
.card{max-width:440px;padding:28px 32px;border-radius:16px;background:#fff;box-shadow:0 8px 30px rgba(15,23,42,.08);text-align:center}
h1{font-size:20px;margin:0 0 10px;color:${color}}p{font-size:14px;color:#475569;line-height:1.6;margin:0}</style></head>
<body><div class="card"><h1>${safeTitle}</h1><p>${safeBody}</p></div>${script}</body></html>`,
    {
      status: ok ? 200 : 400,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

// 本机版发起云端 OAuth 同步时的本机回环回调路由。
export const Route = createFileRoute('/api/sync/oauth-callback')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { serverCapabilities } = await import('@/lib/edition');
        const reqUrl = new URL(request.url);
        const host = (request.headers.get('host') ?? reqUrl.host).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
        const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
        if (!serverCapabilities().cloudSyncEnabled || !isLoopback) {
          return new Response('Not found', { status: 404 });
        }
        const u = new URL(request.url);
        const err = u.searchParams.get('error');
        if (err) {
          return html('未完成云端授权', '你已取消本次授权，可以直接关闭此页面。', false);
        }
        const code = u.searchParams.get('code') ?? '';
        const state = u.searchParams.get('state') ?? '';
        if (!code || !state) {
          return html('授权参数不完整', '请回到本机工作台设置页重新点击连接云端。', false);
        }
        try {
          const { completeLocalCloudSyncOAuth } = await import('@/lib/local-cloud-sync.server');
          const res = await completeLocalCloudSyncOAuth(code, state);
          return html(
            '✅ 已连接云端多设备同步',
            `已安全绑定 ${res.cloudUrl}，凭证以本机 0600 权限保存并支持自动续期。现在可以关闭此页回到本机工作台进行一键推送或拉取。`,
            true,
          );
        } catch (e) {
          return html('连接未完成', e instanceof Error ? e.message : '换取云端同步凭证失败，请重试。', false);
        }
      },
    },
  },
});
