// 知识库治理纯规则（零 I/O）：
// 1. 主题归一化（识别同名与异名的新旧演进版本链）
// 2. 文档角色分层（L0 官方真源 / 历史会议纪要 / 每日草稿 / 测试示例 / 短摘要）
// 3. 平行重复目录与根目录游离文件识别
// 4. 冲突检查的伪冲突过滤（历史纪要不与 L0 真源互殴，测试示例不参与主冲突与主检索）
import { parseExternalSource } from './connectors/connector';
import { PRESET_CATEGORIES, UNSORTED, cleanCategory } from './knowledge';

export type DocRole =
  | 'l0_truth'
  | 'historical_minutes'
  | 'daily_draft'
  | 'test_sample'
  | 'summary_note'
  | 'general';

export const DOC_ROLE_LABEL: Record<DocRole, string> = {
  l0_truth: 'L0 真源',
  historical_minutes: '历史会议纪要',
  daily_draft: '日更草稿',
  test_sample: '测试/示例',
  summary_note: '短摘要',
  general: '常规资料',
};

export interface GovDoc {
  id: string;
  title: string;
  category: string;
  source?: string | null;
  path?: string | null;
  content?: string | null;
  chars?: number | null;
  updatedAt?: string | null;
  kind?: string | null;
  taskId?: string | null;
}

const EXT_RE = /\.(md|markdown|txt|docx|doc|pdf|pptx|xlsx|csv|json|html|htm)$/i;
const VERSION_NOISE_RE =
  /(?:[-_\s（(【\[]*(?:v\d+(?:\.\d+)?|ver\d+|最新定稿|最新终稿|最新版|最新|最终定稿|最终版|终稿|定稿|官方真源|官方版|官方|真源|标准版|正式版|汇总版|合集|更新版|迭代版|修订版|修改版|精简版|完整版|完整讲课稿|讲课稿|口播稿|初稿|草稿|备份|副本|copy|final|draft|new|old|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}月\d{1,2}[日号]?|\d{1,2}\.\d{1,2}|第[一二三四五六七八九十\d]+版|\(\d+\)|（\d+）)[）)\]】\s]*)+/gi;

export function normalizeTopicKey(title: string, path = ''): string {
  const base = (title || path.split('/').pop() || '')
    .replace(EXT_RE, '')
    .replace(VERSION_NOISE_RE, '')
    .replace(/[\s\-_·—–|/\\:：,，.。()（）【】[\]「」《》"'!?！？]+/g, '')
    .toLowerCase();
  return base;
}

export function classifyDocRole(doc: Pick<GovDoc, 'title' | 'category' | 'source' | 'path' | 'content'>): DocRole {
  const title = (doc.title ?? '').trim();
  const cat = cleanCategory(doc.category ?? '');
  const source = (doc.source ?? '').trim();
  const path = (doc.path ?? '').trim();
  const hay = `${cat} ${title} ${path}`;

  if (/(演示示例|山野茶事|测试文档|测试数据|测试样本|示例资料|demo)/i.test(hay)) {
    return 'test_sample';
  }
  if (/(真源|总课表|官方|最终定稿|标准口径|\bL0\b)/i.test(`${cat} ${title}`)) {
    return 'l0_truth';
  }
  const parsedSource = parseExternalSource(source);
  if (
    parsedSource?.kind === 'feishu_minute' ||
    parsedSource?.kind === 'tmeet_record' ||
    parsedSource?.kind === 'tmeet_minute' ||
    /^(tmeet:|feishu:minutes?:|feishu:vc:)/i.test(source) ||
    /(会议纪要|腾讯会议|飞书妙记|录音转写|讨论纪要|复盘纪要|圆桌记录)/.test(`${cat} ${title}`)
  ) {
    return 'historical_minutes';
  }
  if (/(每日素材|日更草稿|选题草稿|临时草稿)/.test(`${cat} ${title}`)) {
    return 'daily_draft';
  }
  const len = (doc.content ?? '').trim().length;
  if (len > 0 && len < 450 && /(摘要|汇总|总结|QA|同步记录|快记|备忘)/i.test(title)) {
    return 'summary_note';
  }
  return 'general';
}

export function isTestSampleDoc(doc: Pick<GovDoc, 'title' | 'category' | 'source' | 'path' | 'content'>): boolean {
  return classifyDocRole(doc) === 'test_sample';
}

export function shouldSkipRoleConflict(
  a: Pick<GovDoc, 'title' | 'category' | 'source' | 'path' | 'content'>,
  b: Pick<GovDoc, 'title' | 'category' | 'source' | 'path' | 'content'>,
): boolean {
  const ra = classifyDocRole(a);
  const rb = classifyDocRole(b);
  if (ra === 'test_sample' || rb === 'test_sample') return true;
  if (ra === 'daily_draft' || rb === 'daily_draft') return true;
  if ((ra === 'historical_minutes' && rb === 'l0_truth') || (rb === 'historical_minutes' && ra === 'l0_truth')) {
    return true;
  }
  if (ra === 'historical_minutes' && rb === 'historical_minutes') {
    return true;
  }
  return false;
}

export interface VersionChain {
  topicKey: string;
  canonical: { id: string; title: string; category: string; role: DocRole; updatedAt: string; chars: number };
  superseded: { id: string; title: string; category: string; role: DocRole; updatedAt: string; chars: number; reason: string }[];
}

function versionRank(doc: GovDoc): number {
  const role = classifyDocRole(doc);
  let score = 0;
  if (role === 'l0_truth') score += 1000;
  if (/(最新|定稿|终稿|最终|官方|完整)/.test(doc.title)) score += 200;
  if (/(旧|初稿|草稿|备份|副本|v1\b|精简)/i.test(doc.title)) score -= 120;
  const vMatch = doc.title.match(/v(\d+)/i);
  if (vMatch?.[1]) score += Number(vMatch[1]) * 30;
  return score;
}

export function detectVersionChains(docs: readonly GovDoc[]): VersionChain[] {
  const groups = new Map<string, GovDoc[]>();
  for (const d of docs) {
    if (classifyDocRole(d) === 'test_sample') continue;
    const key = normalizeTopicKey(d.title, d.path ?? '');
    if (key.length < 4) continue;
    const list = groups.get(key) ?? [];
    list.push(d);
    groups.set(key, list);
  }

  const chains: VersionChain[] = [];
  for (const [topicKey, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => {
      const rankDiff = versionRank(b) - versionRank(a);
      if (rankDiff !== 0) return rankDiff;
      const ta = Date.parse(a.updatedAt ?? '') || 0;
      const tb = Date.parse(b.updatedAt ?? '') || 0;
      if (tb !== ta) return tb - ta;
      return (b.chars ?? b.content?.length ?? 0) - (a.chars ?? a.content?.length ?? 0);
    });
    const head = sorted[0]!;
    const headRole = classifyDocRole(head);
    chains.push({
      topicKey,
      canonical: {
        id: head.id,
        title: head.title,
        category: cleanCategory(head.category),
        role: headRole,
        updatedAt: head.updatedAt ?? '',
        chars: head.chars ?? head.content?.length ?? 0,
      },
      superseded: sorted.slice(1).map((d) => ({
        id: d.id,
        title: d.title,
        category: cleanCategory(d.category),
        role: classifyDocRole(d),
        updatedAt: d.updatedAt ?? '',
        chars: d.chars ?? d.content?.length ?? 0,
        reason:
          cleanCategory(d.category) !== cleanCategory(head.category)
            ? `跨目录同名/演进旧稿（真源在「${cleanCategory(head.category) || UNSORTED}」）`
            : `同主题演进旧稿（已被「${head.title}」替代）`,
      })),
    });
  }

  return chains.sort((a, b) => b.superseded.length - a.superseded.length);
}

export interface ParallelFolderPair {
  primary: string;
  duplicate: string;
  reason: string;
  duplicateFileCount: number;
}

export interface FolderAnomalies {
  parallelFolders: ParallelFolderPair[];
  rootStrays: { id: string; title: string }[];
  emptyFolders?: string[] | undefined;
}

const FOLDER_CONTAINER_SUFFIX_RE =
  /(?:文件夹|目录|合集|汇总|资料库|资料夹|资料|文档库|文档|内容|记录|集合|清单|大全|库|夹|集|类)+$/;

function charBigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i += 1) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

// 高精度判断同级目录末级名是否真语义近重复：
// 避免仅因共享 2 字业务前缀/后缀（如「直播逐字稿」vs「直播备课」vs「直播氛围组话术」）产生组合爆炸误报。
export function areNearDuplicateSiblingLeaves(la: string, lb: string): boolean {
  if (!la || !lb || la === lb) return false;
  const coreA = la.replace(FOLDER_CONTAINER_SUFFIX_RE, '');
  const coreB = lb.replace(FOLDER_CONTAINER_SUFFIX_RE, '');
  if (coreA.length >= 2 && coreA === coreB) return true;

  const minLen = Math.min(la.length, lb.length);
  const maxLen = Math.max(la.length, lb.length);
  if (minLen >= 3 && (la.includes(lb) || lb.includes(la)) && minLen / maxLen >= 0.65) {
    return true;
  }

  if (la.length >= 4 && lb.length >= 4) {
    const ba = charBigrams(la);
    const bb = charBigrams(lb);
    if (ba.size > 0 && bb.size > 0) {
      let shared = 0;
      for (const g of ba) if (bb.has(g)) shared += 1;
      const dice = (2 * shared) / (ba.size + bb.size);
      if (dice >= 0.65) return true;
    }
  }
  return false;
}

export function detectFolderAnomalies(docs: readonly GovDoc[], extraFolders: readonly string[] = []): FolderAnomalies {
  const rootStrays = docs
    .filter((d) => {
      const cat = cleanCategory(d.category);
      return (!cat || cat === UNSORTED) && classifyDocRole(d) !== 'test_sample';
    })
    .map((d) => ({ id: d.id, title: d.title }));

  const folderDocs = new Map<string, GovDoc[]>();
  for (const f of extraFolders) {
    const clean = cleanCategory(f);
    if (clean && clean !== UNSORTED) folderDocs.set(clean, []);
  }
  for (const d of docs) {
    if (classifyDocRole(d) === 'test_sample') continue;
    const cat = cleanCategory(d.category);
    if (!cat || cat === UNSORTED) continue;
    const list = folderDocs.get(cat) ?? [];
    list.push(d);
    folderDocs.set(cat, list);
  }

  const allFolders = [...folderDocs.keys()];
  const pairs: ParallelFolderPair[] = [];
  const seenPairs = new Set<string>();

  const leafOf = (p: string) => p.split('/').pop() ?? p;
  const normLeaf = (p: string) => leafOf(p).replace(/[\s与和及、·\-_]+/g, '').toLowerCase();

  for (let i = 0; i < allFolders.length; i += 1) {
    for (let j = i + 1; j < allFolders.length; j += 1) {
      const fa = allFolders[i]!;
      const fb = allFolders[j]!;
      if (fa.startsWith(`${fb}/`) || fb.startsWith(`${fa}/`)) continue;
      const docsA = folderDocs.get(fa) ?? [];
      const docsB = folderDocs.get(fb) ?? [];
      const topicsA = new Set(docsA.map((d) => normalizeTopicKey(d.title)).filter((k) => k.length >= 4));
      const topicsB = new Set(docsB.map((d) => normalizeTopicKey(d.title)).filter((k) => k.length >= 4));
      const sharedTopics = [...topicsA].filter((k) => topicsB.has(k));

      const la = normLeaf(fa);
      const lb = normLeaf(fb);
      const parentA = fa.split('/').slice(0, -1).join('/');
      const parentB = fb.split('/').slice(0, -1).join('/');
      const sameLeaf = la.length >= 2 && la === lb;
      const siblingOverlap = parentA === parentB && areNearDuplicateSiblingLeaves(la, lb);

      let reason = '';
      if (sharedTopics.length >= 2) {
        reason = `包含 ${sharedTopics.length} 组同主题演进文件，疑似平行重复目录`;
      } else if (sameLeaf) {
        reason = `末级目录名「${leafOf(fa)}」相同，疑似重复分层`;
      } else if (siblingOverlap && docsA.length > 0 && docsB.length > 0) {
        reason = `同级目录语义高度相近（${leafOf(fa)} vs ${leafOf(fb)}）`;
      }
      if (!reason) continue;

      const pairKey = [fa, fb].sort().join('||');
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const primary = docsA.length >= docsB.length ? fa : fb;
      const duplicate = primary === fa ? fb : fa;
      pairs.push({
        primary,
        duplicate,
        reason,
        duplicateFileCount: (folderDocs.get(duplicate) ?? []).length,
      });
    }
  }

  const presetRoots = new Set<string>(PRESET_CATEGORIES);
  const nonEmptyPaths = new Set<string>();
  for (const [folderPath, list] of folderDocs) {
    if (list.length === 0) continue;
    const parts = folderPath.split('/');
    for (let k = 1; k <= parts.length; k += 1) {
      nonEmptyPaths.add(parts.slice(0, k).join('/'));
    }
  }
  const emptyFolders: string[] = [];
  const seenEmpty = new Set<string>();
  for (const f of extraFolders) {
    const clean = cleanCategory(f);
    if (!clean || clean === UNSORTED || presetRoots.has(clean)) continue;
    if (nonEmptyPaths.has(clean) || seenEmpty.has(clean)) continue;
    seenEmpty.add(clean);
    emptyFolders.push(clean);
  }

  return {
    parallelFolders: pairs.slice(0, 20),
    rootStrays: rootStrays.slice(0, 40),
    emptyFolders: emptyFolders.slice(0, 40),
  };
}
