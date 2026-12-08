// 飞书连接器的服务端读法：全部经 cli-runner 的开放动作执行，只读。返回值的字段名以真跑结果为准，取不到就按「没读成」处理，不猜。
import { FEISHU, FAIL_TEXT, FEISHU_DOMAINS, actionOf, areaStatus, buildArgs, parseFeishuUrl, sourceKey, tableToText, TYPE_LABEL, type Failure, type FeishuRef, type FeishuType } from './connector';
import { childEnv, resolveExe, runAction, type CliResult } from './cli-runner.server';
import type { Db } from '../caller.server';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };
const dataOf = (r: CliResult): Obj => { const j = parse(r.stdout); if (!isObj(j)) return {}; return isObj(j['data']) ? j['data'] : j; };
const str = (o: Obj, ...keys: string[]): string => { for (const k of keys) { const v = o[k]; if (typeof v === 'string' && v) return v; if (typeof v === 'number') return String(v); } return ''; };
const list = (o: Obj, ...keys: string[]): Obj[] => { for (const k of keys) { const v = o[k]; if (Array.isArray(v)) return v.filter(isObj); } return []; };

export class FeishuError extends Error {
  constructor(public failure: Failure) { super(failure.kind === 'scope' && failure.scopes.length ? `${FAIL_TEXT.scope}（缺：${failure.scopes.slice(0, 5).join('、')}）` : FAIL_TEXT[failure.kind]); }
}
async function run(actionId: string, params: Record<string, string> = {}, limit?: number): Promise<CliResult> {
  const r = await runAction(FEISHU, actionId, params, limit ? { limit } : {});
  if (!r.ok) throw new FeishuError(r.failure ?? { kind: 'other', scopes: [] });
  return r;
}

// ── 连接状态 ──
export interface FeishuStatus { step: 'install' | 'configure' | 'login' | 'ready'; version: string; user: string; areas: { id: string; label: string; ok: boolean }[] }
export async function feishuStatus(): Promise<FeishuStatus> {
  const none = areaStatus([]);
  const v = await runAction(FEISHU, 'version');
  if (!v.ok) return { step: 'install', version: '', user: '', areas: none };
  const version = (/\d+\.\d+\.\d+/.exec(v.stdout)?.[0]) ?? '';
  const s = await runAction(FEISHU, 'status');
  if (!s.ok) return { step: s.failure?.kind === 'unconfigured' ? 'configure' : 'login', version, user: '', areas: none };
  const j = parse(s.stdout);
  const ids = isObj(j) && isObj(j['identities']) ? j['identities'] : {};
  const user = isObj(ids['user']) ? ids['user'] : {};
  if (user['available'] !== true) return { step: 'login', version, user: '', areas: none };
  return { step: 'ready', version, user: str(user, 'userName'), areas: areaStatus(str(user, 'scope').split(/\s+/).filter(Boolean)) };
}

// ── 需要机主在浏览器里点同意的两步：命令会一直等到机主点完，所以放后台跑，只把授权链接取回来。──
const WAIT_MS = 11 * 60_000;
async function startWaiting(actionId: string, params: Record<string, string>): Promise<string> {
  const fs = await import('node:fs/promises'); const os = await import('node:os'); const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const exe = await resolveExe(FEISHU);
  if (!exe) throw new FeishuError({ kind: 'missing', scopes: [] });
  const file = path.join(os.tmpdir(), `xiansuo-feishu-${actionId}.log`);
  const fh = await fs.open(file, 'w', 0o600);
  const child = spawn(exe, buildArgs(actionOf(FEISHU, actionId), params), { shell: false, windowsHide: true, stdio: ['ignore', fh.fd, fh.fd], env: await childEnv(FEISHU) });
  const timer = setTimeout(() => child.kill(), WAIT_MS);
  child.on('exit', () => { clearTimeout(timer); void fh.close().catch(() => undefined); });
  child.on('error', () => { clearTimeout(timer); void fh.close().catch(() => undefined); });
  return file;
}
const LINK = /https:\/\/(?:open|accounts)\.(?:feishu\.cn|larksuite\.com)\/[^\s"']+/;
export async function startConfig(): Promise<{ url: string }> {
  const fs = await import('node:fs/promises');
  const file = await startWaiting('config-new', {});
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const url = LINK.exec(await fs.readFile(file, 'utf8').catch(() => ''))?.[0];
    if (url) return { url };
  }
  throw new FeishuError({ kind: 'other', scopes: [] });
}
export async function startLogin(): Promise<{ url: string }> {
  const r = await run('login-start', { domains: FEISHU_DOMAINS.join(',') });
  const j = parse(r.stdout); const o = isObj(j) ? j : {};
  const url = str(o, 'verification_url'); const device = str(o, 'device_code');
  if (!url || !device || !LINK.test(url)) throw new FeishuError({ kind: 'other', scopes: [] });
  await startWaiting('login-finish', { device });
  return { url };
}

// ── 列目录、搜索、认链接 ──
// type/token 是「读它」时用的入口（知识库里的页面一律是 wiki + 节点编号）；shape 只管界面上显示成文档、表格还是读不了的东西。
export interface FeishuItem { type: FeishuType | 'folder'; token: string; title: string; shape: 'doc' | 'table' | 'other'; hasChild: boolean; space?: string; node?: string; table?: string; tab?: string }
const shapeOf = (t: FeishuType | null): FeishuItem['shape'] => (t === 'sheet' || t === 'bitable' ? 'table' : t === 'docx' || t === 'doc' ? 'doc' : 'other');
const objType = (t: string): FeishuType | null => (t === 'docx' || t === 'doc' || t === 'sheet' || t === 'bitable' || t === 'wiki' ? t : null);
const nodeItem = (n: Obj): FeishuItem | null => {
  const node = str(n, 'node_token'); const t = objType(str(n, 'obj_type'));
  if (!node) return null;
  const readable = t !== null && t !== 'wiki';
  return { type: readable ? 'wiki' : 'folder', token: node, node, shape: shapeOf(t), title: str(n, 'title') || '未命名', hasChild: n['has_child'] === true, space: str(n, 'space_id') };
};
export async function listSpaces(): Promise<{ id: string; name: string }[]> {
  const d = dataOf(await run('spaces'));
  return list(d, 'spaces').map((s) => ({ id: str(s, 'space_id'), name: str(s, 'name') || '未命名知识库' })).filter((s) => s.id).slice(0, 200);
}
export async function listNodes(space: string, parent: string): Promise<FeishuItem[]> {
  const d = dataOf(await run('nodes', parent ? { space, parent } : { space }, 1024 * 1024));
  return list(d, 'nodes').map(nodeItem).filter((x): x is FeishuItem => !!x).slice(0, 500);
}
export async function searchDocs(query: string): Promise<FeishuItem[]> {
  const d = dataOf(await run('search', { query }, 1024 * 1024));
  const out: FeishuItem[] = [];
  for (const raw of list(d, 'results')) {
    const meta = isObj(raw['result_meta']) ? raw['result_meta'] : {};
    const ref = parseFeishuUrl(str(meta, 'url'));
    if (!ref) continue;
    const kind = objType(str(meta, 'doc_types').toLowerCase());
    out.push({ type: ref.type, token: ref.token, shape: ref.type === 'wiki' ? (kind ? shapeOf(kind) : 'doc') : shapeOf(ref.type), title: str(raw, 'title_highlighted').replace(/<\/?[a-z]+>/g, '') || '未命名', hasChild: false });
  }
  return out.slice(0, 50);
}
export async function resolveLink(url: string): Promise<FeishuItem> {
  const ref = parseFeishuUrl(url);
  if (!ref) throw new Error('这不是飞书文档、知识库、多维表格或电子表格的链接');
  if (ref.type !== 'wiki') {
    // 贴的是文档或表格链接：去飞书问出它真正的名字，不用「文档」「表格」这种统称。
    const title = ref.type === 'sheet' ? str(dataOf(await run('sheet-list', { sheet: ref.token })), 'title')
      : ref.type === 'bitable' ? await baseName(ref.token)
      : (await readDocx(ref.token)).title;
    return { type: ref.type, token: ref.token, shape: shapeOf(ref.type), title: title.trim() || TYPE_LABEL[ref.type], hasChild: false, ...(ref.table ? { table: ref.table } : {}), ...(ref.tab ? { tab: ref.tab } : {}) };
  }
  const n = dataOf(await run('node', { token: ref.token }));
  return nodeItem(n) ?? { type: 'wiki', token: ref.token, shape: 'doc', title: TYPE_LABEL.wiki, hasChild: false };
}

// ── 读正文 ──
export const MAX_ITEM_CHARS = 40000;
export interface FeishuDoc { source: string; title: string; content: string; truncated: boolean }
const RECORD_PAGES = 5;
// 一份表格里有好几张表时，其中一张没读成不拖累其他几张；但没登录、缺权限这类要机主处理的，照常报出去。全都没读成也报出去。
const STOP: string[] = ['missing', 'unconfigured', 'login', 'scope'];
async function eachPart<T extends { id: string }>(parts: T[], read: (p: T) => Promise<{ part: string; title: string; text: string } | null>): Promise<{ part: string; title: string; text: string }[]> {
  const out: { part: string; title: string; text: string }[] = []; let last: FeishuError | null = null;
  for (const p of parts) {
    try { const r = await read(p); if (r) out.push(r); }
    catch (e) { if (!(e instanceof FeishuError) || STOP.includes(e.failure.kind)) throw e; last = e; }
  }
  if (!out.length && last) throw last;
  return out;
}
async function readDocx(token: string): Promise<{ title: string; text: string }> {
  const d = dataOf(await run('doc', { doc: token }, 2 * 1024 * 1024));
  const raw = str(isObj(d['document']) ? d['document'] : d, 'content');
  // 正文开头带一行 <title>标题</title>，取出来当标题，不留在正文里。
  const m = /^\s*<title>([^<]{0,200})<\/title>\s*/.exec(raw);
  return { title: (m?.[1] ?? '').trim(), text: (m ? raw.slice(m[0].length) : raw).trim() };
}
async function readSheet(token: string, hint: string, only: string): Promise<{ part: string; title: string; text: string }[]> {
  const d = dataOf(await run('sheet-list', { sheet: token }));
  const name = hint || str(d, 'title') || '电子表格';
  const tabs = list(d, 'sheets').filter((s) => s['is_hidden'] !== true && str(s, 'resource_type') === 'sheet').map((s) => ({ id: str(s, 'sheet_id'), title: str(s, 'sheet_name') || '工作表' })).filter((s) => s.id && (!only || s.id === only)).slice(0, 20);
  return eachPart(tabs, async (tab) => {
    const text = str(dataOf(await run('sheet-csv', { sheet: token, tab: tab.id }, 1024 * 1024)), 'annotated_csv').replace(/^ /gm, '').replace(/,+$/gm, '').replace(/\n{2,}/g, '\n').trim();
    return text ? { part: tab.id, title: tabs.length > 1 || only ? `${name} · ${tab.title}` : name, text } : null;
  });
}
async function baseName(token: string): Promise<string> { const b = dataOf(await run('base-info', { base: token })); return str(isObj(b['base']) ? b['base'] : b, 'name').trim(); }
async function readBase(token: string, hint: string, only: string): Promise<{ part: string; title: string; text: string }[]> {
  const name = hint.trim() || (await baseName(token)) || '多维表格';
  const d = dataOf(await run('base-tables', { base: token }));
  const tables = list(d, 'tables').map((t) => ({ id: str(t, 'id'), name: str(t, 'name') || '数据表' })).filter((t) => t.id && (!only || t.id === only)).slice(0, 20);
  return eachPart(tables, async (t) => {
    let fields: string[] = []; const rows: unknown[][] = [];
    for (let page = 0; page < RECORD_PAGES; page++) {
      const p = dataOf(await run('base-records', { base: token, table: t.id, offset: String(page * 200) }, 2 * 1024 * 1024));
      if (!fields.length && Array.isArray(p['fields'])) fields = p['fields'].filter((x): x is string => typeof x === 'string');
      const batch = Array.isArray(p['data']) ? p['data'].filter((r): r is unknown[] => Array.isArray(r)) : [];
      rows.push(...batch);
      if (batch.length < 200 || p['has_more'] !== true) break;
    }
    return fields.length && rows.length ? { part: t.id, title: `${name} · ${t.name}`, text: tableToText(fields, rows) } : null;
  });
}
const cut = (source: string, title: string, text: string): FeishuDoc => ({ source, title: title.replace(/\u0000/g, '').trim().slice(0, 120) || '飞书资料', content: text.replace(/\u0000/g, '').slice(0, MAX_ITEM_CHARS), truncated: text.length > MAX_ITEM_CHARS });

// 读一份飞书内容。知识库页面先问清它背后是文档还是表格，再按那一类去读；来源始终记机主选的那个入口。
export async function readFeishu(ref: FeishuRef, hintTitle = '', part = ''): Promise<FeishuDoc[]> {
  let type: FeishuType = ref.type; let token = ref.token; let title = hintTitle;
  if (ref.type === 'wiki') {
    const n = (dataOf(await run('node', { token: ref.token })));
    const t = objType(str(n, 'obj_type')); const obj = str(n, 'obj_token');
    if (!t || t === 'wiki' || !obj) throw new FeishuError({ kind: 'notfound', scopes: [] });
    type = t; token = obj; title = str(n, 'title') || title;
  }
  const only = part || ref.table || ref.tab || '';
  if (type === 'docx' || type === 'doc') {
    const d = await readDocx(token);
    if (!d.text) return [];
    return [cut(sourceKey(ref), d.title || title || '飞书文档', d.text)];
  }
  const parts = type === 'sheet' ? await readSheet(token, title, only) : await readBase(token, title, only);
  return parts.map((p) => cut(sourceKey(ref, p.part), p.title, p.text));
}

// ── 存进知识库 ──
export interface SavedFeishu { id: string; title: string; truncated: boolean; updated: boolean }
// 同一来源以前读过就更新那一份（分类不动），没读过才新建。
export async function saveFeishuDocs(db: Db, userId: string, docs: FeishuDoc[], category: string): Promise<SavedFeishu[]> {
  const out: SavedFeishu[] = [];
  for (const d of docs) {
    const old = await db.from('workbench_materials').select('id').eq('kind', 'knowledge').eq('source', d.source).is('deleted_at' as never, null).limit(1);
    const id = (old.data as { id: string }[] | null)?.[0]?.id;
    if (id) {
      const r = await db.from('workbench_materials').update({ title: d.title, content: d.content, updated_at: new Date().toISOString() }).eq('id', id);
      if (r.error) throw new Error('资料没有保存成功，请重试');
      out.push({ id, title: d.title, truncated: d.truncated, updated: true });
    } else {
      const r = await db.from('workbench_materials').insert({ owner_id: userId, kind: 'knowledge', category, title: d.title, content: d.content, source: d.source, path: '' }).select('id').single();
      if (r.error) throw new Error('资料没有保存成功，请重试');
      out.push({ id: (r.data as { id: string }).id, title: d.title, truncated: d.truncated, updated: false });
    }
  }
  return out;
}

