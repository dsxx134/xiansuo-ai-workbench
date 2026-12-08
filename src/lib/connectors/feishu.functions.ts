// 飞书连接器的服务端函数：连接引导、列目录、搜索、读进知识库、重新同步。只读飞书，不写飞书。
// 谁能用：本机版只认本机发来的请求；其他版本只认 CONNECTOR_OWNER_IDS 清单里的账号（命令行工具登的是机主的飞书号）。
import { createServerFn } from '@tanstack/react-start';
import { getRequest } from '@tanstack/react-start/server';
import { z } from 'zod';
import { requireUser } from '../require-user';
import { cleanCategory } from '../knowledge';
import { FAIL_TEXT, folderFor, ownerAllowed, parseSource, type FailKind, type FeishuType } from './connector';
import type { Db } from '../caller.server';
import type { FeishuItem, FeishuStatus } from './feishu.server';

const token = z.string().regex(/^[A-Za-z0-9_]{1,80}$/);
const itemType = z.enum(['wiki', 'docx', 'doc', 'sheet', 'bitable']);
export interface FeishuProblem { kind: FailKind; message: string }
export type FeishuState = { available: false } | ({ available: true } & FeishuStatus);
export type { FeishuItem };

async function allowed(userId: string): Promise<boolean> {
  const { serverAuthMode } = await import('../hosting');
  if (serverAuthMode() === 'local') { const { localRequestAllowed } = await import('../caller.server'); return localRequestAllowed(getRequest()); }
  return ownerAllowed(process.env['CONNECTOR_OWNER_IDS'], userId);
}
async function guard(userId: string): Promise<void> { if (!(await allowed(userId))) throw new Error('这个账号不能使用飞书连接。'); }
// 飞书那边的失败原样归类后交给界面（缺权限、没登录要显示引导），不当成系统错误抛出去。
async function attempt<T>(work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; problem: FeishuProblem }> {
  const { FeishuError } = await import('./feishu.server');
  try { return { ok: true, value: await work() }; }
  catch (e) { if (e instanceof FeishuError) return { ok: false, problem: { kind: e.failure.kind, message: e.message } }; throw e; }
}

export const getFeishuState = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }): Promise<FeishuState> => {
  if (!(await allowed(context.userId))) return { available: false };
  const { feishuStatus } = await import('./feishu.server');
  return { available: true, ...(await feishuStatus()) };
});

export const startFeishuStep = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ step: z.enum(['configure', 'login']) }).parse(d)).handler(async ({ data, context }) => {
  await guard(context.userId);
  const { startConfig, startLogin } = await import('./feishu.server');
  return attempt(() => (data.step === 'configure' ? startConfig() : startLogin()));
});

export const browseFeishu = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.discriminatedUnion('what', [
  z.object({ what: z.literal('spaces') }),
  z.object({ what: z.literal('nodes'), space: token, parent: token.or(z.literal('')).default('') }),
  z.object({ what: z.literal('search'), query: z.string().trim().min(1).max(30) }),
  z.object({ what: z.literal('link'), url: z.string().trim().min(10).max(500) }),
]).parse(d)).handler(async ({ data, context }) => {
  await guard(context.userId);
  const f = await import('./feishu.server');
  return attempt(async (): Promise<{ spaces: { id: string; name: string }[]; items: FeishuItem[] }> => {
    if (data.what === 'spaces') return { spaces: await f.listSpaces(), items: [] };
    if (data.what === 'nodes') return { spaces: [], items: await f.listNodes(data.space, data.parent) };
    if (data.what === 'search') return { spaces: [], items: await f.searchDocs(data.query) };
    return { spaces: [], items: [await f.resolveLink(data.url)] };
  });
});

// 读一份飞书内容进知识库（表格可能读成几份：一张表一份）。
export const importFeishu = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  type: itemType, token, title: z.string().max(200).default(''), trail: z.array(z.string().max(100)).max(6).default([]),
  table: token.optional(), tab: token.optional(),
}).parse(d)).handler(async ({ data, context }) => {
  await guard(context.userId);
  const { readFeishu, saveFeishuDocs } = await import('./feishu.server');
  const ref = { type: data.type as FeishuType, token: data.token, ...(data.table ? { table: data.table } : {}), ...(data.tab ? { tab: data.tab } : {}) };
  const read = await attempt(() => readFeishu(ref, data.title));
  if (!read.ok) return read;
  if (!read.value.length) return { ok: false as const, problem: { kind: 'other' as FailKind, message: '这份内容里没有读到文字' } };
  return { ok: true as const, value: await saveFeishuDocs(context.supabase, context.userId, read.value, cleanCategory(folderFor(data.trail))) };
});

// 重新同步：按这份资料记着的飞书来源重读一遍，只更新这一份。
export const resyncFeishu = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  await guard(context.userId);
  const db: Db = context.supabase;
  const row = await db.from('workbench_materials').select('id,source,title').eq('id', data.id).eq('kind', 'knowledge').is('deleted_at' as never, null).limit(1);
  const m = (row.data as { id: string; source: string; title: string }[] | null)?.[0];
  const src = m ? parseSource(m.source) : null;
  if (!m || !src) throw new Error('这份资料不是从飞书读来的');
  const { readFeishu, saveFeishuDocs } = await import('./feishu.server');
  const read = await attempt(() => readFeishu(src.ref, m.title, src.part));
  if (!read.ok) return read;
  const doc = read.value.find((x) => x.source === m.source);
  if (!doc) return { ok: false as const, problem: { kind: 'notfound' as FailKind, message: FAIL_TEXT.notfound } };
  return { ok: true as const, value: await saveFeishuDocs(db, context.userId, [doc], '') };
});
