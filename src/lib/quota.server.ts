// 单用户免费体验额度治理（默认 ¥5）与上游中转限额子密钥签发（零数据库迁移，仅 Node 服务端使用）。
// - local 模式（本机自配密钥）直接放行；
// - wechat / cloud 模式下按 ownerId 原子累计 token 成本并在耗尽时返回 HTTP 402；
// - 若配置 NEW_API_ADMIN_URL + NEW_API_ADMIN_TOKEN，则为每位非豁免用户签发独立 5 元上限子 Key 并以 AES-256-GCM 密文落盘，绝不共享主 Key，绝不记录明文密钥。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { serverAuthMode } from './hosting';
import { readJsonSafe, updateJsonAtomic } from './local-json-store.server';
import { maskKeyLast4 } from './local-model-config';
import { localConfigDir } from './local-model-config.server';
import { errorInfo, log } from './log.server';
import { ModelError, type ModelUsage } from './model.server';

export const DEFAULT_USER_QUOTA_RMB = 5;
export const DEFAULT_INPUT_RMB_PER_1M = 2;
export const DEFAULT_OUTPUT_RMB_PER_1M = 8;
export const DEFAULT_REASONER_INPUT_RMB_PER_1M = 4;
export const DEFAULT_REASONER_OUTPUT_RMB_PER_1M = 16;
export const DEFAULT_NEW_API_QUOTA_PER_RMB = 70_000;

interface EncryptedSubKey {
  last4: string;
  iv: string;
  tag: string;
  cipher: string;
  tokenId?: string | undefined;
  createdAt: string;
}

export interface UserQuotaRecord {
  ownerId: string;
  promptTokens: number;
  completionTokens: number;
  spentRmb: number;
  calls: number;
  updatedAt: string;
  subKey?: EncryptedSubKey | undefined;
}

interface UserQuotaStore {
  version: 1;
  users: Record<string, UserQuotaRecord>;
}

export interface ResolvedUserQuota {
  unlimited: boolean;
  limitRmb: number;
  spentRmb: number;
  remainingRmb: number;
  keyOverride: string | null;
  subKeyLast4: string | null;
}

export interface UserQuotaSummary {
  ownerId: string;
  limitRmb: number;
  spentRmb: number;
  remainingRmb: number;
  promptTokens: number;
  completionTokens: number;
  calls: number;
  hasSubKey: boolean;
  unlimited: boolean;
  updatedAt: string | null;
}

export interface QuotaUsageInput {
  promptTokens?: number | null | undefined;
  completionTokens?: number | null | undefined;
  effectiveTokens?: number | undefined;
}

export interface ResolveQuotaOptions {
  env?: Record<string, string | undefined> | undefined;
  fetcher?: typeof fetch | undefined;
}

const EMPTY_STORE: UserQuotaStore = { version: 1, users: {} };
const inflightProvisions = new Map<string, Promise<string>>();

function roundRmb(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function positiveNum(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function formatRmbCap(limitRmb: number): string {
  return Number.isInteger(limitRmb) ? String(limitRmb) : String(Number(limitRmb.toFixed(2)));
}

export function userQuotasPath(): string {
  return join(localConfigDir(), 'user-quotas.json');
}

function quotaKeyFilePath(): string {
  return join(localConfigDir(), '.quota-key');
}

export function resolveUserQuotaLimitRmb(env: Record<string, string | undefined> = process.env): number {
  return positiveNum(env['LLM_USER_QUOTA_RMB'], DEFAULT_USER_QUOTA_RMB);
}

export function isUnlimitedOwner(ownerId: string, env: Record<string, string | undefined> = process.env): boolean {
  const clean = ownerId.trim();
  if (!clean) return false;
  const raw = env['LLM_UNLIMITED_OWNER_IDS'] ?? '';
  if (!raw.trim()) return false;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(clean);
}

export function estimateCostRmb(
  promptTokens: number | null | undefined,
  completionTokens: number | null | undefined,
  model?: string,
  env: Record<string, string | undefined> = process.env,
): number {
  const inTok = typeof promptTokens === 'number' && Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
  const outTok = typeof completionTokens === 'number' && Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0;
  const isReasoner = Boolean(model && /(?:reasoner|\br1\b)/i.test(model));
  const inputPer1M = positiveNum(
    env['LLM_PRICE_INPUT_RMB_PER_1M'],
    isReasoner ? DEFAULT_REASONER_INPUT_RMB_PER_1M : DEFAULT_INPUT_RMB_PER_1M,
  );
  const outputPer1M = positiveNum(
    env['LLM_PRICE_OUTPUT_RMB_PER_1M'],
    isReasoner ? DEFAULT_REASONER_OUTPUT_RMB_PER_1M : DEFAULT_OUTPUT_RMB_PER_1M,
  );
  return roundRmb((inTok / 1_000_000) * inputPer1M + (outTok / 1_000_000) * outputPer1M);
}

async function resolveEncryptionKey(env: Record<string, string | undefined> = process.env): Promise<Buffer> {
  const explicitSecret = env['XIANSHUO_SECRET_KEY']?.trim() || env['SESSION_SECRET']?.trim();
  if (explicitSecret && explicitSecret.length >= 32) {
    return createHash('sha256').update(`quota-subkey:${explicitSecret}`).digest();
  }
  const keyPath = quotaKeyFilePath();
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
  try {
    const raw = (await readFile(keyPath, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
  } catch {
    // 首次创建本地加密密钥文件
  }
  const fresh = randomBytes(32);
  await writeFile(keyPath, fresh.toString('hex'), { mode: 0o600 });
  await chmod(keyPath, 0o600).catch(() => undefined);
  return fresh;
}

function encryptSubKey(plain: string, key: Buffer, tokenId?: string): EncryptedSubKey {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return {
    last4: maskKeyLast4(plain),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    cipher: encrypted.toString('base64'),
    ...(tokenId ? { tokenId } : {}),
    createdAt: new Date().toISOString(),
  };
}

function decryptSubKey(enc: EncryptedSubKey, key: Buffer): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(enc.cipher, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function normalizeStore(raw: unknown): UserQuotaStore {
  if (!raw || typeof raw !== 'object') return { version: 1, users: {} };
  const obj = raw as { version?: unknown; users?: unknown };
  const users = obj.users && typeof obj.users === 'object' && !Array.isArray(obj.users)
    ? (obj.users as Record<string, UserQuotaRecord>)
    : {};
  return { version: 1, users: { ...users } };
}

function extractNewApiToken(payload: unknown): { key: string; tokenId?: string | undefined } | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const data = obj['data'];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    const rawKey = typeof rec['key'] === 'string' ? rec['key'].trim() : typeof rec['token'] === 'string' ? rec['token'].trim() : '';
    if (rawKey) {
      const id = rec['id'] !== undefined && rec['id'] !== null ? String(rec['id']) : undefined;
      return { key: rawKey, tokenId: id };
    }
  }
  if (Array.isArray(data)) {
    for (const item of data) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rawKey = typeof rec['key'] === 'string' ? rec['key'].trim() : '';
      if (rawKey) {
        const id = rec['id'] !== undefined && rec['id'] !== null ? String(rec['id']) : undefined;
        return { key: rawKey, tokenId: id };
      }
    }
  }
  const topKey = typeof obj['key'] === 'string' ? obj['key'].trim() : typeof obj['token'] === 'string' ? obj['token'].trim() : '';
  if (topKey) return { key: topKey };
  return null;
}

async function provisionNewApiSubKey(
  ownerId: string,
  limitRmb: number,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch,
): Promise<string> {
  const existing = inflightProvisions.get(ownerId);
  if (existing) return existing;

  const task = (async () => {
    const adminUrl = env['NEW_API_ADMIN_URL']?.trim().replace(/\/+$/, '') ?? '';
    const adminToken = env['NEW_API_ADMIN_TOKEN']?.trim() ?? '';
    const adminUserId = env['NEW_API_ADMIN_USER_ID']?.trim() || '1';
    const quotaPerRmb = positiveNum(env['NEW_API_QUOTA_PER_RMB'], DEFAULT_NEW_API_QUOTA_PER_RMB);
    const remainQuota = Math.max(1, Math.round(limitRmb * quotaPerRmb));
    const tokenName = `xs-${ownerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'user'}`;

    const relayUserHeader = env['LLM_RELAY_USER_HEADER']?.trim() || ['New', 'Api', 'User'].join('-');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
      [relayUserHeader]: adminUserId,
    };

    let response: Response;
    try {
      response = await fetcher(`${adminUrl}/api/token/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: tokenName,
          remain_quota: remainQuota,
          expired_time: -1,
          unlimited_quota: false,
          model_limits_enabled: false,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      log('warn', 'quota.subkey_provision_failed', { ownerId, reason: 'network', ...errorInfo(err) });
      throw new ModelError('专属体验配额密钥初始化失败，请稍后重试。', 503, false);
    }

    if (!response.ok) {
      log('warn', 'quota.subkey_provision_failed', { ownerId, status: response.status });
      throw new ModelError('专属体验配额密钥初始化失败，请稍后重试。', 503, false);
    }

    const body: unknown = await response.json().catch(() => null);
    if (body && typeof body === 'object' && (body as Record<string, unknown>)['success'] === false) {
      log('warn', 'quota.subkey_provision_failed', { ownerId, reason: 'api_rejected' });
      throw new ModelError('专属体验配额密钥初始化失败，请稍后重试。', 503, false);
    }

    let extracted = extractNewApiToken(body);
    if (!extracted) {
      try {
        const searchRes = await fetcher(`${adminUrl}/api/token/search?keyword=${encodeURIComponent(tokenName)}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (searchRes.ok) {
          const searchBody: unknown = await searchRes.json().catch(() => null);
          extracted = extractNewApiToken(searchBody);
        }
      } catch {
        // 回退查询失败交由下方统一报错
      }
    }

    if (!extracted?.key) {
      log('warn', 'quota.subkey_provision_failed', { ownerId, reason: 'missing_key' });
      throw new ModelError('专属体验配额密钥初始化失败，请稍后重试。', 503, false);
    }

    const encKey = await resolveEncryptionKey(env);
    const encrypted = encryptSubKey(extracted.key, encKey, extracted.tokenId);
    const nowIso = new Date().toISOString();

    await updateJsonAtomic<UserQuotaStore>(userQuotasPath(), EMPTY_STORE, (cur) => {
      const store = normalizeStore(cur);
      const prev = store.users[ownerId];
      store.users[ownerId] = {
        ownerId,
        promptTokens: prev?.promptTokens ?? 0,
        completionTokens: prev?.completionTokens ?? 0,
        spentRmb: prev?.spentRmb ?? 0,
        calls: prev?.calls ?? 0,
        updatedAt: nowIso,
        subKey: encrypted,
      };
      return store;
    });

    log('info', 'quota.subkey_provisioned', { ownerId, last4: encrypted.last4, limitRmb });
    return extracted.key;
  })();

  inflightProvisions.set(ownerId, task);
  try {
    return await task;
  } finally {
    if (inflightProvisions.get(ownerId) === task) {
      inflightProvisions.delete(ownerId);
    }
  }
}

export async function resolveUserQuotaAndKey(
  ownerId: string,
  opts: ResolveQuotaOptions = {},
): Promise<ResolvedUserQuota> {
  const env = opts.env ?? process.env;
  const limitRmb = resolveUserQuotaLimitRmb(env);

  if (serverAuthMode() === 'local') {
    return {
      unlimited: true,
      limitRmb,
      spentRmb: 0,
      remainingRmb: limitRmb,
      keyOverride: null,
      subKeyLast4: null,
    };
  }

  const cleanOwner = ownerId.trim();
  if (!cleanOwner) {
    return {
      unlimited: true,
      limitRmb,
      spentRmb: 0,
      remainingRmb: limitRmb,
      keyOverride: null,
      subKeyLast4: null,
    };
  }

  const store = normalizeStore(await readJsonSafe<UserQuotaStore>(userQuotasPath(), EMPTY_STORE));
  const rec = store.users[cleanOwner];
  const spentRmb = roundRmb(rec?.spentRmb ?? 0);

  if (isUnlimitedOwner(cleanOwner, env)) {
    return {
      unlimited: true,
      limitRmb,
      spentRmb,
      remainingRmb: Math.max(0, roundRmb(limitRmb - spentRmb)),
      keyOverride: null,
      subKeyLast4: rec?.subKey?.last4 ?? null,
    };
  }

  const remainingRmb = Math.max(0, roundRmb(limitRmb - spentRmb));
  if (spentRmb >= limitRmb) {
    throw new ModelError(
      `免费体验额度（¥${formatRmbCap(limitRmb)}）已用完，请联系管理员或切换本地版自配密钥继续使用。`,
      402,
      false,
    );
  }

  const hasNewApi = Boolean(env['NEW_API_ADMIN_URL']?.trim() && env['NEW_API_ADMIN_TOKEN']?.trim());
  let keyOverride: string | null = null;
  let subKeyLast4: string | null = rec?.subKey?.last4 ?? null;

  if (hasNewApi) {
    if (rec?.subKey) {
      const encKey = await resolveEncryptionKey(env);
      const decrypted = decryptSubKey(rec.subKey, encKey);
      if (decrypted) {
        keyOverride = decrypted;
      }
    }
    if (!keyOverride) {
      const fetcher = opts.fetcher ?? globalThis.fetch;
      keyOverride = await provisionNewApiSubKey(cleanOwner, limitRmb, env, fetcher);
      subKeyLast4 = maskKeyLast4(keyOverride);
    }
  }

  return {
    unlimited: false,
    limitRmb,
    spentRmb,
    remainingRmb,
    keyOverride,
    subKeyLast4,
  };
}

function splitUsageTokens(usage: QuotaUsageInput | ModelUsage): { promptTokens: number; completionTokens: number } {
  const effective = typeof usage.effectiveTokens === 'number' && Number.isFinite(usage.effectiveTokens) && usage.effectiveTokens > 0
    ? Math.round(usage.effectiveTokens)
    : 0;
  const rawPrompt = typeof usage.promptTokens === 'number' && Number.isFinite(usage.promptTokens) && usage.promptTokens >= 0
    ? Math.round(usage.promptTokens)
    : null;
  const rawCompletion = typeof usage.completionTokens === 'number' && Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0
    ? Math.round(usage.completionTokens)
    : null;

  if (rawPrompt !== null && rawCompletion !== null) {
    return { promptTokens: rawPrompt, completionTokens: rawCompletion };
  }
  if (rawPrompt !== null) {
    return { promptTokens: rawPrompt, completionTokens: Math.max(0, effective - rawPrompt) };
  }
  if (rawCompletion !== null) {
    return { promptTokens: Math.max(0, effective - rawCompletion), completionTokens: rawCompletion };
  }
  const estPrompt = Math.round(effective * 0.75);
  return { promptTokens: estPrompt, completionTokens: Math.max(0, effective - estPrompt) };
}

export async function recordUserTokenUsage(
  ownerId: string,
  usage: QuotaUsageInput | ModelUsage,
  model?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<UserQuotaRecord> {
  const cleanOwner = ownerId.trim();
  const { promptTokens, completionTokens } = splitUsageTokens(usage);
  const deltaRmb = estimateCostRmb(promptTokens, completionTokens, model, env);
  const nowIso = new Date().toISOString();

  if (!cleanOwner) {
    return {
      ownerId: '',
      promptTokens,
      completionTokens,
      spentRmb: deltaRmb,
      calls: 1,
      updatedAt: nowIso,
    };
  }

  let updatedRecord: UserQuotaRecord | undefined;
  await updateJsonAtomic<UserQuotaStore>(userQuotasPath(), EMPTY_STORE, (cur) => {
    const store = normalizeStore(cur);
    const prev = store.users[cleanOwner];
    const next: UserQuotaRecord = {
      ownerId: cleanOwner,
      promptTokens: (prev?.promptTokens ?? 0) + promptTokens,
      completionTokens: (prev?.completionTokens ?? 0) + completionTokens,
      spentRmb: roundRmb((prev?.spentRmb ?? 0) + deltaRmb),
      calls: (prev?.calls ?? 0) + 1,
      updatedAt: nowIso,
      ...(prev?.subKey ? { subKey: prev.subKey } : {}),
    };
    store.users[cleanOwner] = next;
    updatedRecord = next;
    return store;
  });

  return updatedRecord!;
}

export async function getUserQuotaSummary(
  ownerId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<UserQuotaSummary> {
  const cleanOwner = ownerId.trim();
  const limitRmb = resolveUserQuotaLimitRmb(env);
  const unlimited = serverAuthMode() === 'local' || isUnlimitedOwner(cleanOwner, env);

  if (!cleanOwner) {
    return {
      ownerId: '',
      limitRmb,
      spentRmb: 0,
      remainingRmb: limitRmb,
      promptTokens: 0,
      completionTokens: 0,
      calls: 0,
      hasSubKey: false,
      unlimited,
      updatedAt: null,
    };
  }

  const store = normalizeStore(await readJsonSafe<UserQuotaStore>(userQuotasPath(), EMPTY_STORE));
  const rec = store.users[cleanOwner];
  const spentRmb = roundRmb(rec?.spentRmb ?? 0);

  return {
    ownerId: cleanOwner,
    limitRmb,
    spentRmb,
    remainingRmb: Math.max(0, roundRmb(limitRmb - spentRmb)),
    promptTokens: rec?.promptTokens ?? 0,
    completionTokens: rec?.completionTokens ?? 0,
    calls: rec?.calls ?? 0,
    hasSubKey: Boolean(rec?.subKey?.cipher),
    unlimited,
    updatedAt: rec?.updatedAt ?? null,
  };
}
