// 连接器的纯规则：一个连接器 = 一个本机命令行工具 + 一份「开放动作」清单（数据，不是代码分支）。
// 这里不碰文件、不起进程，只负责把参数拼成安全的参数数组、认链接、把报错归成机主看得懂的几类。
// read = 只读直跑；setup = 连接引导里要机主本人在浏览器点同意的步骤；confirm = 写入或对外，每次都要停下等机主确认（本批没有）。
export type Risk = 'read' | 'setup' | 'confirm';
export interface ParamRule { pattern: RegExp; max: number }
// 模板里的 `{name}` 换成同名参数；`when` 表示该参数有值时才带上这一段。
export type ArgPart = string | { when: string; args: string[] };
export interface CliAction { id: string; title: string; risk: Risk; args: ArgPart[]; params: Record<string, ParamRule>; timeoutMs?: number }
// home：可选的「工具之家」。设了 env 指的那个环境变量（一个目录）时，可执行文件和它自己的配置都从这个目录里找（预览环境用）；没设就用机器上装好的那一份。
export interface CliHome { env: string; exe: string; vars: Record<string, string> }
export interface CliConnector { id: string; title: string; exe: string; fixedEnv: Record<string, string>; home?: CliHome; actions: CliAction[] }

const TOKEN: ParamRule = { pattern: /^[A-Za-z0-9_]{1,80}$/, max: 80 };
const URL_OR_TOKEN: ParamRule = { pattern: /^(https:\/\/[A-Za-z0-9.-]+\.(feishu\.cn|larksuite\.com|larkoffice\.com)\/[A-Za-z0-9_\-/?=&%.#]{1,400}|[A-Za-z0-9_]{1,80})$/, max: 500 };
const NAME: ParamRule = { pattern: /^[^\u0000-\u001f]{1,100}$/, max: 100 };
const QUERY: ParamRule = { pattern: /^[^\u0000-\u001f]{1,30}$/, max: 30 };
const SCOPES: ParamRule = { pattern: /^[a-z0-9_:. -]{1,600}$/, max: 600 };
const DOMAINS: ParamRule = { pattern: /^[a-z,]{1,120}$/, max: 120 };
const DEVICE: ParamRule = { pattern: /^[A-Za-z0-9_.\-]{10,400}$/, max: 400 };
const NUM: ParamRule = { pattern: /^[0-9]{1,6}$/, max: 6 };

// 飞书 CLI（官方 @larksuite/cli，可执行名 lark-cli）。本批只开放读取类动作；写入类以后要加，risk 必须是 'confirm'。
export const FEISHU: CliConnector = {
  id: 'feishu', title: '飞书', exe: 'lark-cli',
  fixedEnv: { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1', NO_COLOR: '1' },
  home: { env: 'FEISHU_CLI_HOME', exe: 'lark/node_modules/.bin/lark-cli', vars: { LARKSUITE_CLI_CONFIG_DIR: 'lark-home', LARKSUITE_CLI_DATA_DIR: 'lark-home/data' } },
  actions: [
    { id: 'version', title: '查看版本', risk: 'read', args: ['--version'], params: {}, timeoutMs: 10_000 },
    { id: 'status', title: '查看登录状态', risk: 'read', args: ['auth', 'status'], params: {}, timeoutMs: 20_000 },
    { id: 'check', title: '检查权限', risk: 'read', args: ['auth', 'check', '--scope', '{scopes}'], params: { scopes: SCOPES }, timeoutMs: 20_000 },
    { id: 'login-start', title: '发起登录授权', risk: 'setup', args: ['auth', 'login', '--no-wait', '--json', '--domain', '{domains}'], params: { domains: DOMAINS }, timeoutMs: 30_000 },
    { id: 'config-new', title: '配置飞书应用', risk: 'setup', args: ['config', 'init', '--new', '--lang', 'zh'], params: {} },
    { id: 'login-finish', title: '完成登录授权', risk: 'setup', args: ['auth', 'login', '--device-code', '{device}'], params: { device: DEVICE }, timeoutMs: 20_000 },
    { id: 'spaces', title: '列出知识库', risk: 'read', args: ['wiki', '+space-list', '--page-all', '--as', 'user', '--format', 'json'], params: {}, timeoutMs: 60_000 },
    { id: 'nodes', title: '列出知识库目录', risk: 'read', args: ['wiki', '+node-list', '--space-id', '{space}', { when: 'parent', args: ['--parent-node-token', '{parent}'] }, '--page-all', '--as', 'user', '--format', 'json'], params: { space: TOKEN, parent: TOKEN }, timeoutMs: 60_000 },
    { id: 'node', title: '查看知识库节点', risk: 'read', args: ['wiki', '+node-get', '--node-token', '{token}', '--as', 'user', '--format', 'json'], params: { token: URL_OR_TOKEN } },
    { id: 'doc', title: '读取飞书文档', risk: 'read', args: ['docs', '+fetch', '--doc', '{doc}', '--doc-format', 'markdown', '--as', 'user'], params: { doc: URL_OR_TOKEN }, timeoutMs: 90_000 },
    { id: 'search', title: '搜索飞书文档', risk: 'read', args: ['drive', '+search', '--query', '{query}', '--page-size', '20', '--as', 'user'], params: { query: QUERY } },
    { id: 'base-info', title: '查看多维表格名称', risk: 'read', args: ['base', '+base-get', '--base-token', '{base}', '--as', 'user'], params: { base: TOKEN } },
    { id: 'base-tables', title: '列出多维表格的数据表', risk: 'read', args: ['base', '+table-list', '--base-token', '{base}', '--as', 'user', '--format', 'json'], params: { base: TOKEN } },
    { id: 'base-records', title: '查询多维表格记录', risk: 'read', args: ['base', '+record-list', '--base-token', '{base}', '--table-id', '{table}', '--limit', '200', '--offset', '{offset}', '--format', 'json', '--as', 'user'], params: { base: TOKEN, table: TOKEN, offset: NUM }, timeoutMs: 90_000 },
    { id: 'sheet-list', title: '列出电子表格的工作表', risk: 'read', args: ['sheets', '+workbook-info', '--spreadsheet-token', '{sheet}', '--as', 'user'], params: { sheet: TOKEN } },
    { id: 'sheet-csv', title: '读取电子表格', risk: 'read', args: ['sheets', '+csv-get', '--spreadsheet-token', '{sheet}', '--sheet-id', '{tab}', '--include-row-prefix=false', '--max-chars', '200000', '--as', 'user'], params: { sheet: TOKEN, tab: NAME }, timeoutMs: 90_000 },
  ],
};

export const actionOf = (c: CliConnector, id: string): CliAction => {
  const a = c.actions.find((x) => x.id === id);
  if (!a) throw new Error(`连接器「${c.title}」没有开放动作 ${id}`);
  return a;
};

// 参数值不许以 - 开头（会被当成选项）或 @ 开头（命令行工具会把它当成「读本机文件」），也不许含控制字符。
export function buildArgs(action: CliAction, params: Record<string, string>): string[] {
  const value = (name: string): string => {
    const rule = action.params[name]; const v = params[name];
    if (!rule || v === undefined) throw new Error(`动作「${action.title}」缺少参数 ${name}`);
    if (v.length > rule.max || /^[-@]/.test(v) || !rule.pattern.test(v)) throw new Error(`动作「${action.title}」的参数 ${name} 不合规`);
    return v;
  };
  for (const k of Object.keys(params)) if (!action.params[k]) throw new Error(`动作「${action.title}」不接受参数 ${k}`);
  const fill = (s: string) => { const m = /^\{([a-z]+)\}$/.exec(s); return m?.[1] ? value(m[1]) : s; };
  const out: string[] = [];
  for (const part of action.args) {
    if (typeof part === 'string') out.push(fill(part));
    else if (params[part.when] !== undefined && params[part.when] !== '') out.push(...part.args.map(fill));
  }
  return out;
}

// ── 报错归类 ──
export type FailKind = 'missing' | 'unconfigured' | 'login' | 'scope' | 'denied' | 'notfound' | 'timeout' | 'toolong' | 'other';
export const FAIL_TEXT: Record<FailKind, string> = {
  missing: '这台机器上没找到飞书命令行工具', unconfigured: '飞书应用还没配置', login: '飞书还没登录，或登录已过期',
  scope: '飞书权限不够', denied: '你的飞书账号看不了这份内容', notfound: '飞书里找不到这份内容',
  timeout: '飞书响应超时', toolong: '内容太长，超出一次能读的上限', other: '飞书这次没有读成功',
};
export interface Failure { kind: FailKind; scopes: string[] }
export function classifyFailure(input: { code?: string | undefined; timedOut?: boolean; truncated?: boolean; text: string }): Failure {
  const none: string[] = [];
  if (input.code === 'ENOENT' || input.code === 'EACCES') return { kind: 'missing', scopes: none };
  if (input.timedOut) return { kind: 'timeout', scopes: none };
  if (input.truncated) return { kind: 'toolong', scopes: none };
  // 飞书 CLI 的报错是固定格式：{"ok": false, "error": {"type", "subtype", "message", "missing_scopes"}}，先按它判断。
  const err = errorEnvelope(input.text);
  if (err) {
    const type = String(err['type'] ?? ''); const sub = String(err['subtype'] ?? ''); const msg = String(err['message'] ?? '');
    if (type === 'config') return { kind: 'unconfigured', scopes: none };
    if (type === 'authorization' || type === 'auth') {
      const ms = err['missing_scopes'];
      if (sub === 'missing_scope' || Array.isArray(ms)) return { kind: 'scope', scopes: Array.isArray(ms) ? ms.filter((x): x is string => typeof x === 'string').slice(0, 20) : none };
      return { kind: 'login', scopes: none };
    }
    if (/forbidden|no permission|permission denied|not permitted|no access/i.test(msg)) return { kind: 'denied', scopes: none };
    if (/not found|not exist|is invalid|invalid .*(token|id)/i.test(msg)) return { kind: 'notfound', scopes: none };
    return { kind: 'other', scopes: none };
  }
  const t = input.text;
  if (/not_configured|not configured/i.test(t)) return { kind: 'unconfigured', scopes: none };
  if (/no user logged in|not logged in|need_user_authorization/i.test(t)) return { kind: 'login', scopes: none };
  return { kind: 'other', scopes: none };
}
function errorEnvelope(text: string): Record<string, unknown> | null {
  const at = text.indexOf('{');
  if (at < 0) return null;
  try {
    const j: unknown = JSON.parse(text.slice(at, text.lastIndexOf('}') + 1));
    if (typeof j !== 'object' || j === null) return null;
    const e = (j as Record<string, unknown>)['error'];
    return typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : null;
  } catch { return null; }
}

// ── 飞书链接和来源 ──
export type FeishuType = 'wiki' | 'docx' | 'doc' | 'sheet' | 'bitable';
export const TYPE_LABEL: Record<FeishuType, string> = { wiki: '知识库页面', docx: '文档', doc: '文档', sheet: '电子表格', bitable: '多维表格' };
export interface FeishuRef { type: FeishuType; token: string; table?: string | undefined; tab?: string | undefined }
const HOSTS = /(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/;
export function parseFeishuUrl(raw: string): FeishuRef | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !HOSTS.test(u.hostname)) return null;
  const m = /\/(wiki|docx|docs|doc|sheets|base|bitable)\/([A-Za-z0-9_]{5,80})/.exec(u.pathname);
  if (!m?.[1] || !m[2]) return null;
  const type: FeishuType = m[1] === 'sheets' ? 'sheet' : m[1] === 'base' || m[1] === 'bitable' ? 'bitable' : m[1] === 'docs' ? 'doc' : (m[1] as FeishuType);
  const table = u.searchParams.get('table') ?? undefined; const tab = u.searchParams.get('sheet') ?? undefined;
  return { type, token: m[2], ...(table && /^[A-Za-z0-9_]{1,80}$/.test(table) ? { table } : {}), ...(tab && /^[A-Za-z0-9_]{1,80}$/.test(tab) ? { tab } : {}) };
}

// 一次贴多条链接：按空白、逗号、顿号分开，认得出的留下并去重，最多 LINK_LIMIT 条；认不出的只计数。
export const LINK_LIMIT = 20;
export function splitFeishuLinks(raw: string): { urls: string[]; bad: number; over: boolean } {
  const seen = new Set<string>(); const urls: string[] = []; let bad = 0; let over = false;
  for (const part of raw.split(/[\s,，、;；]+/).filter(Boolean)) {
    const ref = parseFeishuUrl(part);
    if (!ref) { bad += 1; continue; }
    const key = `${ref.type}:${ref.token}:${ref.table ?? ''}:${ref.tab ?? ''}`;
    if (seen.has(key)) continue;
    if (urls.length >= LINK_LIMIT) { over = true; continue; }
    seen.add(key); urls.push(part);
  }
  return { urls, bad, over };
}

// 资料的 source 字段：feishu:<类型>:<token>[:<子表>]，用来认出「这份以前读过」和重新同步。
export const SOURCE_PREFIX = 'feishu:';
export const sourceKey = (r: FeishuRef, part = ''): string => `${SOURCE_PREFIX}${r.type}:${r.token}${part ? `:${part}` : ''}`.slice(0, 200);
export function parseSource(source: string): { ref: FeishuRef; part: string } | null {
  const m = /^feishu:(wiki|docx|doc|sheet|bitable):([A-Za-z0-9_]{1,80})(?::(.{1,100}))?$/.exec(source);
  if (!m?.[1] || !m[2]) return null;
  return { ref: { type: m[1] as FeishuType, token: m[2] }, part: m[3] ?? '' };
}
export const isFeishuSource = (source: string) => source.startsWith(SOURCE_PREFIX);

// 放进知识库的文件夹：飞书/知识库名/原目录…（沿用知识库「最多四层、每层 30 字」的规则，由 cleanCategory 收口）。
export const FEISHU_ROOT = '飞书';
export const folderFor = (trail: string[]): string => [FEISHU_ROOT, ...trail.map((s) => s.replace(/[/／>]/g, ' ').trim()).filter(Boolean)].slice(0, 4).join('/');

// 表格读成文字：第一行表头，之后一行一条。
const cell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(cell).filter(Boolean).join('、');
  if (typeof v === 'object') { const o = v as Record<string, unknown>; for (const k of ['text', 'name', 'title', 'value', 'link', 'url']) if (o[k] !== undefined) return cell(o[k]); return JSON.stringify(v); }
  return '';
};
export function tableToText(fields: string[], rows: unknown[][]): string {
  const clean = (s: string) => s.replace(/\|/g, '｜').replace(/\s*\n\s*/g, ' ').trim();
  const line = (xs: string[]) => `| ${xs.map(clean).join(' | ')} |`;
  return [line(fields), line(fields.map(() => '---')), ...rows.map((r) => line(fields.map((_, i) => cell(r[i]))))].join('\n');
}

// 权限体检的四类；scopes 取自飞书报回的「已授权清单」，按前缀判断是否开通。
export const FEISHU_DOMAINS = ['wiki', 'docs', 'drive', 'base', 'sheets'] as const;
export const AREAS: { id: string; label: string; prefixes: string[] }[] = [
  { id: 'wiki', label: '知识库', prefixes: ['wiki:'] },
  { id: 'docs', label: '云文档', prefixes: ['docx:', 'docs:'] },
  { id: 'base', label: '多维表格', prefixes: ['base:', 'bitable:'] },
  { id: 'sheets', label: '电子表格', prefixes: ['sheets:'] },
  { id: 'drive', label: '云空间搜索', prefixes: ['drive:', 'search:'] },
];
export const areaStatus = (granted: string[]): { id: string; label: string; ok: boolean }[] => AREAS.map((a) => ({ id: a.id, label: a.label, ok: granted.some((s) => a.prefixes.some((p) => s.startsWith(p))) }));

// 谁能用装在服务器上的命令行工具：本机版看请求是否来自本机（调用方判断）；其他版本只认清单里的账号。
export const ownerAllowed = (list: string | undefined, userId: string): boolean => (list ?? '').split(/[\s,]+/).filter(Boolean).includes(userId);
