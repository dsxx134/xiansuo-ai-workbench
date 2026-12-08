import { GatewayError, streamResponse } from '@lovable.dev/ai-gateway';
import { serverAuthMode } from './hosting';
import { classifyModelHttpError } from './local-model-config';
import { validated } from './model-harness';
import { errorInfo, log } from './log.server';

// 所有 AI 调用的唯一出口。配置了自己的模型服务（OpenAI 兼容）就走它，否则走预览里原有的模型。
export class ModelError extends Error {
  constructor(message: string, readonly status: number | null, readonly unknownOutcome: boolean) { super(message); this.name = 'ModelError'; }
}

export type ModelImage = { name: string; dataUrl: string };
export type AskJson<T> = { system: string; user: unknown; name: string; schema: Record<string, unknown>; parse: (v: unknown) => T; onText?: (full: string) => void; images?: ModelImage[] };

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

type ChatMessage = { role: string; content: string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] };
async function chat(cfg: { base: string; key: string; model: string }, messages: ChatMessage[], onText?: (full: string) => void, hasImages = false): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${cfg.base}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({ model: cfg.model, stream: true, temperature: 0.3, response_format: { type: 'json_object' }, messages }),
    });
  } catch (error) { log('error', 'model.unreachable', { model: cfg.model, ...errorInfo(error) }); throw new ModelError('模型服务暂时连不上，已有内容都保留着。', null, true); }
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '');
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
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  let buffer = ''; let text = ''; let finished = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { finished = true; continue; }
      try {
        const chunk = JSON.parse(data) as { choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[] };
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) { text += choice.delta.content; onText?.(text); }
        if (choice?.finish_reason) finished = true;
      } catch { /* 忽略不完整的心跳行 */ }
    }
  }
  if (!finished) throw new ModelError('生成没有完整结束，请稍后刷新查看，不要立刻重复提交。', null, true);
  return text;
}

export async function askJson<T>(o: AskJson<T>): Promise<T> {
  const started = Date.now(); const cfg = await resolveModel(); const model = cfg?.model ?? 'gateway';
  try {
    const out = await run(o, cfg);
    log('info', 'model.ok', { call: o.name, model, ms: Date.now() - started });
    return out;
  } catch (e) {
    log('error', 'model.failed', { call: o.name, model, ms: Date.now() - started, ...errorInfo(e) });
    throw e;
  }
}
async function run<T>(o: AskJson<T>, cfg: { base: string; key: string; model: string } | null): Promise<T> {
  const images = o.images ?? [];
  if (!cfg) {
    const userContent = images.length
      ? [{ type: 'input_text' as const, text: JSON.stringify(o.user) }, ...images.map((im) => ({ type: 'input_image' as const, image_url: im.dataUrl, detail: 'auto' as const }))]
      : JSON.stringify(o.user);
    const stream = await streamResponse({
      model: 'openai/gpt-6-astra',
      input: [{ role: 'system', content: o.system }, { role: 'user', content: userContent }],
      text: { format: { type: 'json_schema', name: o.name, schema: o.schema, strict: true } },
    });
    let text = ''; let completed = false;
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') { text += event.delta; o.onText?.(text); }
      if (event.type === 'response.completed') completed = true;
      if (event.type === 'response.refusal.delta') throw new Error('AI 没有处理这段内容，请调整说明后再试。');
    }
    if (!completed) throw new Error('生成没有完整结束，请稍后刷新查看，不要立刻重复提交。');
    return o.parse(JSON.parse(text));
  }
  const system = `${o.system}\n\n输出格式（必须严格遵守）：只输出一个 JSON 对象，不要输出任何解释、前后缀或代码块标记。所有字段都必须出现，不能多也不能少，结构符合下面的 JSON Schema：\n${JSON.stringify(o.schema)}`;
  const userContent: ChatMessage['content'] = images.length
    ? [{ type: 'text', text: JSON.stringify(o.user) }, ...images.map((im) => ({ type: 'image_url' as const, image_url: { url: im.dataUrl } }))]
    : JSON.stringify(o.user);
  const base: ChatMessage[] = [{ role: 'system', content: system }, { role: 'user', content: userContent }];
  return validated((repair) => chat(cfg, repair
    ? [...base, { role: 'assistant', content: repair.previous }, { role: 'user', content: `上面的输出不符合格式要求：${repair.reason}。请只改正格式问题，内容保持不变，重新输出完整的 JSON 对象。` }]
    : base, o.onText, images.length > 0), o.parse);
}

export { GatewayError };
