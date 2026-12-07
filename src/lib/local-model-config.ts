// 本机版自配模型密钥的纯规则：服务商预设、接口地址校验、密钥末位脱敏与探活报错归类。
// 本机版与开源导出严禁预置机主密钥或私有中转地址；此处仅保留公开官方默认地址。

export type LocalModelProvider = 'deepseek' | 'openai_compat' | 'custom';

export interface ModelPreset {
  id: LocalModelProvider;
  label: string;
  baseUrl: string;
  defaultModel: string;
  hint: string;
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    hint: '填写你自己在 DeepSeek 平台申请的 API Key，仅保存在本机。',
  },
  {
    id: 'openai_compat',
    label: 'OpenAI 兼容接口',
    baseUrl: '',
    defaultModel: '',
    hint: '可填写任意 OpenAI 兼容服务或本机 Ollama（如 http://127.0.0.1:11434/v1）。',
  },
  {
    id: 'custom',
    label: '自定义端点',
    baseUrl: '',
    defaultModel: '',
    hint: '手动填写兼容 /chat/completions 的接口地址、模型名与密钥。',
  },
] as const;

export interface LocalModelInput {
  provider: LocalModelProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface LocalModelStatus {
  supported: boolean;
  configured: boolean;
  source: 'file' | 'env' | 'none';
  provider: LocalModelProvider;
  baseUrl: string;
  model: string;
  keyLast4: string;
  updatedAt: string | null;
  storageNote: string;
}

export type ModelErrorCode =
  | 'unreachable'
  | 'invalid_key'
  | 'insufficient_balance'
  | 'rate_limited'
  | 'model_not_found'
  | 'bad_request'
  | 'unknown';

export type ModelTestResult =
  | { ok: true; latencyMs: number; testToken: string; message: string }
  | { ok: false; code: ModelErrorCode; message: string; status: number | null };

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('请填写模型接口地址（Base URL）。');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('接口地址格式不对，请填写完整的 http:// 或 https:// 地址。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('接口地址仅支持 http:// 或 https://。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('请把密钥填在下方密钥输入框，不要写在接口地址里。');
  }
  return trimmed;
}

export function maskKeyLast4(apiKey: string): string {
  const clean = apiKey.trim();
  return clean.length >= 4 ? clean.slice(-4) : '';
}

export function classifyModelHttpError(status: number, detail: string): { code: ModelErrorCode; message: string } {
  const text = detail.slice(0, 600);
  if (status === 401 || status === 403) {
    return { code: 'invalid_key', message: '密钥无效或没有访问权限，请核对 API Key。' };
  }
  if (status === 402 || /insufficient|balance|quota|credit|billing|欠费|余额不足/i.test(text)) {
    return { code: 'insufficient_balance', message: '账号余额不足或额度已用完，请充值后再试。' };
  }
  if (status === 429) {
    return { code: 'rate_limited', message: '请求频率触发限流，请稍等片刻再试。' };
  }
  if (status === 404 || /model.*not.*found|does not exist|invalid.*model|unknown model/i.test(text)) {
    return { code: 'model_not_found', message: '接口找不到这个模型名，请核对模型名称与接口地址。' };
  }
  if (status === 400 || status === 422) {
    return { code: 'bad_request', message: '模型接口拒绝了这次请求，请核对接口地址与模型名是否正确。' };
  }
  if (status === 530 || /error code:\s*1033|cloudflare tunnel/i.test(text)) {
    return { code: 'unreachable', message: '模型中转服务当前离线（隧道中断，HTTP 530），请先检查中转机器和网络连通后再试。' };
  }
  if (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 529)) {
    return { code: 'unreachable', message: `模型中转服务暂时不可用（HTTP ${status}），请稍后再试或检查中转服务状态。` };
  }
  return { code: 'unknown', message: `模型服务返回异常（HTTP ${status}），请稍后再试。` };
}