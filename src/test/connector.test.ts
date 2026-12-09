import { describe, expect, it } from 'vitest';
import { FEISHU, STEP_TOOL_CATALOG, TMEET, actionOf, areaStatus, buildArgs, canAutoRunStepTool, classifyFailure, externalSourceLabel, folderFor, getnoteSource, ownerAllowed, parseExternalSource, parseFeishuUrl, parseSource, splitFeishuLinks, sourceKey, tableToText, tmeetMinuteSource, tmeetRecordSource } from '@/lib/connectors/connector';
import { extractDedaoSnippets, formatGetnoteNote, parseGetnoteJson } from '@/lib/connectors/dedao';
import { formatFeishuMinuteDoc, formatTmeetParagraphs, formatTmeetRecordDoc, isTmeetEmptyTranscriptError, parseTmeetStatusText } from '@/lib/connectors/external-format';
import { stepSchema } from '@/lib/workbench-engine';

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
  it('认出包含飞书妙记在内的五类链接，不是飞书的链接不认', () => {
    expect(parseFeishuUrl('https://abc.feishu.cn/minutes/abc12345')).toEqual({ type: 'minute', token: 'abc12345' });
    for (const bad of ['http://abc.feishu.cn/docx/Doxc12345', 'https://feishu.cn.evil.com/docx/Doxc12345', 'https://abc.feishu.cn/minutes/BAD_UPPER', 'not a url']) expect(parseFeishuUrl(bad)).toBeNull();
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

describe('SOP 步骤级外部只读工具绑定', () => {
  it('STEP_TOOL_CATALOG 只放行 read 权限，on_demand / 高风险步骤 / 非白名单一律禁止自动预采集', () => {
    expect(STEP_TOOL_CATALOG.length).toBeGreaterThanOrEqual(4);
    expect(STEP_TOOL_CATALOG.every((x) => x.risk === 'read')).toBe(true);
    expect(canAutoRunStepTool({ connectorId: 'dedao', actionId: 'sprout_archive', timing: 'before_step' })?.risk).toBe('read');
    expect(canAutoRunStepTool({ connectorId: 'dedao', actionId: 'sprout_archive', timing: 'on_demand' })).toBeNull();
    expect(canAutoRunStepTool({ connectorId: 'feishu', actionId: 'login-start', timing: 'before_step' })).toBeNull();
    expect(canAutoRunStepTool({ connectorId: 'feishu', actionId: 'delete-space', timing: 'before_step' })).toBeNull();
  });

  it('旧步骤缺 tools 时向后兼容解析，发布等高风险步骤强制剥离 tools', () => {
    const legacy = stepSchema.parse({ id: 's1', title: '写稿', detail: '写', kind: 'work', requiresConfirmation: false });
    expect(legacy.tools).toBeUndefined();
    const risky = stepSchema.parse({
      id: 's2',
      title: '发布',
      detail: '发',
      kind: 'publish',
      requiresConfirmation: true,
      tools: [{ connectorId: 'dedao', actionId: 'recall', timing: 'before_step', inputHint: '灵感' }],
    });
    expect(risky.kind).toBe('publish');
    const snippets = extractDedaoSnippets({ data: { list: [{ title: '生活灵感', content: '周末去菜市场逛了一圈', created_at: '2026-12-08' }] } });
    expect(snippets).toHaveLength(1);
    expect(snippets[0]?.title).toBe('生活灵感');
  });
});

describe('三大外部记录源连接器与格式化契约', () => {
  it('tmeet 参数白名单与长翻页游标、ISO 时间校验通过，恶意参数拒绝', () => {
    const search = actionOf(TMEET, 'record-search');
    expect(buildArgs(search, {
      query: '复盘',
      field: 'all',
      start: '2026-12-07T00:00:00+08:00',
      cursor: `tm_ptk_v1_${'a-b_c=1'.repeat(25)}`,
    })).toContain('--page-token');
    expect(() => buildArgs(search, { query: '复盘', field: 'all', start: '2026-12-07;rm -rf /' })).toThrow();

    const detail = actionOf(FEISHU, 'minutes-detail');
    expect(buildArgs(detail, { token: 'obcn1234abcd', outdir: 'out' })).toContain('out');
    expect(() => buildArgs(detail, { token: 'OBCN_UPPER', outdir: 'out' })).toThrow();
    expect(() => buildArgs(detail, { token: 'obcn1234abcd', outdir: '../escape' })).toThrow();
  });

  it('tmeet 纯文本登录状态、报错归类与空转写错码识别正确', () => {
    const expiredWithRefresh = parseTmeetStatusText('Logged in\n  UserName: 张三\n  AccessToken: expired (at 2026-12-07)\n  RefreshToken: valid');
    expect(expiredWithRefresh.loggedIn).toBe(true);
    expect(expiredWithRefresh.user).toBe('张三');
    expect(parseTmeetStatusText('Not logged in.')).toEqual({ loggedIn: false, user: '', tokenExpired: true, refreshValid: false });

    expect(classifyFailure({ text: 'Error: user config is empty' }).kind).toBe('login');
    expect(classifyFailure({ text: 'business err: {"error_info":{"error_code":1000009042}}' }).kind).toBe('denied');
    expect(classifyFailure({ text: 'business err: {"error_info":{"error_code":1000190457}}' }).kind).toBe('notfound');
    expect(isTmeetEmptyTranscriptError('error_code:500260 会议无有效转写内容.')).toBe(true);
    expect(isTmeetEmptyTranscriptError('new_error_code:108030002 纪要无内容')).toBe(true);
  });

  it('多录制文件使用 record_file_id 独立来源键，空录制可优雅降级，平台徽标准确', () => {
    const k1 = tmeetRecordSource('rec_001');
    const k2 = tmeetRecordSource('rec_002');
    expect(k1).not.toBe(k2);
    expect(parseExternalSource(k1)).toEqual({ kind: 'tmeet_record', recordFileId: 'rec_001' });
    expect(parseExternalSource(tmeetMinuteSource('min_99'))).toEqual({ kind: 'tmeet_minute', minuteId: 'min_99' });
    expect(parseExternalSource(getnoteSource('1998765432101234567'))).toEqual({ kind: 'getnote', noteId: '1998765432101234567' });
    expect(externalSourceLabel('feishu:minute:obcn12345')).toBe('飞书妙记');
    expect(externalSourceLabel(k1)).toBe('腾讯会议');
    expect(externalSourceLabel('getnote:note:123')).toBe('得到大脑');
    expect(externalSourceLabel('whisper:audio:abcd')).toBe('语音转写');

    const emptyDoc = formatTmeetRecordDoc({ recordFileId: 'rec_empty', title: '静音测试' });
    expect(emptyDoc.content).toContain('没有有效语音转写');

    const paras = formatTmeetParagraphs([
      { start_time: '03:23', speaker: { user_name: '王总' }, sentences: [{ words: [{ text: '我们先聊' }, { text: '方案' }] }] },
    ]);
    expect(paras).toBe('王总 03:23：我们先聊方案');

    const minDoc = formatFeishuMinuteDoc({ token: 'abc12345', title: '产品对齐', summary: '达成三点结论', transcript: '全文对话' });
    expect(minDoc.content).toContain('## 智能总结');
    expect(minDoc.content).toContain('## 完整逐字稿');
  });

  it('得到大脑 19 位雪花 ID 按字符串解析不丢精度，且合并总结与 audio.original', () => {
    const raw = '{"code":0,"data":{"note":{"id":1998765432101234567,"title":"访谈复盘","generation_status":"generating","content":"核心摘要","audio":{"original":"这是逐字稿原文"},"meeting_todos":["整理报价"]}}}';
    const parsed = parseGetnoteJson(raw) as { data: { note: Record<string, unknown> } };
    expect(parsed.data.note['id']).toBe('1998765432101234567');
    const doc = formatGetnoteNote(parsed.data.note);
    expect(doc.id).toBe('1998765432101234567');
    expect(doc.generating).toBe(true);
    expect(doc.content).toContain('AI 整理还在生成中');
    expect(doc.content).toContain('核心摘要');
    expect(doc.content).toContain('这是逐字稿原文');
    expect(doc.content).toContain('整理报价');
  });
});
