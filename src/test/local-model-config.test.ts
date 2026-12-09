import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyModelHttpError, maskKeyLast4, normalizeBaseUrl } from '@/lib/local-model-config';
import {
  clearLocalModelConfig,
  getLocalModelStatus,
  resolveLocalModel,
  saveLocalModelConfig,
  testLocalModelConfig,
} from '@/lib/local-model-config.server';
import { askJson, ModelError } from '@/lib/model.server';

const SECRET_KEY = 'sk-local-demo-super-secret-9876';
const ENV_KEY = 'sk-env-fallback-key-1234';

describe('本机版模型密钥配置规则', () => {
  let dir = '';
  const origEnv = { ...process.env };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'xiansuo-model-test-'));
    process.env['AUTH_MODE'] = 'local';
    process.env['XIANSHUO_DATA_DIR'] = dir;
    delete process.env['XIANSHUO_SECRET_KEY'];
    delete process.env['LLM_BASE_URL'];
    delete process.env['LLM_API_KEY'];
    delete process.env['LLM_MODEL'];
  });

  afterEach(async () => {
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('公众号登录方式下模型配置不全就停住，不改用平台模型', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(askJson({ name: 'x', system: 's', user: {}, schema: {}, parse: (v: unknown) => v } as never)).rejects.toThrow('没有改用别的模型');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('纯规则校验接口地址、末位掩码和报错分类', () => {
    expect(normalizeBaseUrl('https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com/v1');
    expect(() => normalizeBaseUrl('ftp://example.com')).toThrow('仅支持 http:// 或 https://');
    expect(() => normalizeBaseUrl('https://user:pass@example.com/v1')).toThrow('不要写在接口地址里');
    expect(maskKeyLast4(SECRET_KEY)).toBe('9876');
    expect(classifyModelHttpError(401, '').code).toBe('invalid_key');
    expect(classifyModelHttpError(402, '').code).toBe('insufficient_balance');
    expect(classifyModelHttpError(429, '').code).toBe('rate_limited');
    expect(classifyModelHttpError(404, 'model not found').code).toBe('model_not_found');
    const tunnelDown = classifyModelHttpError(530, 'error code: 1033');
    expect(tunnelDown.code).toBe('unreachable');
    expect(tunnelDown.message).toContain('HTTP 530');
    expect(classifyModelHttpError(502, '').code).toBe('unreachable');
  });

  it('未测通不能保存；修改任何字段后原有测试凭证失效', async () => {
    const input = { provider: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: SECRET_KEY };
    await expect(saveLocalModelConfig(input, '')).rejects.toThrow('测试连接');
    await expect(saveLocalModelConfig(input, '9999999999999.fake')).rejects.toThrow('测试连接');

    const okFetch = vi.fn(async () => new Response(JSON.stringify({ id: 'ok' }), { status: 200 }));
    const tested = await testLocalModelConfig(input, okFetch as unknown as typeof fetch);
    expect(tested.ok).toBe(true);
    if (!tested.ok) throw new Error('expected ok');

    // 改了模型名或密钥就不能用旧凭证保存
    await expect(saveLocalModelConfig({ ...input, model: 'deepseek-reasoner' }, tested.testToken)).rejects.toThrow('测试连接');
    await expect(saveLocalModelConfig({ ...input, apiKey: `${SECRET_KEY}x` }, tested.testToken)).rejects.toThrow('测试连接');

    const saved = await saveLocalModelConfig(input, tested.testToken);
    expect(saved.configured).toBe(true);
    expect(saved.source).toBe('file');
    expect(saved.keyLast4).toBe('9876');
  });

  it('密钥加密落盘且权限 0600，绝不出现在响应、磁盘明文或日志中', async () => {
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const input = { provider: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: SECRET_KEY };
    const failFetch = vi.fn(async () => new Response('invalid api key', { status: 401 }));
    const failed = await testLocalModelConfig(input, failFetch as unknown as typeof fetch);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe('invalid_key');
    expect(failFetch).toHaveBeenCalledTimes(1); // 失败不自动重试

    const okFetch = vi.fn(async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }));
    const tested = await testLocalModelConfig(input, okFetch as unknown as typeof fetch);
    expect(tested.ok).toBe(true);
    if (!tested.ok) throw new Error('expected ok');

    const saved = await saveLocalModelConfig(input, tested.testToken);
    const status = await getLocalModelStatus();
    const rawFile = await readFile(join(dir, 'model-config.json'), 'utf8');
    const fileStat = await stat(join(dir, 'model-config.json'));
    const allLogs = [...outSpy.mock.calls, ...errSpy.mock.calls].map((c) => String(c[0])).join('\n');

    expect(JSON.stringify(tested)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(saved)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(status)).not.toContain(SECRET_KEY);
    expect(rawFile).not.toContain(SECRET_KEY);
    expect(allLogs).not.toContain(SECRET_KEY);
    if (process.platform !== 'win32') expect(fileStat.mode & 0o777).toBe(0o600);
  });

  it('优先级为本机配置 > 环境变量，清除后回退环境变量，均无时拒绝启动且不走平台额度', async () => {
    // 1. 全空：local 模式直接报错，绝不回退 Gateway
    expect(await resolveLocalModel()).toBeNull();
    await expect(
      askJson({ system: 's', user: 'u', name: 't', schema: {}, parse: (v) => v }),
    ).rejects.toThrow(ModelError);

    // 2. 仅有环境变量时读环境变量
    process.env['LLM_BASE_URL'] = 'https://env.example/v1';
    process.env['LLM_API_KEY'] = ENV_KEY;
    process.env['LLM_MODEL'] = 'env-model';
    expect((await resolveLocalModel())?.source).toBe('env');
    expect((await getLocalModelStatus()).keyLast4).toBe('1234');

    // 3. 保存本机配置后优先用本机配置
    const input = { provider: 'openai_compat' as const, baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5', apiKey: SECRET_KEY };
    const okFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    const tested = await testLocalModelConfig(input, okFetch as unknown as typeof fetch);
    if (!tested.ok) throw new Error('expected ok');
    await saveLocalModelConfig(input, tested.testToken);

    const active = await resolveLocalModel();
    expect(active?.source).toBe('file');
    expect(active?.model).toBe('qwen2.5');
    expect(active?.key).toBe(SECRET_KEY);

    // 4. 清除本机配置后回退环境变量
    const afterClear = await clearLocalModelConfig();
    expect(afterClear.source).toBe('env');
    expect((await resolveLocalModel())?.key).toBe(ENV_KEY);
  });

  it('云端与公众号模式禁用本机模型配置入口', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const status = await getLocalModelStatus();
    expect(status.supported).toBe(false);
    expect(await resolveLocalModel()).toBeNull();
    const input = { provider: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: SECRET_KEY };
    await expect(testLocalModelConfig(input)).rejects.toThrow('仅本机版支持');
    await expect(saveLocalModelConfig(input, 'tok')).rejects.toThrow('仅本机版支持');
    await expect(clearLocalModelConfig()).rejects.toThrow('仅本机版支持');
  });
});