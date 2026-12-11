import { GatewayError, streamResponse } from '@lovable.dev/ai-gateway';
import { serverAuthMode } from './hosting';
import { classifyModelHttpError } from './local-model-config';
import { validated } from './model-harness';
import { errorInfo, log } from './log.server';

// 所有 AI 调用的唯一出口。配置了自己的模型服务（OpenAI 兼容）就走它，否则走预览里原有的模型。
export class ModelError extends Error {
  constructor(message: string, readonly status: number | null, readonly unknownOutcome: boolean) { super(message); this.name = 'ModelError'; }
}

export const DEFAULT_LLM_TIMEOUT_MS = 180_000;
export const DEFAULT_LLM_IDLE_TIMEOUT_MS = 90_000;
const IMAGE_ESTIMATED_TOKENS = 1000;

export type ModelImage = { name: string; dataUrl: string };

export type ParsedTokenUsage = {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
};

export type ModelUsage = ParsedTokenUsage & {
  /** 上游未返回 usage 时按字符数估算的总 token 数；全部尝试均由上游返回时为 null */
  estimatedTokens: number | null;
  /** 配额/计量可直接使用的总 token 数（优先实测，缺失时回退字符估算） */
  effectiveTokens: number;
  source: 'usage' | 'estimated';
};

export type ModelCallContext = {
  call: string;
  model: string;
  ownerId?: string;
  estimatedInputTokens: number;
};

export type ModelCallResultInfo = ModelCallContext & {
  ms: number;
  attempts: number;
  usage: ModelUsage;
};

export type ModelCallErrorInfo = ModelCallContext & {
  ms: number;
  error: unknown;
};

export type ModelMeterHook = {
  /** 请求模型前预检（如额度拦截）；抛错将中止本次调用且不发上游请求 */
  beforeCall?: (ctx: ModelCallContext) => void | Promise<void>;
  /** 模型返回有效结果后的计量回调；回调异常只记日志，不覆盖已生成结果 */
  afterCall?: (info: ModelCallResultInfo) => void | Promise<void>;
  /** 模型调用失败后的回调（如释放预占或记录失败） */
  onError?: (info: ModelCallErrorInfo) => void | Promise<void>;
};

export type AskJson<T> = {
  system: string;
  user: unknown;
  name: string;
  schema: Record<string, unknown>;
  parse: (v: unknown) => T;
  onText?: (full: string) => void;
  images?: ModelImage[];
  /** 可选调用归属人，供配额/计量 hook 区分租户 */
  ownerId?: string;
  /** 可选单次计量/预检 hook（与全局注册 hook 串联执行） */
  meter?: ModelMeterHook;
};

let registeredMeterHook: ModelMeterHook | null = null;

/** 注册全局模型调用前后 hook（供配额/计量模块挂载，无需改写 chat）；返回卸载函数。 */
export function registerModelMeterHook(hook: ModelMeterHook | null): () => void {
  registeredMeterHook = hook;
  return () => {
    if (registeredMeterHook === hook) registeredMeterHook = null;
  };
}

function positiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveLlmTimeouts(env: Record<string, string | undefined> = process.env): { totalTimeoutMs: number; idleTimeoutMs: number } {
  return {
    totalTimeoutMs: positiveMs(env['LLM_TIMEOUT_MS'], DEFAULT_LLM_TIMEOUT_MS),
    idleTimeoutMs: positiveMs(env['LLM_IDLE_TIMEOUT_MS'], DEFAULT_LLM_IDLE_TIMEOUT_MS),
  };
}

function nonNegInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

export function parseOpenAiUsage(raw: unknown): ParsedTokenUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const promptTokens = nonNegInt(obj['prompt_tokens'] ?? obj['input_tokens']);
  const completionTokens = nonNegInt(obj['completion_tokens'] ?? obj['output_tokens']);
  let totalTokens = nonNegInt(obj['total_tokens']);
  if (totalTokens === null && promptTokens !== null && completionTokens !== null) {
    totalTokens = promptTokens + completionTokens;
  }
  if (promptTokens === null && completionTokens === null && totalTokens === null) return null;
  return { promptTokens, completionTokens, totalTokens };
}

/** 安全的字符数估算 token 兜底（中文/全角约 1.5 字/token，ASCII 约 4 字符/token）。 */
export function estimateTokensFromChars(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) nonAscii++;
  }
  const ascii = text.length - nonAscii;
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 1.5));
}

type ChatMessage = { role: string; content: string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] };

export function estimateMessagesTokens(messages: Pick<ChatMessage, 'content'>[]): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += estimateTokensFromChars(msg.content);
    } else {
      for (const part of msg.content) {
        if (part.type === 'text') total += estimateTokensFromChars(part.text);
        else total += IMAGE_ESTIMATED_TOKENS;
      }
    }
  }
  return total;
}

export function summarizeUsage(attempts: { parsed: ParsedTokenUsage | null; estimated: number }[]): ModelUsage {
  if (!attempts.length) {
    return { promptTokens: null, completionTokens: null, totalTokens: null, estimatedTokens: 0, effectiveTokens: 0, source: 'estimated' };
  }
  let promptSum = 0;
  let hasPrompt = false;
  let completionSum = 0;
  let hasCompletion = false;
  let totalSum = 0;
  let allHaveTotal = true;
  let fallbackSum = 0;

  for (const a of attempts) {
    if (a.parsed?.promptTokens != null) { promptSum += a.parsed.promptTokens; hasPrompt = true; }
    if (a.parsed?.completionTokens != null) { completionSum += a.parsed.completionTokens; hasCompletion = true; }
    if (a.parsed?.totalTokens != null) {
      totalSum += a.parsed.totalTokens;
      fallbackSum += a.parsed.totalTokens;
    } else {
      allHaveTotal = false;
      fallbackSum += a.estimated;
    }
  }

  if (allHaveTotal) {
    return {
      promptTokens: hasPrompt ? promptSum : null,
      completionTokens: hasCompletion ? completionSum : null,
      totalTokens: totalSum,
      estimatedTokens: null,
      effectiveTokens: totalSum,
      source: 'usage',
    };
  }
  return {
    promptTokens: hasPrompt ? promptSum : null,
    completionTokens: hasCompletion ? completionSum : null,
    totalTokens: null,
    estimatedTokens: fallbackSum,
    effectiveTokens: fallbackSum,
    source: 'estimated',
  };
}

function formatDurationLabel(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<T> {
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', handleAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', handleAbort); reject(err); },
    );
  });
}

async function resolveModel(): Promise<{ base: string; key: string; model: string } | null> {
  if (serverAuthMode() === 'local') {
    const { resolveLocalModel } = await import('./local-model-config.server');
    const local = await resolveLocalModel();
    if (!local) throw new ModelError('还没配置自己的模型密钥，请先前往「设置 → 模型」填写并测试通过。', 400, false);
    return { base: local.base, key: local.key, model: local.model };
  }
  const base = process.env['LLM_BASE_URL']; const key = process.env['LLM_API_KEY']; const model = process.env['LLM_MODEL'];
  if (base && key && model) return { base: base.replace(/\/$/, ''), key, model };
  // 公众号登录方式只用机主自己的模型：配置不全就停住，不悄悄换成别的模型。只有云端账号方式才走平台网关。
  if (serverAuthMode() !== 'cloud') { log('error', 'model.unconfigured', {}); throw new ModelError('自己的模型还没配置好（接口地址、密钥、模型名要三项齐全），这一步先停住，没有改用别的模型。', 400, false); }
  return null;
}

type ChatResult = { text: string; usage: ParsedTokenUsage | null; estimatedTokens: number };

async function chat(cfg: { base: string; key: string; model: string }, messages: ChatMessage[], onText?: (full: string) => void, hasImages = false): Promise<ChatResult> {
  const { totalTimeoutMs, idleTimeoutMs } = resolveLlmTimeouts();
  const controller = new AbortController();
  let abortReason: 'total' | 'idle' | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTimers = () => {
    if (totalTimer !== undefined) { clearTimeout(totalTimer); totalTimer = undefined; }
    if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
  };

  totalTimer = setTimeout(() => {
    if (!abortReason) abortReason = 'total';
    controller.abort(new Error(`model total timeout (${totalTimeoutMs}ms)`));
  }, totalTimeoutMs);

  const inputEstimate = estimateMessagesTokens(messages);

  try {
    let response: Response;
    try {
      response = await raceAbort(
        fetch(`${cfg.base}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
          body: JSON.stringify({ model: cfg.model, stream: true, temperature: 0.3, response_format: { type: 'json_object' }, messages }),
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch (error) {
      if (abortReason === 'total') {
        log('error', 'model.timeout', { model: cfg.model, kind: 'total', phase: 'connect', timeoutMs: totalTimeoutMs });
        throw new ModelError(`模型响应超过 ${formatDurationLabel(totalTimeoutMs)}未完成，已自动中止，已有内容都保留着。请稍后查看或重试。`, null, true);
      }
      log('error', 'model.unreachable', { model: cfg.model, ...errorInfo(error) });
      throw new ModelError('模型服务暂时连不上，已有内容都保留着。', null, true);
    }

    if (!response.ok || !response.body) {
      const detail = await raceAbort(response.text(), controller.signal).catch(() => '');
      if (abortReason === 'total') {
        log('error', 'model.timeout', { model: cfg.model, kind: 'total', phase: 'error_body', timeoutMs: totalTimeoutMs });
        throw new ModelError(`模型响应超过 ${formatDurationLabel(totalTimeoutMs)}未完成，已自动中止，已有内容都保留着。请稍后查看或重试。`, null, true);
      }
      log('error', 'model.http_error', { model: cfg.model, status: response.status, detail: detail.slice(0, 300) });
      if (hasImages && (response.status === 400 || response.status === 422) && /image|vision|multimodal|content|array|unknown variant/i.test(detail)) {
        throw new ModelError('当前配置的模型暂不支持直接看图，请把图里的关键信息写成文字补充，或更换支持识图的模型接口。', response.status, false);
      }
      if (
        response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429 ||
        response.status === 502 || response.status === 503 || response.status === 504 ||
        (response.status >= 520 && response.status <= 530)
      ) {
        throw new ModelError(classifyModelHttpError(response.status, detail).message, response.status, false);
      }
      throw new ModelError('模型服务这次没有完成，已有内容都保留着。', response.status, false);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let finished = false;
    let doneSentinel = false;
    let reportedUsage: ParsedTokenUsage | null = null;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { finished = true; doneSentinel = true; return; }
      try {
        const chunk = JSON.parse(data) as {
          choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
          usage?: unknown;
        };
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) { text += choice.delta.content; onText?.(text); }
        if (choice?.finish_reason) finished = true;
        if (chunk.usage !== undefined && chunk.usage !== null) {
          const parsed = parseOpenAiUsage(chunk.usage);
          if (parsed) reportedUsage = parsed;
        }
      } catch { /* 忽略不完整的心跳行 */ }
    };

    try {
      for (;;) {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!abortReason) abortReason = 'idle';
          controller.abort(new Error(`model idle timeout (${idleTimeoutMs}ms)`));
        }, idleTimeoutMs);

        const { value, done } = await raceAbort(reader.read(), controller.signal, () => {
          void reader.cancel().catch(() => {});
        });

        if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          processLine(line);
          if (doneSentinel) break;
        }
        if (doneSentinel) {
          void reader.cancel().catch(() => {});
          break;
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail && !doneSentinel) processLine(tail);
    } catch (error) {
      if (abortReason === 'idle') {
        log('error', 'model.timeout', { model: cfg.model, kind: 'idle', phase: 'stream', timeoutMs: idleTimeoutMs, receivedChars: text.length });
        throw new ModelError(`模型流式输出超过 ${formatDurationLabel(idleTimeoutMs)}无新内容，已自动中止，已有内容都保留着。请稍后查看或重试。`, null, true);
      }
      if (abortReason === 'total') {
        log('error', 'model.timeout', { model: cfg.model, kind: 'total', phase: 'stream', timeoutMs: totalTimeoutMs, receivedChars: text.length });
        throw new ModelError(`模型响应超过 ${formatDurationLabel(totalTimeoutMs)}未完成，已自动中止，已有内容都保留着。请稍后查看或重试。`, null, true);
      }
      log('error', 'model.stream_error', { model: cfg.model, receivedChars: text.length, ...errorInfo(error) });
      throw new ModelError('生成过程意外中断，请稍后刷新查看，不要立刻重复提交。', null, true);
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    if (!finished) throw new ModelError('生成没有完整结束，请稍后刷新查看，不要立刻重复提交。', null, true);
    return { text, usage: reportedUsage, estimatedTokens: inputEstimate + estimateTokensFromChars(text) };
  } finally {
    clearTimers();
  }
}

async function runHooksBefore(hooks: (ModelMeterHook | null | undefined)[], ctx: ModelCallContext): Promise<void> {
  for (const h of hooks) {
    if (h?.beforeCall) await h.beforeCall(ctx);
  }
}

async function runHooksSafe<T>(hooks: (ModelMeterHook | null | undefined)[], pick: (h: ModelMeterHook) => ((arg: T) => void | Promise<void>) | undefined, arg: T, call: string, model: string): Promise<void> {
  for (const h of hooks) {
    const fn = h ? pick(h) : undefined;
    if (!fn) continue;
    try { await fn(arg); } catch (e) { log('warn', 'model.meter_error', { call, model, ...errorInfo(e) }); }
  }
}

export async function askJson<T>(o: AskJson<T>): Promise<T> {
  const started = Date.now();
  let cfg = await resolveModel();
  const model = cfg?.model ?? 'gateway';
  const images = o.images ?? [];
  const userText = JSON.stringify(o.user) ?? 'null';
  const estimatedInputTokens = estimateTokensFromChars(o.system) + estimateTokensFromChars(userText) + images.length * IMAGE_ESTIMATED_TOKENS;
  const ctx: ModelCallContext = {
    call: o.name,
    model,
    ...(o.ownerId ? { ownerId: o.ownerId } : {}),
    estimatedInputTokens,
  };
  const hooks = [registeredMeterHook, o.meter];
  const quotaScopedOwner = o.ownerId && serverAuthMode() !== 'local' ? o.ownerId : null;

  try {
    await runHooksBefore(hooks, ctx);
    if (quotaScopedOwner) {
      const { resolveUserQuotaAndKey } = await import('./quota.server');
      const quota = await resolveUserQuotaAndKey(quotaScopedOwner);
      if (cfg && quota.keyOverride) {
        cfg = { ...cfg, key: quota.keyOverride };
      }
    }
  } catch (e) {
    log('warn', 'model.blocked', { call: o.name, model, ms: Date.now() - started, ...errorInfo(e) });
    throw e;
  }

  try {
    const { value, usage, attempts } = await run(o, cfg, userText);
    const ms = Date.now() - started;
    log('info', 'model.ok', {
      call: o.name,
      model,
      ms,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      estimatedTokens: usage.estimatedTokens,
    });
    if (quotaScopedOwner) {
      try {
        const { recordUserTokenUsage } = await import('./quota.server');
        await recordUserTokenUsage(quotaScopedOwner, usage, model);
      } catch (quotaErr) {
        log('warn', 'model.quota_record_error', { call: o.name, model, ...errorInfo(quotaErr) });
      }
    }
    await runHooksSafe(hooks, (h) => h.afterCall, { ...ctx, ms, attempts, usage }, o.name, model);
    return value;
  } catch (e) {
    const ms = Date.now() - started;
    log('error', 'model.failed', { call: o.name, model, ms, ...errorInfo(e) });
    await runHooksSafe(hooks, (h) => h.onError, { ...ctx, ms, error: e }, o.name, model);
    throw e;
  }
}

async function run<T>(o: AskJson<T>, cfg: { base: string; key: string; model: string } | null, userText: string): Promise<{ value: T; usage: ModelUsage; attempts: number }> {
  const images = o.images ?? [];
  if (!cfg) {
    const userContent = images.length
      ? [{ type: 'input_text' as const, text: userText }, ...images.map((im) => ({ type: 'input_image' as const, image_url: im.dataUrl, detail: 'auto' as const }))]
      : userText;
    const stream = await streamResponse({
      model: 'openai/gpt-6-astra',
      input: [{ role: 'system', content: o.system }, { role: 'user', content: userContent }],
      text: { format: { type: 'json_schema', name: o.name, schema: o.schema, strict: true } },
    });
    let text = ''; let completed = false; let parsedUsage: ParsedTokenUsage | null = null;
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') { text += event.delta; o.onText?.(text); }
      if (event.type === 'response.completed') {
        completed = true;
        const rawUsage = (event as { response?: { usage?: unknown } }).response?.usage;
        parsedUsage = parseOpenAiUsage(rawUsage);
      }
      if (event.type === 'response.refusal.delta') throw new Error('AI 没有处理这段内容，请调整说明后再试。');
    }
    if (!completed) throw new Error('生成没有完整结束，请稍后刷新查看，不要立刻重复提交。');
    const estimated = estimateTokensFromChars(o.system) + estimateTokensFromChars(userText) + images.length * IMAGE_ESTIMATED_TOKENS + estimateTokensFromChars(text);
    return {
      value: o.parse(JSON.parse(text)),
      usage: summarizeUsage([{ parsed: parsedUsage, estimated }]),
      attempts: 1,
    };
  }
  const system = `${o.system}\n\n输出格式（必须严格遵守）：只输出一个 JSON 对象，不要输出任何解释、前后缀或代码块标记。所有字段都必须出现，不能多也不能少，结构符合下面的 JSON Schema：\n${JSON.stringify(o.schema)}`;
  const userContent: ChatMessage['content'] = images.length
    ? [{ type: 'text', text: userText }, ...images.map((im) => ({ type: 'image_url' as const, image_url: { url: im.dataUrl } }))]
    : userText;
  const base: ChatMessage[] = [{ role: 'system', content: system }, { role: 'user', content: userContent }];
  const attemptUsages: { parsed: ParsedTokenUsage | null; estimated: number }[] = [];
  const value = await validated(async (repair) => {
    const res = await chat(cfg, repair
      ? [...base, { role: 'assistant', content: repair.previous }, { role: 'user', content: `上面的输出不符合格式要求：${repair.reason}。请只改正格式问题，内容保持不变，重新输出完整的 JSON 对象。` }]
      : base, o.onText, images.length > 0);
    attemptUsages.push({ parsed: res.usage, estimated: res.estimatedTokens });
    return res.text;
  }, o.parse);
  return {
    value,
    usage: summarizeUsage(attemptUsages),
    attempts: attemptUsages.length,
  };
}

export { GatewayError };
