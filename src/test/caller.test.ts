// “是谁在请求”（白盒）：没有会话、别的网站发来的请求、本机模式，各自得到什么身份。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = { data: {} as { userId?: unknown; v?: number }, update: vi.fn(), clear: vi.fn() };
const query = vi.fn();
const useSession = vi.fn(async (_config: unknown) => session);
const selfDb = vi.fn((userId: string) => ({ forUser: userId }));
let current: Request | null = null;
vi.mock('@tanstack/react-start/server', () => ({ useSession: (c: unknown) => useSession(c), getRequest: () => { if (!current) throw new Error('no request'); return current; } }));
vi.mock('@/lib/selfhost-db.server', () => ({ selfDb: (id: string) => selfDb(id), pool: () => ({ query: (...a: unknown[]) => query(...a) }) }));

const req = (headers: Record<string, string> = {}) => new Request('https://work.example/x', { headers });
const withCookie = (headers: Record<string, string> = {}) => req({ cookie: 'xiansuo-work=sealed', ...headers });
const local = (headers: Record<string, string> = {}, url = 'http://localhost:3300/mcp') => new Request(url, { headers });
async function load() { return import('@/lib/caller.server'); }

beforeEach(() => {
  current = null; vi.clearAllMocks(); session.data = {};
  query.mockResolvedValue({ rows: [{ session_version: 1 }] });
  process.env['SESSION_SECRET'] = 'x'.repeat(32); process.env['AUTH_MODE'] = 'wechat';
  delete process.env['PREVIEW_SESSION_HOSTS']; delete process.env['LOVABLE_SANDBOX'];
});

describe('公众号登录方式下认人', () => {
  it('没有会话：不是任何人', async () => {
    const { resolveCaller } = await load();
    expect(await resolveCaller(req())).toBeNull(); expect(selfDb).not.toHaveBeenCalled();
  });
  it('有会话：只拿到这个人自己的数据入口', async () => {
    session.data = { userId: 'acc-1' };
    const { resolveCaller } = await load();
    const c = await resolveCaller(withCookie({ 'sec-fetch-site': 'same-origin' }));
    expect(c?.userId).toBe('acc-1'); expect(selfDb).toHaveBeenCalledWith('acc-1');
  });
  it('别的网站发起的请求：即使带着会话也不认', async () => {
    session.data = { userId: 'acc-1' };
    const { resolveCaller } = await load();
    expect(await resolveCaller(withCookie({ 'sec-fetch-site': 'cross-site' }))).toBeNull();
  });
  it('会话里的用户编号不是文字：不认', async () => {
    session.data = { userId: 42 };
    const { resolveCaller } = await load();
    expect(await resolveCaller(withCookie())).toBeNull();
  });
  it('会话密钥没配或太短：直接报错，不放行', async () => {
    process.env['SESSION_SECRET'] = 'short';
    const { resolveCaller } = await load();
    await expect(resolveCaller(withCookie())).rejects.toThrow('SESSION_SECRET');
  });
  it('会话 Cookie 只给本站、脚本读不到、只走 https', async () => {
    const { sessionUserId } = await load(); await sessionUserId();
    const config = useSession.mock.calls[0]?.[0] as { cookie: Record<string, unknown> };
    expect(config.cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });
    expect(config.cookie['partitioned']).toBeUndefined();
  });
  it('未带会话 Cookie 的匿名请求：直接返回空，不触发框架回写空 Cookie', async () => {
    session.data = { userId: 'acc-1' };
    const { sessionUserId } = await load();
    expect(await sessionUserId(req())).toBeNull();
    expect(useSession).not.toHaveBeenCalled();
  });
  it('Lovable 预览域名使用 Partitioned SameSite=None 以兼容内嵌预览，正式域名不受伪造来源影响', async () => {
    const { setSessionUser, isPreviewRequest } = await load();
    current = new Request('http://localhost:8080/_serverFn/login', { headers: { host: 'localhost:8080', origin: 'https://abc.lovableproject.com' } });
    expect(isPreviewRequest(current)).toBe(true);
    const issued = await setSessionUser('acc-1', 1);
    expect(typeof issued).toBe('string');
    const previewCfg = useSession.mock.calls[0]?.[0] as { cookie: Record<string, unknown> };
    expect(previewCfg.cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'none', partitioned: true });

    vi.clearAllMocks();
    current = new Request('https://work.example.com/_serverFn/login', { headers: { host: 'work.example.com', origin: 'https://evil.lovable.app', referer: 'https://evil.lovable.app/' } });
    expect(isPreviewRequest(current)).toBe(false);
    expect(await setSessionUser('acc-1', 1)).toBeUndefined();
    const prodCfg = useSession.mock.calls[0]?.[0] as { cookie: Record<string, unknown> };
    expect(prodCfg.cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });
    expect(prodCfg.cookie['partitioned']).toBeUndefined();
  });
  it('预览备用通行证：有效通行证可无 Cookie 认人，过期、篡改、退出批次不符和正式域名均拒绝', async () => {
    const { resolveCaller, signPreviewToken, endSession } = await load();
    const previewReq = (token: string) => new Request('https://id-preview--abc.lovable.app/_serverFn/work', { headers: { host: 'id-preview--abc.lovable.app', 'x-xiansuo-session': token } });
    const valid = await signPreviewToken('acc-1', 1);

    // 1. 预览域名 + 有效通行证 -> 认人成功
    const ok = await resolveCaller(previewReq(valid));
    expect(ok?.userId).toBe('acc-1');
    expect(selfDb).toHaveBeenCalledWith('acc-1');

    // 2. 过期通行证 -> 拒绝
    const expired = await signPreviewToken('acc-1', 1, Math.floor(Date.now() / 1000) - 60 * 60 * 13);
    expect(await resolveCaller(previewReq(expired))).toBeNull();

    // 3. 篡改签名 -> 拒绝
    expect(await resolveCaller(previewReq(`${valid.slice(0, -2)}AA`))).toBeNull();

    // 4. 登录批次不符（退出登录后旧通行证）-> 拒绝
    query.mockResolvedValueOnce({ rows: [{ session_version: 2 }] });
    expect(await resolveCaller(previewReq(valid))).toBeNull();

    // 5. 正式域名带相同有效通行证 -> 完全忽略、拒绝
    const prodReq = new Request('https://work.example.com/_serverFn/work', { headers: { host: 'work.example.com', 'x-xiansuo-session': valid } });
    expect(await resolveCaller(prodReq)).toBeNull();

    // 6. 仅靠预览通行证退出登录 -> 账号登录批次加一，彻底作废
    current = previewReq(valid);
    await endSession();
    expect(query.mock.calls.some(([sql, args]) => String(sql).includes('session_version + 1') && (args as string[])[0] === 'acc-1')).toBe(true);
  });
  it('退出登录：账号换到下一批登录，再清掉这个浏览器的会话', async () => {
    session.data = { userId: 'acc-1', v: 1 };
    const { endSession } = await load(); await endSession();
    expect(query.mock.calls.some(([sql, args]) => String(sql).includes('session_version + 1') && (args as string[])[0] === 'acc-1')).toBe(true);
    expect(session.clear).toHaveBeenCalled();
  });
  it('退出之前发出去的旧会话（登录批次对不上）：不认', async () => {
    session.data = { userId: 'acc-1', v: 1 }; query.mockResolvedValue({ rows: [{ session_version: 2 }] });
    const { resolveCaller } = await load();
    expect(await resolveCaller(withCookie())).toBeNull(); expect(selfDb).not.toHaveBeenCalled();
  });
  it('账号已不存在：不认', async () => {
    session.data = { userId: 'acc-gone', v: 1 }; query.mockResolvedValue({ rows: [] });
    const { resolveCaller } = await load();
    expect(await resolveCaller(withCookie())).toBeNull();
  });
  it('升级前登录的会话（没有登录批次）按第一批算，不会被踢下线', async () => {
    session.data = { userId: 'acc-1' };
    const { resolveCaller } = await load();
    expect((await resolveCaller(withCookie()))?.userId).toBe('acc-1');
  });
});

describe('其它运行方式', () => {
  it('本机模式：固定是本机这一个人，不读会话', async () => {
    process.env['AUTH_MODE'] = 'local';
    const { resolveCaller, LOCAL_USER_ID } = await load();
    expect((await resolveCaller(local()))?.userId).toBe(LOCAL_USER_ID); expect(useSession).not.toHaveBeenCalled();
  });
  it('本机模式：只认从本机地址直接打开的请求', async () => {
    process.env['AUTH_MODE'] = 'local';
    const { resolveCaller, localRequestAllowed } = await load();
    for (const ok of [local(), local({ 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3300' }), local({ 'sec-fetch-site': 'none' }), local({}, 'http://127.0.0.1:3300/mcp'), local({}, 'http://[::1]:3300/mcp')]) expect(localRequestAllowed(ok)).toBe(true);
    // 浏览器里别的网站（包括本机另一个端口上的页面）发来的
    expect(await resolveCaller(local({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }))).toBeNull();
    expect(await resolveCaller(local({ origin: 'https://evil.example' }))).toBeNull();
    expect(await resolveCaller(local({ 'sec-fetch-site': 'same-site', origin: 'http://localhost:5173' }))).toBeNull();
    // 被放到公网 / 局域网，或域名被改指向本机
    expect(await resolveCaller(req())).toBeNull();
    expect(await resolveCaller(local({ host: 'evil.example:3300' }))).toBeNull();
    expect(await resolveCaller(local({ 'x-forwarded-host': 'work.example' }))).toBeNull();
    expect(await resolveCaller(local({}, 'http://192.168.1.8:3300/mcp'))).toBeNull();
    expect(selfDb).not.toHaveBeenCalled();
  });
  it('本机模式：机主明确加进名单的地址可以用', async () => {
    process.env['AUTH_MODE'] = 'local'; process.env['LOCAL_ALLOWED_HOSTS'] = 'wb.lan';
    const { localRequestAllowed } = await load();
    expect(localRequestAllowed(local({}, 'http://wb.lan:3300/mcp'))).toBe(true);
    delete process.env['LOCAL_ALLOWED_HOSTS'];
  });
  it('本机模式的外部 Agent：同一条规则，网页冒充不了', async () => {
    process.env['AUTH_MODE'] = 'local';
    const { agentCaller, LOCAL_USER_ID } = await load();
    const auth = { getUserId: () => undefined, getToken: () => undefined, getClaims: () => undefined };
    current = local(); expect((await agentCaller(auth))?.userId).toBe(LOCAL_USER_ID);
    current = local({ origin: 'https://evil.example' }); expect(await agentCaller(auth)).toBeNull();
    current = null; expect(await agentCaller(auth)).toBeNull();
  });
  it('云端方式：没带登录凭据不认', async () => {
    process.env['AUTH_MODE'] = 'cloud';
    const { resolveCaller } = await load();
    expect(await resolveCaller(req())).toBeNull();
    expect(await resolveCaller(req({ authorization: 'Bearer not-a-jwt' }))).toBeNull();
  });
});
