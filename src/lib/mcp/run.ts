// 每个对外工具都走这里：先认人（认不出就拒绝），再只用这个人自己的数据入口做事，结果以文字返回。
import { ToolError, type ToolContext } from '@lovable.dev/mcp-js';
import type { Caller } from '../caller.server';

type Api = typeof import('../agent-api.server');
export async function withCaller(ctx: ToolContext, tool: string, work: (caller: Caller, api: Api) => Promise<unknown>) {
  const { agentCaller } = await import('../caller.server');
  const { log } = await import('../log.server');
  const caller = await agentCaller(ctx);
  if (!caller) { log('warn', 'agent.rejected', { tool }); throw new ToolError('没有认出你的身份，或这次授权已被机主撤销。请重新连接工作台。'); }
  const api = await import('../agent-api.server');
  try {
    const data = await work(caller, api);
    log('info', 'agent.tool', { tool, userId: caller.userId });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 1) }] };
  } catch (e) {
    log('warn', 'agent.tool_failed', { tool, userId: caller.userId });
    if (e instanceof api.AgentError) throw new ToolError(e.message.slice(0, 400));
    throw new ToolError(e instanceof Error && e.message.length < 60 && !/[a-z_]{6,}/.test(e.message) ? e.message : '没有完成，请稍后重试');
  }
}
