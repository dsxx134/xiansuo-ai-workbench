import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';

// 外部 Agent 授权页和设置页“连接我的 Agent”用到的服务端函数。同意 / 断开都必须是登录的本人。
const authorizeParams = z.object({
  client_id: z.string().max(100), redirect_uri: z.string().max(500), response_type: z.string().max(20), code_challenge: z.string().max(200),
  code_challenge_method: z.string().max(20), state: z.string().max(2000), resource: z.string().max(500),
});
export const getAuthorizeRequest = createServerFn({ method: 'POST' }).inputValidator((d) => authorizeParams.parse(d)).handler(async ({ data }) => {
  const { describeAuthorization } = await import('@/cloud/oauth-server.server');
  return describeAuthorization(data);
});
export const decideAuthorizeRequest = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ params: authorizeParams, approve: z.boolean() }).parse(d)).handler(async ({ data, context }) => {
  const { decideAuthorization } = await import('@/cloud/oauth-server.server');
  return decideAuthorization(context.userId, data.params, data.approve);
});
export const listAgentGrants = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }) => {
  const { listGrants } = await import('@/cloud/oauth-server.server');
  return listGrants(context.userId);
});
export const revokeAgentGrant = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const { revokeGrant } = await import('@/cloud/oauth-server.server');
  await revokeGrant(context.userId, data.id);
  return { ok: true };
});
