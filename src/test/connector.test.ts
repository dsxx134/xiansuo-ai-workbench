import { describe, expect, it } from 'vitest';
import { FEISHU, actionOf, areaStatus, buildArgs, classifyFailure, folderFor, ownerAllowed, parseFeishuUrl, parseSource, splitFeishuLinks, sourceKey, tableToText } from '@/lib/connectors/connector';

describe('连接器：参数只能按模板拼成参数数组', () => {
  const nodes = actionOf(FEISHU, 'nodes');
  it('可选参数没给就不带那一段', () => {
    expect(buildArgs(nodes, { space: '7034502641455497244' })).toEqual(['wiki', '+node-list', '--space-id', '7034502641455497244', '--page-all', '--as', 'user', '--format', 'json']);
    expect(buildArgs(nodes, { space: 'abc', parent: 'wikcn123' })).toContain('--parent-node-token');
  });
  it('拒绝注入：命令拼接、选项、读本机文件、多余参数', () => {
    for (const bad of ['; rm -rf /', '$(whoami)', '`id`', 'a b', '--yes', '-h', '@/etc/passwd', 'a\nb', '']) {
      expect(() => buildArgs(nodes, { space: bad })).toThrow();
    }
    expect(() => buildArgs(actionOf(FEISHU, 'search'), { query: '@secret.txt' })).toThrow();
    expect(() => buildArgs(actionOf(FEISHU, 'search'), { query: '--mine' })).toThrow();
    expect(() => buildArgs(nodes, { space: 'abc', extra: 'x' })).toThrow();
    expect(() => buildArgs(nodes, {})).toThrow();
    expect(() => buildArgs(actionOf(FEISHU, 'doc'), { doc: 'https://evil.example.com/docx/abc' })).toThrow();
    expect(() => buildArgs(actionOf(FEISHU, 'doc'), { doc: 'file:///etc/passwd' })).toThrow();
  });
  it('搜索词可以是中文，整段作为一个参数', () => {
    expect(buildArgs(actionOf(FEISHU, 'search'), { query: '朋友圈 复盘' })).toEqual(['drive', '+search', '--query', '朋友圈 复盘', '--page-size', '20', '--as', 'user']);
  });
  it('本批飞书动作只有只读和连接引导，没有写入类', () => {
    expect(FEISHU.actions.every((a) => a.risk !== 'confirm')).toBe(true);
    const flat = FEISHU.actions.flatMap((a) => a.args.flatMap((p) => (typeof p === 'string' ? [p] : p.args)));
    for (const w of ['+create', '+update', '+messages-send', '+csv-put', '+record-batch-create', '+node-delete', '+delete-space', '--yes']) expect(flat).not.toContain(w);
  });
  it('没开放的动作不能执行', () => { expect(() => actionOf(FEISHU, 'send-message')).toThrow(); });
});

describe('连接器：报错归类', () => {
  it('没装、超时、超长', () => {
    expect(classifyFailure({ code: 'ENOENT', text: '' }).kind).toBe('missing');
    expect(classifyFailure({ timedOut: true, text: '' }).kind).toBe('timeout');
    expect(classifyFailure({ truncated: true, text: '' }).kind).toBe('toolong');
  });
  it('飞书报回的固定格式：没配置、没登录、缺权限、找不到', () => {
    expect(classifyFailure({ text: '{"ok": false, "error": {"type": "config", "subtype": "not_configured", "message": "not configured"}}' }).kind).toBe('unconfigured');
    expect(classifyFailure({ text: 'User identity: missing (no user logged in)' }).kind).toBe('login');
    expect(classifyFailure({ text: '{"ok":false,"error":{"type":"authorization","subtype":"missing_scope","message":"missing required scope(s): im:chat:read","hint":"run `lark-cli auth login`","missing_scopes":["im:chat:read"]}}' })).toEqual({ kind: 'scope', scopes: ['im:chat:read'] });
    expect(classifyFailure({ text: '{"ok":false,"error":{"type":"authorization","subtype":"token_expired","message":"expired"}}' }).kind).toBe('login');
    // 「token is invalid」说的是文档编号不对，不是登录失效。
    expect(classifyFailure({ text: '{"ok":false,"error":{"type":"api","subtype":"invalid_parameters","code":131013,"message":"token is invalid","hint":"Do not retry the same token, switch identity, or reauthorize"}}' }).kind).toBe('notfound');
    expect(classifyFailure({ text: 'warning line\n{"ok":false,"error":{"type":"api","subtype":"unknown","code":3380002,"message":"Invalid document_id or document not found."}}' }).kind).toBe('notfound');
  });
  it('认不出的归为其他', () => { expect(classifyFailure({ text: 'boom' }).kind).toBe('other'); });
});

describe('飞书链接与来源', () => {
  it('认出四类链接', () => {
    expect(parseFeishuUrl('https://abc.feishu.cn/wiki/WikiTok123?from=x')).toEqual({ type: 'wiki', token: 'WikiTok123' });
    expect(parseFeishuUrl('https://abc.feishu.cn/docx/Doxc12345')?.type).toBe('docx');
    expect(parseFeishuUrl('https://abc.feishu.cn/sheets/Sht12345?sheet=ab12')).toEqual({ type: 'sheet', token: 'Sht12345', tab: 'ab12' });
    expect(parseFeishuUrl('https://abc.feishu.cn/base/Bas12345?table=tbl1&view=v')).toEqual({ type: 'bitable', token: 'Bas12345', table: 'tbl1' });
  });
  it('不是飞书的链接不认', () => {
    for (const bad of ['http://abc.feishu.cn/docx/Doxc12345', 'https://feishu.cn.evil.com/docx/Doxc12345', 'https://abc.feishu.cn/minutes/abc12345', 'not a url']) expect(parseFeishuUrl(bad)).toBeNull();
  });
  it('来源键来回一致', () => {
    const key = sourceKey({ type: 'bitable', token: 'Bas12345' }, 'tbl1');
    expect(key).toBe('feishu:bitable:Bas12345:tbl1');
    expect(parseSource(key)).toEqual({ ref: { type: 'bitable', token: 'Bas12345' }, part: 'tbl1' });
    expect(parseSource('手动新建')).toBeNull();
  });
  it('文件夹保留飞书里的层次，最多四层', () => {
    expect(folderFor(['产品库', '内容/素材', '第三层', '第四层'])).toBe('飞书/产品库/内容 素材/第三层');
    expect(folderFor([])).toBe('飞书');
  });
  it('表格读成文字', () => {
    expect(tableToText(['名字', '标签'], [['甲', ['A', 'B']], [{ text: '乙|丙' }, null]])).toBe('| 名字 | 标签 |\n| --- | --- |\n| 甲 | A、B |\n| 乙｜丙 |  |');
  });
});

describe('权限', () => {
  it('按已授权清单体检', () => {
    const s = areaStatus(['wiki:wiki:readonly', 'docx:document:readonly']);
    expect(s.find((x) => x.id === 'wiki')?.ok).toBe(true);
    expect(s.find((x) => x.id === 'sheets')?.ok).toBe(false);
  });
  it('只有清单里的账号能用服务器上的命令行工具', () => {
    expect(ownerAllowed('a, b', 'b')).toBe(true);
    expect(ownerAllowed('a,b', 'c')).toBe(false);
    expect(ownerAllowed(undefined, 'a')).toBe(false);
    expect(ownerAllowed('', '')).toBe(false);
  });
  it('一次贴多条链接：分开、去重、认不出的只计数、最多 20 条', () => {
    const r = splitFeishuLinks('https://abc.feishu.cn/docx/Doxc12345\nhttps://abc.feishu.cn/wiki/WikiTok123， https://abc.feishu.cn/docx/Doxc12345?from=x 随便写的');
    expect(r.urls).toEqual(['https://abc.feishu.cn/docx/Doxc12345', 'https://abc.feishu.cn/wiki/WikiTok123']);
    expect(r.bad).toBe(1);
    const many = splitFeishuLinks(Array.from({ length: 25 }, (_, i) => `https://abc.feishu.cn/docx/Token${10000 + i}`).join(' '));
    expect(many.urls.length).toBe(20);
    expect(many.over).toBe(true);
  });
});
