// 本机版专属模型密钥存储与探活：仅在 AUTH_MODE=local 生效，云端与公众号模式绝不读取本机文件。
// 优先级：本机已保存配置 > 环境变量 LLM_*；未测试通过不可保存；任何返回值与日志绝不包含明文密钥。
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { serverAuthMode } from './hosting';
import {
  classifyModelHttpError,
  maskKeyLast4,
  normalizeBaseUrl,
  type LocalModelInput,
  type LocalModelProvider,
  type LocalModelStatus,
  type ModelTestResult,
} from './local-model-config';
import { log } from './log.server';

interface StoredRecord {
  version: 1;
  provider: LocalModelProvider;
  baseUrl: string;
  model: string;
  keyLast4: string;
  keyIv: string;
  keyTag: string;
  keyCipher: string;
  updatedAt: string;
}

export interface ResolvedModel {
  base: string;
  key: string;
  model: string;
  source: 'file' | 'env';
}

const TOKEN_TTL_MS = 10 * 60 * 1000;
let ephemeralTokenSecret: Buffer | undefined;

function tokenSecret(): Buffer {
  const fromEnv = process.env['XIANSHUO_SECRET_KEY'];
  if (fromEnv && fromEnv.length >= 32) return createHash('sha256').update(`token:${fromEnv}`).digest();
  ephemeralTokenSecret ??= randomBytes(32);
  return ephemeralTokenSecret;
}

export function localConfigDir(): string {
  const explicit = process.env['XIANSHUO_DATA_DIR']?.trim();
  if (explicit) return explicit;
  const base = process.env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config');
  return join(base, 'xiansuo-workbench');
}

function configPath(): string {
  return join(localConfigDir(), 'model-config.json');
}

function keyFilePath(): string {
  return join(localConfigDir(), '.model-key');
}

async function encryptionKey(): Promise<{ key: Buffer; note: string }> {
  const envKey = process.env['XIANSHUO_SECRET_KEY']?.trim();
  if (envKey && envKey.length >= 32) {
    return {
      key: createHash('sha256').update(`keychain:${envKey}`).digest(),
      note: '系统钥匙串加密 · 仅存本机',
    };
  }
  const path = keyFilePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const raw = (await readFile(path, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return { key: Buffer.from(raw, 'hex'), note: '本机加密文件（0600）· 仅存本机' };
    }
  } catch { /* 首次创建 */ }
  const fresh = randomBytes(32);
  await writeFile(path, fresh.toString('hex'), { mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
  return { key: fresh, note: '本机加密文件（0600）· 仅存本机' };
}

function encryptSecret(plain: string, key: Buffer): { iv: string; tag: string; cipher: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), cipher: encrypted.toString('base64') };
}

function decryptSecret(record: StoredRecord, key: Buffer): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.keyIv, 'base64'));
    decipher.setAuthTag(Buffer.from(record.keyTag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(record.keyCipher, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function fingerprint(input: { provider: LocalModelProvider; baseUrl: string; model: string; apiKey: string }): string {
  return createHash('sha256')
    .update(`${input.provider}\0${input.baseUrl}\0${input.model}\0${input.apiKey}`)
    .digest('hex');
}

function signTestToken(fp: string, now = Date.now()): string {
  const exp = now + TOKEN_TTL_MS;
  const payload = `${fp}.${exp}`;
  const sig = createHmac('sha256', tokenSecret()).update(payload).digest('base64url');
  return `${exp}.${sig}`;
}

export function verifyTestToken(fp: string, token: string, now = Date.now()): boolean {
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || exp < now || !sig) return false;
  const expected = createHmac('sha256', tokenSecret()).update(`${fp}.${exp}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertLocalMode(): void {
  if (serverAuthMode() !== 'local') throw new Error('仅本机版支持在工作台内配置模型。');
}

function validateInput(raw: LocalModelInput): { provider: LocalModelProvider; baseUrl: string; model: string; apiKey: string } {
  const baseUrl = normalizeBaseUrl(raw.baseUrl);
  const model = raw.model.trim();
  const apiKey = raw.apiKey.trim();
  if (!model) throw new Error('请填写模型名称。');
  if (!apiKey) throw new Error('请填写 API Key。');
  return { provider: raw.provider, baseUrl, model, apiKey };
}

async function readStored(): Promise<{ record: StoredRecord; apiKey: string; storageNote: string } | null> {
  try {
    const raw = await readFile(configPath(), 'utf8');
    const record = JSON.parse(raw) as StoredRecord;
    if (record.version !== 1 || !record.baseUrl || !record.model || !record.keyCipher) return null;
    const { key, note } = await encryptionKey();
    const apiKey = decryptSecret(record, key);
    if (!apiKey) return null;
    return { record, apiKey, storageNote: note };
  } catch {
    return null;
  }
}

export async function resolveLocalModel(): Promise<ResolvedModel | null> {
  if (serverAuthMode() !== 'local') return null;
  const stored = await readStored();
  if (stored) {
    return { base: stored.record.baseUrl, key: stored.apiKey, model: stored.record.model, source: 'file' };
  }
  const base = process.env['LLM_BASE_URL']?.trim();
  const key = process.env['LLM_API_KEY']?.trim();
  const model = process.env['LLM_MODEL']?.trim();
  if (base && key && model) return { base: base.replace(/\/+$/, ''), key, model, source: 'env' };
  return null;
}

export async function getLocalModelStatus(): Promise<LocalModelStatus> {
  if (serverAuthMode() !== 'local') {
    return { supported: false, configured: true, source: 'env', provider: 'custom', baseUrl: '', model: '', keyLast4: '', updatedAt: null, storageNote: '' };
  }
  const stored = await readStored();
  if (stored) {
    return {
      supported: true,
      configured: true,
      source: 'file',
      provider: stored.record.provider,
      baseUrl: stored.record.baseUrl,
      model: stored.record.model,
      keyLast4: stored.record.keyLast4,
      updatedAt: stored.record.updatedAt,
      storageNote: stored.storageNote,
    };
  }
  const base = process.env['LLM_BASE_URL']?.trim() ?? '';
  const key = process.env['LLM_API_KEY']?.trim() ?? '';
  const model = process.env['LLM_MODEL']?.trim() ?? '';
  if (base && key && model) {
    return {
      supported: true,
      configured: true,
      source: 'env',
      provider: base.includes('deepseek.com') ? 'deepseek' : 'openai_compat',
      baseUrl: base.replace(/\/+$/, ''),
      model,
      keyLast4: maskKeyLast4(key),
      updatedAt: null,
      storageNote: '来自本机环境变量（可在此保存覆盖）',
    };
  }
  const note = process.env['XIANSHUO_SECRET_KEY']?.trim() ? '系统钥匙串加密 · 仅存本机' : '本机加密文件（0600）· 仅存本机';
  return { supported: true, configured: false, source: 'none', provider: 'deepseek', baseUrl: '', model: '', keyLast4: '', updatedAt: null, storageNote: note };
}

export async function testLocalModelConfig(raw: LocalModelInput, fetcher: typeof fetch = fetch): Promise<ModelTestResult> {
  assertLocalMode();
  const input = validateInput(raw);
  const started = Date.now();
  let response: Response;
  try {
    response = await fetcher(`${input.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${input.apiKey}` },
      body: JSON.stringify({ model: input.model, stream: false, max_tokens: 4, temperature: 0, messages: [{ role: 'user', content: 'ping' }] }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    log('warn', 'local_model.test_failed', { provider: input.provider, model: input.model, code: 'unreachable' });
    return { ok: false, code: 'unreachable', message: '连不上这个接口地址，请检查网址、网络或代理设置。', status: null };
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const classified = classifyModelHttpError(response.status, detail);
    log('warn', 'local_model.test_failed', { provider: input.provider, model: input.model, status: response.status, code: classified.code });
    return { ok: false, code: classified.code, message: classified.message, status: response.status };
  }
  const latencyMs = Date.now() - started;
  const testToken = signTestToken(fingerprint(input));
  log('info', 'local_model.test_ok', { provider: input.provider, model: input.model, ms: latencyMs });
  return { ok: true, latencyMs, testToken, message: `连接成功（${latencyMs}ms），可以保存配置。` };
}

export async function saveLocalModelConfig(raw: LocalModelInput, testToken: string): Promise<LocalModelStatus> {
  assertLocalMode();
  const input = validateInput(raw);
  if (!testToken || !verifyTestToken(fingerprint(input), testToken)) {
    throw new Error('请先点击「测试连接」并通过后再保存。');
  }
  const { key, note } = await encryptionKey();
  const enc = encryptSecret(input.apiKey, key);
  const record: StoredRecord = {
    version: 1,
    provider: input.provider,
    baseUrl: input.baseUrl,
    model: input.model,
    keyLast4: maskKeyLast4(input.apiKey),
    keyIv: enc.iv,
    keyTag: enc.tag,
    keyCipher: enc.cipher,
    updatedAt: new Date().toISOString(),
  };
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
  log('info', 'local_model.saved', { provider: input.provider, model: input.model });
  return {
    supported: true,
    configured: true,
    source: 'file',
    provider: record.provider,
    baseUrl: record.baseUrl,
    model: record.model,
    keyLast4: record.keyLast4,
    updatedAt: record.updatedAt,
    storageNote: note,
  };
}

export async function clearLocalModelConfig(): Promise<LocalModelStatus> {
  assertLocalMode();
  await rm(configPath(), { force: true });
  log('info', 'local_model.cleared', {});
  return getLocalModelStatus();
}