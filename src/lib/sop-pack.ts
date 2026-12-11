// 可移植企业与账号分发 SOP 包（xiansuo-sop-pack v1）纯规则深模块（零数据库迁移，浏览器与服务端通用）。
//
// 核心约束：
// 1. 零 Node 原生依赖：内置纯 TypeScript FIPS 180-4 SHA-256，可在浏览器与服务端同步计算一致校验和与水印哈希。
// 2. 完整性校验：checksum 覆盖规范排序 JSON 载荷（含可选 watermark），任何内容或水印篡改都会被 verifySopPack 拒绝。
// 3. 隐私安全水印：watermarkSopPack 仅写入 sha256(accountId).slice(0, 12)，绝不落盘原始账号 ID / 手机号 / 微信号，
//    为 C 端账号关联明文分发（方案 A）与 B 端企业交付包提供无 PII 溯源能力。
// 4. 先试跑再固化红线：planSopPackImport 永远将导入的 SOP 规划为 status: 'trial'，绝不预置固化，且碰撞时绝不静默覆盖。
import { z } from 'zod';
import { normalizeSteps, stepSchema, type WorkflowStep } from './workbench-engine';

export const SOP_PACK_FORMAT = 'xiansuo-sop-pack' as const;
export const SOP_PACK_VERSION = 1 as const;

// ── 纯 TypeScript 同步 SHA-256（FIPS 180-4，浏览器 / Node 通用）──

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  // 64-bit big-endian bit length
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0: number = SHA256_INIT[0];
  let h1: number = SHA256_INIT[1];
  let h2: number = SHA256_INIT[2];
  let h3: number = SHA256_INIT[3];
  let h4: number = SHA256_INIT[4];
  let h5: number = SHA256_INIT[5];
  let h6: number = SHA256_INIT[6];
  let h7: number = SHA256_INIT[7];

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

// ── 规范化 JSON 序列化（按字典序递归排序键，过滤 undefined）──

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

// ── Zod 契约定义 ──

export const sopPackWatermarkSchema = z.object({
  accountHash: z.string().regex(/^[0-9a-f]{12,64}$/, '账号水印哈希格式无效'),
  issuedAt: z.string().min(1).max(40),
  licenseNote: z.string().trim().min(1).max(300),
});
export type SopPackWatermark = z.infer<typeof sopPackWatermarkSchema>;

export const sopPackSkillSchema = z.object({
  slug: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(300).default(''),
  content: z.string().min(1).max(256 * 1024),
});
export type SopPackSkill = z.infer<typeof sopPackSkillSchema>;

export const sopPackPlaybookSchema = z.object({
  slug: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  purpose: z.string().max(500).default(''),
  changeNote: z.string().max(300).default(''),
  steps: z.array(stepSchema).min(1).max(20),
});
export type SopPackPlaybook = z.infer<typeof sopPackPlaybookSchema>;

export const sopPackConnectorHintSchema = z.object({
  connectorId: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(120),
  required: z.boolean().default(false),
  purpose: z.string().max(300).default(''),
  scopes: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
});
export type SopPackConnectorHint = z.infer<typeof sopPackConnectorHintSchema>;

export const sopPackPayloadSchema = z.object({
  format: z.literal(SOP_PACK_FORMAT),
  version: z.literal(SOP_PACK_VERSION),
  packId: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(600).default(''),
  publisher: z.string().trim().min(1).max(120),
  watermark: sopPackWatermarkSchema.optional(),
  skills: z.array(sopPackSkillSchema).max(50).default([]),
  playbooks: z.array(sopPackPlaybookSchema).max(30).default([]),
  connectorHints: z.array(sopPackConnectorHintSchema).max(20).default([]),
});
export type SopPackPayload = z.infer<typeof sopPackPayloadSchema>;

export const sopPackSchema = sopPackPayloadSchema.extend({
  checksum: z.string().regex(/^[0-9a-f]{64}$/, 'SHA-256 校验和格式无效'),
});
export type SopPack = z.infer<typeof sopPackSchema>;

export type BuildSopPackInput = {
  packId: string;
  title: string;
  description?: string | undefined;
  publisher: string;
  watermark?: SopPackWatermark | undefined;
  skills?: readonly z.input<typeof sopPackSkillSchema>[] | undefined;
  playbooks?: readonly z.input<typeof sopPackPlaybookSchema>[] | undefined;
  connectorHints?: readonly z.input<typeof sopPackConnectorHintSchema>[] | undefined;
};

function sanitizePortableSteps(steps: WorkflowStep[]): WorkflowStep[] {
  // 可移植 SOP 包绝不携带本机设备执行器绑定，并统一经过引擎 normalizeSteps 规范化。
  return normalizeSteps(steps).map((step) => {
    const clean: WorkflowStep = { ...step };
    delete clean.executor;
    return clean;
  });
}

export function computeSopPackChecksum(payload: SopPackPayload): string {
  return sha256Hex(canonicalJson(payload));
}

/**
 * 构建带规范载荷与确定性 SHA-256 完整性校验和的 SOP 包。
 */
export function buildSopPack(input: BuildSopPackInput): SopPack {
  const parsed = sopPackPayloadSchema.parse({
    format: SOP_PACK_FORMAT,
    version: SOP_PACK_VERSION,
    packId: input.packId,
    title: input.title,
    description: input.description ?? '',
    publisher: input.publisher,
    ...(input.watermark ? { watermark: input.watermark } : {}),
    skills: input.skills ?? [],
    playbooks: input.playbooks ?? [],
    connectorHints: input.connectorHints ?? [],
  });

  const normalizedPlaybooks: SopPackPlaybook[] = parsed.playbooks.map((pb) => ({
    ...pb,
    steps: sanitizePortableSteps(pb.steps),
  }));

  const payload: SopPackPayload = {
    ...parsed,
    playbooks: normalizedPlaybooks,
  };

  return {
    ...payload,
    checksum: computeSopPackChecksum(payload),
  };
}

export type VerifySopPackResult =
  | { ok: true; pack: SopPack }
  | {
      ok: false;
      code: 'invalid_json' | 'invalid_schema' | 'invalid_steps' | 'checksum_mismatch';
      error: string;
      expectedChecksum?: string | undefined;
      actualChecksum?: string | undefined;
    };

/**
 * 解析并校验 SOP 包（Zod 结构 + 步骤完整性 + SHA-256 校验和防篡改）。
 */
export function verifySopPack(raw: unknown): VerifySopPackResult {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { ok: false, code: 'invalid_json', error: 'SOP 包不是合法的 JSON 格式' };
    }
  }

  const parsed = sopPackSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: 'invalid_schema',
      error: `SOP 包结构校验失败：${first?.path.join('.') || 'root'} ${first?.message ?? ''}`.trim(),
    };
  }

  const { checksum, ...payload } = parsed.data;
  try {
    for (const pb of payload.playbooks) {
      normalizeSteps(pb.steps);
    }
  } catch (err) {
    return {
      ok: false,
      code: 'invalid_steps',
      error: err instanceof Error ? err.message : 'SOP 步骤结构不合法',
    };
  }

  const expectedChecksum = computeSopPackChecksum(payload);
  if (expectedChecksum !== checksum) {
    return {
      ok: false,
      code: 'checksum_mismatch',
      error: 'SOP 包校验和不一致，内容或水印可能已被篡改',
      expectedChecksum,
      actualChecksum: checksum,
    };
  }

  return { ok: true, pack: parsed.data };
}

/**
 * 为已校验的 SOP 包附加无 PII 的账号哈希水印（`sha256(accountId).slice(0, 12)`）并重算校验和。
 * 支撑 C 端账号关联明文分发（方案 A）与 B 端企业交付溯源，绝不把原始账号 ID 写入包内。
 */
export function watermarkSopPack(
  pack: SopPack,
  accountId: string,
  licenseNote: string,
  opts: { issuedAt?: string | undefined } = {},
): SopPack {
  const verified = verifySopPack(pack);
  if (!verified.ok) {
    throw new Error(`无法为无效或被篡改的 SOP 包加水印：${verified.error}`);
  }
  const cleanAccount = accountId.trim();
  const cleanNote = licenseNote.trim();
  if (!cleanAccount) {
    throw new Error('accountId 不能为空');
  }
  if (!cleanNote) {
    throw new Error('licenseNote 不能为空');
  }

  const accountHash = sha256Hex(cleanAccount).slice(0, 12);
  const issuedAt = (opts.issuedAt?.trim() || new Date().toISOString()).slice(0, 40);
  const { checksum: _old, ...rest } = verified.pack;
  const payload: SopPackPayload = {
    ...rest,
    watermark: {
      accountHash,
      issuedAt,
      licenseNote: cleanNote.slice(0, 300),
    },
  };
  return {
    ...payload,
    checksum: computeSopPackChecksum(payload),
  };
}

// ── 无碰撞导入演练（Dry-Run Import Planner）──

export interface ExistingPackSkill {
  id: string;
  name: string;
  content?: string | undefined;
}

export interface ExistingPackPlaybook {
  id: string;
  title: string;
  status?: 'trial' | 'fixed' | undefined;
  steps?: readonly Pick<WorkflowStep, 'id' | 'title' | 'kind'>[] | undefined;
}

export interface ExistingWorkspaceForPack {
  skills: readonly ExistingPackSkill[];
  playbooks: readonly ExistingPackPlaybook[];
}

export interface PlannedSkillCreate {
  slug: string;
  name: string;
  description: string;
  content: string;
}

export interface PlannedSkillSkip {
  slug: string;
  name: string;
  existingId: string;
  reason: 'already_exists';
}

export interface PlannedPlaybookCreate {
  slug: string;
  title: string;
  purpose: string;
  changeNote: string;
  /** 硬不变量：导入的 SOP 永远为试跑中，必须经本人真实跑通后才可固化 */
  status: 'trial';
  steps: WorkflowStep[];
}

export interface PlannedPlaybookSkip {
  slug: string;
  title: string;
  existingId: string;
  reason: 'identical_playbook';
}

export interface SopPackImportConflict {
  entity: 'skill' | 'playbook';
  slug: string;
  name: string;
  existingId: string;
  reason: 'same_name_different_content' | 'title_collision';
  detail: string;
}

export interface SopPackImportPlan {
  packId: string;
  title: string;
  watermark: SopPackWatermark | null;
  skillsToCreate: PlannedSkillCreate[];
  skillsToSkip: PlannedSkillSkip[];
  playbooksToCreate: PlannedPlaybookCreate[];
  playbooksToSkip: PlannedPlaybookSkip[];
  conflicts: SopPackImportConflict[];
  connectorHints: SopPackConnectorHint[];
}

const normalizeName = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

function stepShapeKey(steps: readonly Pick<WorkflowStep, 'title' | 'kind'>[]): string {
  return steps.map((s) => `${normalizeName(s.title)}::${s.kind}`).join('|');
}

/**
 * 规划 SOP 包导入演练（不执行任何写入）：
 * - 先校验包完整性（拒绝损坏或被篡改的包）；
 * - Skill 按规范化名称去重：内容一致（或目标未提供正文）跳过，内容不同归入 conflicts，绝不静默覆盖；
 * - Playbook 按规范化标题去重：步骤形状完全一致跳过，同名不同步归入 conflicts，新导入一律强制 status: 'trial'。
 */
export function planSopPackImport(
  pack: SopPack,
  existing: ExistingWorkspaceForPack,
): SopPackImportPlan {
  const verified = verifySopPack(pack);
  if (!verified.ok) {
    throw new Error(`拒绝规划无效 SOP 包导入：${verified.error}`);
  }
  const safePack = verified.pack;

  const existingSkillsByName = new Map<string, ExistingPackSkill>();
  for (const s of existing.skills) {
    const key = normalizeName(s.name);
    if (key && !existingSkillsByName.has(key)) {
      existingSkillsByName.set(key, s);
    }
  }

  const existingPlaybooksByTitle = new Map<string, ExistingPackPlaybook>();
  for (const p of existing.playbooks) {
    const key = normalizeName(p.title);
    if (key && !existingPlaybooksByTitle.has(key)) {
      existingPlaybooksByTitle.set(key, p);
    }
  }

  const skillsToCreate: PlannedSkillCreate[] = [];
  const skillsToSkip: PlannedSkillSkip[] = [];
  const playbooksToCreate: PlannedPlaybookCreate[] = [];
  const playbooksToSkip: PlannedPlaybookSkip[] = [];
  const conflicts: SopPackImportConflict[] = [];

  const seenSkillNames = new Set<string>();
  for (const skill of safePack.skills) {
    const key = normalizeName(skill.name);
    if (seenSkillNames.has(key)) continue;
    seenSkillNames.add(key);

    const match = existingSkillsByName.get(key);
    if (!match) {
      skillsToCreate.push({
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        content: skill.content,
      });
      continue;
    }

    if (match.content !== undefined && match.content.trim() !== skill.content.trim()) {
      conflicts.push({
        entity: 'skill',
        slug: skill.slug,
        name: skill.name,
        existingId: match.id,
        reason: 'same_name_different_content',
        detail: `已有同名 Skill「${match.name}」但正文不同，请确认改名导入或手动比对后更新`,
      });
    } else {
      skillsToSkip.push({
        slug: skill.slug,
        name: skill.name,
        existingId: match.id,
        reason: 'already_exists',
      });
    }
  }

  const seenPlaybookTitles = new Set<string>();
  for (const pb of safePack.playbooks) {
    const key = normalizeName(pb.title);
    if (seenPlaybookTitles.has(key)) continue;
    seenPlaybookTitles.add(key);

    const cleanSteps = sanitizePortableSteps(pb.steps);
    const match = existingPlaybooksByTitle.get(key);
    if (!match) {
      playbooksToCreate.push({
        slug: pb.slug,
        title: pb.title,
        purpose: pb.purpose,
        changeNote: pb.changeNote || `从 SOP 包「${safePack.title}」导入（试跑版）`,
        status: 'trial',
        steps: cleanSteps,
      });
      continue;
    }

    if (match.steps && stepShapeKey(match.steps) === stepShapeKey(cleanSteps)) {
      playbooksToSkip.push({
        slug: pb.slug,
        title: pb.title,
        existingId: match.id,
        reason: 'identical_playbook',
      });
    } else {
      conflicts.push({
        entity: 'playbook',
        slug: pb.slug,
        name: pb.title,
        existingId: match.id,
        reason: 'title_collision',
        detail: `已有同名 SOP「${match.title}」且步骤不同，为避免覆盖现有版本，请手动选择另存为新版或改名导入`,
      });
    }
  }

  return {
    packId: safePack.packId,
    title: safePack.title,
    watermark: safePack.watermark ?? null,
    skillsToCreate,
    skillsToSkip,
    playbooksToCreate,
    playbooksToSkip,
    conflicts,
    connectorHints: [...safePack.connectorHints],
  };
}
