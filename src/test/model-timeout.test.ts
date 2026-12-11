import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  askJson,
  DEFAULT_LLM_IDLE_TIMEOUT_MS,
  DEFAULT_LLM_TIMEOUT_MS,
  estimateTokensFromChars,
  ModelError,
  parseOpenAiUsage,
  registerModelMeterHook,
  resolveLlmTimeouts,
  summarizeUsage,
  type ModelCallErrorInfo,
  type ModelCallResultInfo,
} from '@/lib/model.server';

const encoder = new TextEncoder();

function sseResponse(lines: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function parseLoggedEvents(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const call of spy.mock.calls) {
    const raw = String(call[0] ?? '');
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && 'event' in parsed) events.push(parsed);
    } catch { /* ignore non-json console output */ }
  }
  return events;
}

describe('模型超时、流式空闲看门狗、Token 用量解析与计量 Hook', () => {
  const origEnv = { ...process.env };
  let unregisterHook: (() => void) | null = null;

  beforeEach(() => {
    process.env['AUTH_MODE'] = 'wechat';
    process.env['LLM_BASE_URL'] = 'https://mock-llm.example/v1';
    process.env['LLM_API_KEY'] = 'sk-test-key-0000';
    process.env['LLM_MODEL'] = 'deepseek-chat';
    delete process.env['LLM_TIMEOUT_MS'];
    delete process.env['LLM_IDLE_TIMEOUT_MS'];
  });

  afterEach(() => {
    unregisterHook?.();
    unregisterHook = null;
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    vi.restoreAllMocks();
  });

  it('纯函数：超时配置解析、OpenAI usage 解析、字符估算与汇总', () => {
    expect(resolveLlmTimeouts({})).toEqual({
      totalTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
      idleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    });
    expect(resolveLlmTimeouts({ LLM_TIMEOUT_MS: '45000', LLM_IDLE_TIMEOUT_MS: '15000' })).toEqual({
      totalTimeoutMs: 45_000,
      idleTimeoutMs: 15_000,
    });
    expect(resolveLlmTimeouts({ LLM_TIMEOUT_MS: '-5', LLM_IDLE_TIMEOUT_MS: 'NaN' })).toEqual({
      totalTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
      idleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    });

    expect(parseOpenAiUsage({ prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 })).toEqual({
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
    });
    expect(parseOpenAiUsage({ prompt_tokens: 80, completion_tokens: 20 })).toEqual({
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
    });
    expect(parseOpenAiUsage({ input_tokens: 30, output_tokens: 12 })).toEqual({
      promptTokens: 30,
      completionTokens: 12,
      totalTokens: 42,
    });
    expect(parseOpenAiUsage(null)).toBeNull();
    expect(parseOpenAiUsage({})).toBeNull();

    expect(estimateTokensFromChars('')).toBe(0);
    expect(estimateTokensFromChars('hello world')).toBe(3);
    expect(estimateTokensFromChars('你好世界')).toBe(3);

    expect(summarizeUsage([{ parsed: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }, estimated: 999 }])).toEqual({
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      estimatedTokens: null,
      effectiveTokens: 150,
      source: 'usage',
    });
    expect(summarizeUsage([{ parsed: null, estimated: 240 }])).toEqual({
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      estimatedTokens: 240,
      effectiveTokens: 240,
      source: 'estimated',
    });
    expect(summarizeUsage([
      { parsed: { promptTokens: 100, completionTokens: 20, totalTokens: 120 }, estimated: 110 },
      { parsed: { promptTokens: 150, completionTokens: 30, totalTokens: 180 }, estimated: 160 },
    ])).toEqual({
      promptTokens: 250,
      completionTokens: 50,
      totalTokens: 300,
      estimatedTokens: null,
      effectiveTokens: 300,
      source: 'usage',
    });
  });

  it('上游连接挂起超过 LLM_TIMEOUT_MS 时通过 AbortController 中止并抛出 unknownOutcome=true 的 ModelError', async () => {
    process.env['LLM_TIMEOUT_MS'] = '70';
    process.env['LLM_IDLE_TIMEOUT_MS'] = '5000';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let capturedSignal: AbortSignal | undefined;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
      });
    });

    let caught: unknown;
    try {
      await askJson({
        name: 'test_connect_timeout',
        system: '输出 JSON',
        user: { q: 'hi' },
        schema: { type: 'object' },
        parse: (v) => v,
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ModelError);
    expect((caught as ModelError).status).toBeNull();
    expect((caught as ModelError).unknownOutcome).toBe(true);
    expect(capturedSignal?.aborted).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const events = parseLoggedEvents(errSpy);
    expect(events.some((e) => e['event'] === 'model.timeout' && e['kind'] === 'total' && e['phase'] === 'connect')).toBe(true);
  });

  it('流式读取中途卡住超过 LLM_IDLE_TIMEOUT_MS 时空闲看门狗中止并取消流（不自动重试）', async () => {
    process.env['LLM_TIMEOUT_MS'] = '5000';
    process.env['LLM_IDLE_TIMEOUT_MS'] = '70';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let streamCancelled = false;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"{\\"partial\\":"}}]}\n\n'));
          // 故意不继续发送也不关闭，模拟上游中转半开挂死
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    let caught: unknown;
    try {
      await askJson({
        name: 'test_idle_timeout',
        system: '输出 JSON',
        user: { q: 'hello' },
        schema: { type: 'object' },
        parse: (v) => v,
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ModelError);
    expect((caught as ModelError).status).toBeNull();
    expect((caught as ModelError).unknownOutcome).toBe(true);
    expect((caught as ModelError).message).toContain('无新内容');
    expect(streamCancelled).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const events = parseLoggedEvents(errSpy);
    expect(events.some((e) => e['event'] === 'model.timeout' && e['kind'] === 'idle' && e['phase'] === 'stream')).toBe(true);
  });

  it('流式持续慢速滴流但总耗时超过 LLM_TIMEOUT_MS 时由总超时兜底中止', async () => {
    process.env['LLM_TIMEOUT_MS'] = '110';
    process.env['LLM_IDLE_TIMEOUT_MS'] = '5000';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let timer: ReturnType<typeof setInterval> | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
            } catch { /* closed */ }
          }, 25);
        },
        cancel() {
          if (timer) clearInterval(timer);
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    let caught: unknown;
    try {
      await askJson({
        name: 'test_total_stream_timeout',
        system: '输出 JSON',
        user: { q: 'trickle' },
        schema: { type: 'object' },
        parse: (v) => v,
      });
    } catch (e) {
      caught = e;
    } finally {
      if (timer) clearInterval(timer);
    }

    expect(caught).toBeInstanceOf(ModelError);
    expect((caught as ModelError).status).toBeNull();
    expect((caught as ModelError).unknownOutcome).toBe(true);
    const events = parseLoggedEvents(errSpy);
    expect(events.some((e) => e['event'] === 'model.timeout' && e['kind'] === 'total' && e['phase'] === 'stream')).toBe(true);
  });

  it('解析 SSE usage 并写入 model.ok 日志（无 prompt/正文泄露），且收到 [DONE] 后即刻完成', async () => {
    process.env['LLM_TIMEOUT_MS'] = '5000';
    process.env['LLM_IDLE_TIMEOUT_MS'] = '120';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secretPromptText = '绝密提示词_NEVER_LOG_PROMPT_8848';
    const secretUserText = '绝密客户原话_NEVER_LOG_USER_9959';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"{\\"answer\\":\\"秘密回复_NEVER_LOG_OUT\\"}"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165}}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          // 故意不 close，验证收到 [DONE] 即可正常退出不会误触发空闲超时
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    const out = await askJson({
      name: 'test_with_usage',
      system: secretPromptText,
      user: { content: secretUserText },
      schema: { type: 'object' },
      parse: (v) => v as { answer: string },
    });

    expect(out).toEqual({ answer: '秘密回复_NEVER_LOG_OUT' });

    const allLogs = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(allLogs).not.toContain(secretPromptText);
    expect(allLogs).not.toContain(secretUserText);
    expect(allLogs).not.toContain('秘密回复_NEVER_LOG_OUT');

    const okEvent = parseLoggedEvents(logSpy).find((e) => e['event'] === 'model.ok');
    expect(okEvent).toMatchObject({
      call: 'test_with_usage',
      model: 'deepseek-chat',
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
      estimatedTokens: null,
    });
    expect(typeof okEvent?.['ms']).toBe('number');
  });

  it('上游未返回 usage 时自动计算字符估算 estimatedTokens 并写入 model.ok 日志', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"summary\\":\\"一段测试摘要\\"}"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]));

    const out = await askJson({
      name: 'test_without_usage',
      system: '请输出结构化结果',
      user: { topic: '一周工作复盘' },
      schema: { type: 'object' },
      parse: (v) => v as { ok: boolean; summary: string },
    });

    expect(out).toEqual({ ok: true, summary: '一段测试摘要' });

    const okEvent = parseLoggedEvents(logSpy).find((e) => e['event'] === 'model.ok');
    expect(okEvent).toMatchObject({
      call: 'test_without_usage',
      model: 'deepseek-chat',
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    });
    expect(typeof okEvent?.['estimatedTokens']).toBe('number');
    expect(okEvent?.['estimatedTokens'] as number).toBeGreaterThan(0);
  });

  it('计量 Hook 支持前置配额拦截、成功后计量回调（异常不破坏结果）以及失败回调', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // 1. 前置拦截：beforeCall 抛错后不发出任何 HTTP 请求
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    unregisterHook = registerModelMeterHook({
      beforeCall: () => {
        throw new ModelError('本月 AI 额度已用完', 402, false);
      },
    });
    await expect(askJson({
      name: 'quota_blocked',
      ownerId: 'owner-1',
      system: 's',
      user: { a: 1 },
      schema: { type: 'object' },
      parse: (v) => v,
    })).rejects.toThrow('本月 AI 额度已用完');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(parseLoggedEvents(warnSpy).some((e) => e['event'] === 'model.blocked')).toBe(true);
    unregisterHook();
    unregisterHook = null;

    // 2. 成功后计量回调拿到 usage & ownerId，且回调内部异常不影响主结果返回
    const metered: ModelCallResultInfo[] = [];
    const errors: ModelCallErrorInfo[] = [];
    fetchSpy.mockImplementationOnce(async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"{\\"v\\":1}"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":10,"total_tokens":60}}\n\n',
      'data: [DONE]\n\n',
    ]));

    unregisterHook = registerModelMeterHook({
      afterCall: (info) => {
        metered.push(info);
        throw new Error('metering db temporary glitch');
      },
      onError: (info) => {
        errors.push(info);
      },
    });

    const res = await askJson({
      name: 'quota_metered',
      ownerId: 'owner-2',
      system: 's',
      user: { a: 2 },
      schema: { type: 'object' },
      parse: (v) => v as { v: number },
    });

    expect(res).toEqual({ v: 1 });
    expect(metered).toHaveLength(1);
    expect(metered[0]).toMatchObject({
      call: 'quota_metered',
      model: 'deepseek-chat',
      ownerId: 'owner-2',
      attempts: 1,
      usage: {
        promptTokens: 50,
        completionTokens: 10,
        totalTokens: 60,
        estimatedTokens: null,
        effectiveTokens: 60,
        source: 'usage',
      },
    });
    expect(parseLoggedEvents(warnSpy).some((e) => e['event'] === 'model.meter_error')).toBe(true);

    // 3. 模型失败时触发 onError
    fetchSpy.mockImplementationOnce(async () => new Response('upstream bad gateway', { status: 502 }));
    await expect(askJson({
      name: 'quota_failed',
      ownerId: 'owner-2',
      system: 's',
      user: { a: 3 },
      schema: { type: 'object' },
      parse: (v) => v,
    })).rejects.toBeInstanceOf(ModelError);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.call).toBe('quota_failed');
    expect(errors[0]?.ownerId).toBe('owner-2');
    expect(errors[0]?.error).toBeInstanceOf(ModelError);
    expect(errSpy).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalled();
  });
});
