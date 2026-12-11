// 出站 LLM / Bridge 客户姓名脱敏与还原（纯函数模块，浏览器与服务端通用）。
// 开启出站隐私模式时，先用 alias 或自动编号（客户A/B/C…）替换真实客户姓名，
// 模型返回后再按 replacements 单趟还原，避免长短前缀互相覆盖或二次替换错位。

export interface ClientMaterialLike {
  id?: string | undefined;
  kind?: string | undefined;
  title?: string | undefined;
  content?: string | undefined;
  real_name?: string | null | undefined;
  alias?: string | null | undefined;
}

export interface PiiReplacement {
  realName: string;
  alias: string;
}

export interface MaskClientOptions {
  /** 可选待脱敏的组合正文；省略时由脱敏后的 materials 标题与正文拼接生成 maskedText */
  text?: string | undefined;
  /** 是否启用出站脱敏，默认 true；false 时原样透传并返回空 replacements */
  enabled?: boolean | undefined;
  /** 触发脱敏的最小真实姓名长度，默认 2（避免误伤单字） */
  minNameLength?: number | undefined;
  /** 额外补充的客户姓名映射 */
  extraNames?: readonly { realName: string; alias?: string | undefined }[] | undefined;
}

export interface MaskClientResult<T extends ClientMaterialLike = ClientMaterialLike> {
  maskedText: string;
  maskedMaterials: T[];
  replacements: PiiReplacement[];
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function autoAliasAt(index: number): string {
  return index < LETTERS.length ? `客户${LETTERS[index]}` : `客户${index + 1}`;
}

function nextUnusedAlias(used: Set<string>, startCursor: { value: number }): string {
  for (;;) {
    const candidate = autoAliasAt(startCursor.value);
    startCursor.value += 1;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function replaceSinglePass(text: string, pairs: readonly (readonly [string, string])[]): string {
  if (!text || pairs.length === 0) return text;
  const map = new Map<string, string>();
  const keys: string[] = [];
  for (const [from, to] of pairs) {
    if (!from || map.has(from)) continue;
    map.set(from, to);
    keys.push(from);
  }
  if (keys.length === 0) return text;
  keys.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(keys.map(escapeRegExp).join('|'), 'g');
  return text.replace(pattern, (matched) => map.get(matched) ?? matched);
}

export function buildClientNameReplacements(
  materials: readonly ClientMaterialLike[],
  opts: Pick<MaskClientOptions, 'minNameLength' | 'extraNames'> = {},
): PiiReplacement[] {
  const minLen = typeof opts.minNameLength === 'number' && opts.minNameLength >= 1 ? Math.floor(opts.minNameLength) : 2;
  const candidates: { realName: string; preferredAlias: string }[] = [];
  const seenReal = new Set<string>();

  const pushCandidate = (rawReal: string | null | undefined, rawAlias: string | null | undefined) => {
    const realName = String(rawReal ?? '').trim();
    if (realName.length < minLen || seenReal.has(realName)) return;
    seenReal.add(realName);
    const preferredAlias = String(rawAlias ?? '').trim();
    candidates.push({ realName, preferredAlias });
  };

  for (const m of materials) {
    if (m.kind && m.kind !== 'client') continue;
    pushCandidate(m.real_name, m.alias);
  }
  if (opts.extraNames) {
    for (const extra of opts.extraNames) {
      pushCandidate(extra.realName, extra.alias);
    }
  }

  // 先占位所有明确填写的唯一别名，确保自动分配的 客户A/B/C 不与手工别名碰撞
  const usedAliases = new Set<string>();
  const assigned = new Map<string, string>();
  for (const c of candidates) {
    if (c.preferredAlias && c.preferredAlias !== c.realName && !usedAliases.has(c.preferredAlias)) {
      usedAliases.add(c.preferredAlias);
      assigned.set(c.realName, c.preferredAlias);
    }
  }

  const cursor = { value: 0 };
  const replacements: PiiReplacement[] = [];
  for (const c of candidates) {
    const alias = assigned.get(c.realName) ?? nextUnusedAlias(usedAliases, cursor);
    replacements.push({ realName: c.realName, alias });
  }
  return replacements;
}

function joinMaterialBlocks(materials: readonly ClientMaterialLike[]): string {
  return materials
    .map((m) => {
      const parts = [m.title?.trim(), m.content?.trim()].filter(Boolean);
      return parts.join('\n');
    })
    .filter(Boolean)
    .join('\n\n');
}

export function maskClientMaterialsForLlm<T extends ClientMaterialLike>(
  materials: readonly T[],
  opts: MaskClientOptions = {},
): MaskClientResult<T> {
  if (opts.enabled === false) {
    const cloned = materials.map((m) => ({ ...m }));
    return {
      maskedText: opts.text !== undefined ? opts.text : joinMaterialBlocks(cloned),
      maskedMaterials: cloned,
      replacements: [],
    };
  }

  const replacements = buildClientNameReplacements(materials, opts);
  const forwardPairs = replacements.map((r) => [r.realName, r.alias] as const);
  const aliasByReal = new Map(replacements.map((r) => [r.realName, r.alias]));

  const maskedMaterials = materials.map((m) => {
    const next: T = { ...m };
    if (typeof next.title === 'string') {
      next.title = replaceSinglePass(next.title, forwardPairs);
    }
    if (typeof next.content === 'string') {
      next.content = replaceSinglePass(next.content, forwardPairs);
    }
    if ((!next.kind || next.kind === 'client') && typeof next.real_name === 'string') {
      const trimmedReal = next.real_name.trim();
      const mapped = aliasByReal.get(trimmedReal);
      if (mapped) {
        next.real_name = mapped;
        next.alias = mapped;
      }
    }
    return next;
  });

  const maskedText = opts.text !== undefined
    ? replaceSinglePass(opts.text, forwardPairs)
    : joinMaterialBlocks(maskedMaterials);

  return {
    maskedText,
    maskedMaterials,
    replacements,
  };
}

export function unmaskClientNames(text: string, replacements: readonly PiiReplacement[]): string {
  if (!text || replacements.length === 0) return text;
  const reversePairs = replacements.map((r) => [r.alias, r.realName] as const);
  return replaceSinglePass(text, reversePairs);
}
