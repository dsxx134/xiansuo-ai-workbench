// 成果区通用展示规则（纯函数、无场景硬编码）：
// 1. 识别附属总览/排期卡并与同级成果卡拆分，避免「排期表」混在同级卡片里并列显示；
// 2. 提取每张卡的排期时间、平台、外部原链接、封面图与「原版参考 vs 我方成稿」结构化区块，驱动画册/列表与顶部排期条。
import { diffTextBlocks, splitBodyAndMeta } from "./text-diff";
import type { OutputItem, StepOutput, WorkflowStep } from "./workbench-engine";

const OVERVIEW_TITLE_RE =
  /(?:排期表|排期总览|发布排期|总览表|汇总表|节奏表|分发总览|总排期)/;

const AUX_AUDIT_TITLE_RE =
  /(?:合规(?:红线)?核查|红线核查|红线自检|对照(?:与|\/|及)?(?:合规|红线)?(?:核查|留痕)|(?:核查|复盘|对照)留痕|自检清单|核查卡|质检留痕)/;

const SCHEDULE_LINE_RE =
  /(?:建议\s*)?(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:\s*[（(]?周[一二三四五六日天][)）]?)?(?:\s+\d{1,2}:\d{2})?|\d{1,2}[-/]\d{1,2}(?:\s*[（(]?周[一二三四五六日天][)）]?)?(?:\s+\d{1,2}:\d{2})?|建议\s*\d{1,2}:\d{2}\s*发)/;

const PLATFORM_RE = /(抖音|小红书|视频号|公众号|朋友圈|闲鱼|B站|快手)/g;

const MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL_RE = /(https?:\/\/[^\s<>()[\]"'，。；、）]+)/g;
const MD_IMAGE_RE = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+|data:image\/[^)\s]+)\)/;
const COVER_LINE_RE = /^(?:[-*•]\s*)?(?:\*\*)?(?:原视频封面|视频封面|原封面|封面图|封面)(?:\*\*)?[：:]\s*(?:\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()[\]"'，。；、）]+))/m;
const IMAGE_URL_RE = /\.(?:png|jpe?g|webp|gif)(?:\?|$)|douyinpic\.com|xhscdn\.com/i;

export interface ScheduleSlot {
  itemId: string;
  index: number;
  title: string;
  when: string;
  platforms: string[];
  ok: boolean;
}

export interface OutputPartition {
  /** 同级单条成果卡（例如 5 张选题卡、4 条朋友圈卡） */
  peers: Array<{ item: OutputItem; index: number }>;
  /** 混入同级里的总览/排期附属卡（当同级卡 >= 2 张时自动拆离至顶部总览条，绝不与单条卡并列） */
  overviews: Array<{ item: OutputItem; index: number }>;
  /** 混入同级里的对照/合规核查/留痕附卡（当至少存在 1 张主成果卡时自动收进折叠附注条） */
  audits: Array<{ item: OutputItem; index: number }>;
  /** 从同级卡自动提取的排期时间轴槽位 */
  scheduleSlots: ScheduleSlot[];
}

export interface CardLink {
  label: string;
  url: string;
}

export interface PlayableVideo {
  /** cdn=服务端按 aweme/detail 秒取 H.264 CDN 直链供原生 <video> 播放；video=已是直链视频；iframe=外站嵌入播放器 */
  kind: "cdn" | "video" | "iframe";
  /** 直接播放/兜底嵌入地址 */
  embedSrc: string;
  /** 原始链接（用于 CDN 解析与新窗口兜底打开） */
  sourceUrl: string;
  aspect: "portrait" | "landscape";
  label: string;
}

export interface VisualCardSection {
  /** 区块小标题，如「原视频参考」「我方降重成稿」 */
  heading: string;
  /** 语义角色：reference=原版参考，rewrite=我方改写/成稿，other=其它 */
  role: "reference" | "rewrite" | "other";
  /** 提炼出的标题行（如 原视频标题 / 降重后标题） */
  headline: string;
  /** 提炼出的开头句（如 原开头 / 3 秒开头） */
  hook: string;
  /** 逐字稿或主要正文 */
  script: string;
  /** 区块内补充键值要点 */
  notes: Array<{ label: string; value: string }>;
  /** 区块原始正文（兜底） */
  raw: string;
}

export interface ParsedVisualCard {
  /** 封面图 URL 或 dataUrl（优先 item.images[0]，其次正文里的 Markdown 图片） */
  coverSrc: string | null;
  coverAlt: string;
  /** 排期时间短标（如 2026-12-10 周四 19:30 或 建议 12:00 发） */
  schedule: string;
  /** 平台标签 */
  platforms: string[];
  /** 提取出的外部可点链接（去重） */
  links: CardLink[];
  /** 可直接点击封面内嵌播放的映射视频源（抖音 / B站 / YouTube / 直链视频） */
  video: PlayableVideo | null;
  /** 若正文按「原版参考 / 我方成稿」结构书写，拆出直观对比块 */
  reference: VisualCardSection | null;
  rewrite: VisualCardSection | null;
  /** 除参考/成稿外的其余 ### 附注区块（如分镜、准备提醒） */
  otherSections: Array<{ heading: string; body: string }>;
  /** 是否天然适合画册直观展示 */
  richVisual: boolean;
}

export function extractScheduleFromItem(item: Pick<OutputItem, "title" | "body">): string {
  const fromTitle = item.title.match(SCHEDULE_LINE_RE)?.[1]?.trim();
  if (fromTitle) return fromTitle;
  const head = item.body.slice(0, 260);
  const fromBody = head.match(SCHEDULE_LINE_RE)?.[1]?.trim();
  return fromBody ?? "";
}

export function extractPlatformsFromItem(item: Pick<OutputItem, "title" | "body">): string[] {
  const text = `${item.title}\n${item.body.slice(0, 240)}`;
  const hits = text.match(PLATFORM_RE) ?? [];
  return [...new Set(hits)].slice(0, 3);
}

export function partitionOutputItems(items: OutputItem[]): OutputPartition {
  if (items.length <= 1) {
    return {
      peers: items.map((item, index) => ({ item, index })),
      overviews: [],
      audits: [],
      scheduleSlots: [],
    };
  }
  const indexed = items.map((item, index) => ({ item, index }));
  const auditCandidates = indexed.filter(({ item }) => AUX_AUDIT_TITLE_RE.test(item.title));
  const nonAudits = indexed.filter(({ item }) => !AUX_AUDIT_TITLE_RE.test(item.title));
  // 只要至少存在 1 张主成果卡，就把核查/留痕附卡拆出主列表收进折叠条；若全是核查卡则保留在主列表
  const useAuditSplit = auditCandidates.length > 0 && nonAudits.length >= 1;
  const remaining = useAuditSplit ? nonAudits : indexed;
  const audits = useAuditSplit ? auditCandidates : [];

  const overviewCandidates = remaining.filter(({ item }) => OVERVIEW_TITLE_RE.test(item.title));
  const nonOverviews = remaining.filter(({ item }) => !OVERVIEW_TITLE_RE.test(item.title));

  // 仅当存在至少 2 张同级成果卡时，才把总览/排期卡拆到顶部总览区，避免把单一排期产物误拆空
  const useOverviewSplit = overviewCandidates.length > 0 && nonOverviews.length >= 2;
  const peers = useOverviewSplit ? nonOverviews : remaining;
  const overviews = useOverviewSplit ? overviewCandidates : [];

  const scheduleSlots: ScheduleSlot[] = peers
    .map(({ item, index }) => ({
      itemId: item.id,
      index,
      title: item.title,
      when: extractScheduleFromItem(item),
      platforms: extractPlatformsFromItem(item),
      ok: item.ok,
    }))
    .filter((slot) => Boolean(slot.when));

  return { peers, overviews, audits, scheduleSlots };
}

function linkLabelFor(url: string, explicit?: string): string {
  if (explicit && explicit.trim() && !/^https?:\/\//i.test(explicit.trim())) return explicit.trim();
  if (/douyin\.com/i.test(url)) return "原抖音视频";
  if (/xiaohongshu\.com|xhslink\.com/i.test(url)) return "原小红书笔记";
  if (/feishu\.cn|larkoffice\.com/i.test(url)) return "飞书文档";
  if (/goofish\.com|taobao\.com/i.test(url)) return "原闲鱼链接";
  return "打开原链接";
}

function extractLinks(text: string): CardLink[] {
  const seen = new Set<string>();
  const links: CardLink[] = [];
  for (const m of text.matchAll(MD_LINK_RE)) {
    const label = m[1]?.trim() ?? "";
    const url = m[2]?.trim() ?? "";
    if (!url || seen.has(url)) continue;
    // 跳过图片链接与封面图链接（封面直接渲染在顶部画册大图区）
    if (m.index !== undefined && m.index > 0 && text[m.index - 1] === "!") continue;
    if (IMAGE_URL_RE.test(url) || /封面/.test(label)) continue;
    seen.add(url);
    links.push({ label: linkLabelFor(url, label), url });
  }
  for (const m of text.matchAll(BARE_URL_RE)) {
    const url = (m[1] ?? "").replace(/[.,;!?。，；）】]+$/, "");
    if (!url || seen.has(url)) continue;
    if (IMAGE_URL_RE.test(url)) continue;
    seen.add(url);
    links.push({ label: linkLabelFor(url), url });
  }
  return links.slice(0, 4);
}

function classifyHeading(heading: string): "reference" | "rewrite" | "other" {
  const h = heading.trim();
  if (/(?:原视频|原片|原版|参考原|对标原|原文参考|参考来源)/.test(h)) return "reference";
  if (/(?:降重|我方|改写|我们的|口播成稿|重写|成品|成稿)/.test(h)) return "rewrite";
  return "other";
}

function parseSectionFields(heading: string, role: "reference" | "rewrite" | "other", raw: string): VisualCardSection {
  const lines = raw.split(/\r?\n/);
  let headline = "";
  let hook = "";
  const scriptLines: string[] = [];
  const notes: Array<{ label: string; value: string }> = [];
  let inScript = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inScript && scriptLines.length) scriptLines.push("");
      continue;
    }
    if (MD_IMAGE_RE.test(trimmed)) continue;

    // 匹配「- **原视频标题**：xxx」「降重后标题：xxx」「**逐字稿**：xxx」等常见标注
    const kv = trimmed.match(/^(?:[-*•]\s*)?(?:\*\*)?([^：:\n]{2,16})(?:\*\*)?[：:]\s*(.*)$/);
    if (kv) {
      const key = kv[1]!.replace(/^\d+[.、]\s*/, "").trim();
      const val = kv[2]!.trim();
      if (/(?:逐字稿|口播稿|完整文案|正文)/.test(key)) {
        inScript = true;
        if (val) scriptLines.push(val);
        continue;
      }
      if (/(?:标题)/.test(key)) {
        inScript = false;
        if (val && !headline) headline = val.replace(/^["「『]|["」』]$/g, "");
        continue;
      }
      if (/(?:开头|前\s*3\s*秒|黄金开头)/.test(key)) {
        inScript = false;
        if (val && !hook) hook = val.replace(/^["「『]|["」』]$/g, "");
        continue;
      }
      if (/(?:链接|网址|原视频链接|抖音链接)/.test(key)) {
        inScript = false;
        continue;
      }
      if (/(?:封面)/.test(key)) {
        inScript = false;
        continue;
      }
      inScript = false;
      if (val) notes.push({ label: key, value: val });
      continue;
    }

    if (inScript) {
      scriptLines.push(trimmed);
    } else if (!headline && !trimmed.startsWith(">") && !trimmed.startsWith("http")) {
      scriptLines.push(trimmed);
    } else if (trimmed.startsWith(">")) {
      scriptLines.push(trimmed.replace(/^>\s*/, ""));
    }
  }

  return {
    heading,
    role,
    headline,
    hook,
    script: scriptLines.join("\n").trim(),
    notes: notes.slice(0, 4),
    raw: raw.trim(),
  };
}

export function resolvePlayableVideo(links: CardLink[], body: string): PlayableVideo | null {
  const candidates = [
    ...links.map((l) => l.url),
    ...[...body.matchAll(BARE_URL_RE)].map((m) => (m[1] ?? "").replace(/[.,;!?。，；）】]+$/, "")),
  ];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    if (/\.(?:mp4|webm|mov|m3u8)(?:\?|$)/i.test(raw) || /douyinvod\.com/i.test(raw)) {
      return {
        kind: "video",
        embedSrc: raw,
        sourceUrl: raw,
        aspect: "landscape",
        label: "播放原视频",
      };
    }
    const dy =
      raw.match(/douyin\.com\/(?:video|note)\/(\d{8,})/i) ??
      raw.match(/douyin\.com\/[^\s]*[?&]modal_id=(\d{8,})/i);
    if (dy?.[1]) {
      return {
        kind: "cdn",
        embedSrc: `https://open.douyin.com/player/video?vid=${dy[1]}&autoplay=1`,
        sourceUrl: raw,
        aspect: "portrait",
        label: "播放原抖音视频",
      };
    }
    const bili = raw.match(/bilibili\.com\/video\/(BV[0-9A-Za-z]+)/i);
    if (bili?.[1]) {
      return {
        kind: "iframe",
        embedSrc: `https://player.bilibili.com/player.html?bvid=${bili[1]}&autoplay=1&high_quality=1`,
        sourceUrl: raw,
        aspect: "landscape",
        label: "播放 B 站原视频",
      };
    }
    const yt =
      raw.match(/(?:youtube\.com\/watch\?[^\s]*v=|youtu\.be\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{6,})/i);
    if (yt?.[1]) {
      const isShorts = /youtube\.com\/shorts\//i.test(raw);
      return {
        kind: "iframe",
        embedSrc: `https://www.youtube.com/embed/${yt[1]}?autoplay=1`,
        sourceUrl: raw,
        aspect: isShorts ? "portrait" : "landscape",
        label: "播放原视频",
      };
    }
  }
  return null;
}

export function parseVisualCard(item: OutputItem): ParsedVisualCard {
  const imgFromAttach = item.images?.[0];
  const imgFromMd = item.body.match(MD_IMAGE_RE);
  const imgFromCoverLine = item.body.match(COVER_LINE_RE);
  const coverSrc =
    imgFromAttach?.dataUrl ??
    imgFromMd?.[2] ??
    imgFromCoverLine?.[2] ??
    imgFromCoverLine?.[3] ??
    null;
  const coverAlt =
    imgFromAttach?.name ??
    (imgFromMd?.[1] || imgFromCoverLine?.[1] || item.title);
  const schedule = extractScheduleFromItem(item);
  const platforms = extractPlatformsFromItem(item);
  const links = extractLinks(item.body);
  const video = resolvePlayableVideo(links, item.body);

  // 按 ### / ## 标题分段提取「原版参考」与「我方改写/降重成稿」
  const sections: VisualCardSection[] = [];
  const matches = [...item.body.matchAll(/^#{2,3}\s+(.+)$/gm)];
  if (matches.length >= 2) {
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]!;
      const heading = m[1]!.trim();
      const start = (m.index ?? 0) + m[0].length;
      const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? item.body.length) : item.body.length;
      const raw = item.body.slice(start, end).trim();
      const role = classifyHeading(heading);
      sections.push(parseSectionFields(heading, role, raw));
    }
  }

  const reference = sections.find((s) => s.role === "reference") ?? null;
  const rewrite = sections.find((s) => s.role === "rewrite") ?? null;
  const otherSections = sections
    .filter((s) => s.role === "other" && s.raw)
    .map((s) => ({ heading: s.heading, body: s.raw }));
  const richVisual = Boolean(coverSrc || video || (reference && rewrite) || links.length > 0);

  return {
    coverSrc,
    coverAlt,
    schedule,
    platforms,
    links,
    video,
    reference,
    rewrite,
    otherSections,
    richVisual,
  };
}

export function defaultOutputLayout(
  peers: Array<{ item: OutputItem; index: number }>,
  kind: string,
  narrow: boolean,
): "gallery" | "list" {
  if (narrow || peers.length <= 1) return "list";
  if (kind === "内容") return "gallery";
  const hasVisual = peers.some(({ item }) => parseVisualCard(item).richVisual);
  return hasVisual ? "gallery" : "list";
}

export interface RewriteHighlightSpan {
  kind: "kept" | "changed";
  text: string;
}

const NON_PUNCT_RE = /[\u4e00-\u9fffA-Za-z0-9]/g;
const countMeaningfulChars = (text: string): number => (text.match(NON_PUNCT_RE) ?? []).length;

function mergeHighlightSpans(spans: readonly RewriteHighlightSpan[]): RewriteHighlightSpan[] {
  const merged: RewriteHighlightSpan[] = [];
  for (const seg of spans) {
    if (!seg.text) continue;
    const last = merged[merged.length - 1];
    if (last && last.kind === seg.kind) last.text += seg.text;
    else merged.push({ ...seg });
  }
  return merged;
}

// 计算「原版参考 → 我方二创定稿」的绿底改写高亮切片：
// 复用 text-diff 的 LCS 引擎，只保留成稿侧文字，并将被改写块夹在中间或端点的 <4 字偶发单字重合吸收进 changed，避免绿底被碎成蜂窝。
export function computeRewriteHighlights(referenceText: string, rewriteText: string): RewriteHighlightSpan[] {
  const cleanRewrite = rewriteText.replace(/\r\n/g, "\n");
  if (!cleanRewrite) return [];
  const cleanRef = referenceText.replace(/\r\n/g, "\n").trim();
  if (!cleanRef) return [{ kind: "changed", text: cleanRewrite }];

  const diff = diffTextBlocks(cleanRef, cleanRewrite);
  const raw = mergeHighlightSpans(
    diff.segments
      .filter((seg) => seg.kind !== "del" && Boolean(seg.text))
      .map((seg) => ({ kind: (seg.kind === "add" ? "changed" : "kept") as RewriteHighlightSpan["kind"], text: seg.text })),
  );

  if (!raw.some((s) => s.kind === "changed")) return raw;

  // 平滑偶发 1–3 字重合，并把紧接句末标点后落入新句开头的 1–3 字尾缀（如「更值得信任。我」+「在杭州…」）并入后续 changed
  const refined: RewriteHighlightSpan[] = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const seg = raw[idx]!;
    if (seg.kind !== "kept") {
      refined.push(seg);
      continue;
    }
    const prevChanged = idx > 0 && raw[idx - 1]?.kind === "changed";
    const nextChanged = idx + 1 < raw.length && raw[idx + 1]?.kind === "changed";
    if (countMeaningfulChars(seg.text) < 4 && (prevChanged || nextChanged)) {
      refined.push({ kind: "changed", text: seg.text });
      continue;
    }
    if (nextChanged) {
      const m = seg.text.match(/^([\s\S]*?[。！？\n])([^。！？\n]{1,3})$/);
      if (m?.[1] && m[2] && countMeaningfulChars(m[2]) <= 3) {
        refined.push({ kind: "kept", text: m[1] });
        refined.push({ kind: "changed", text: m[2] });
        continue;
      }
    }
    refined.push(seg);
  }

  return mergeHighlightSpans(refined);
}

export interface CompareViewData {
  referenceHeading: string;
  referenceHeadline: string;
  referenceHook: string;
  referenceMeta: string;
  referenceScript: string;
  rewriteHeading: string;
  rewriteHeadline: string;
  rewriteHook: string;
  rewriteScript: string;
  rewriteNotes: Array<{ label: string; value: string }>;
  extraSections: Array<{ heading: string; body: string }>;
}

const CN_SECTION_RE = /^[一二三四五六七八九十]+[、.．]\s*(.+)$/gm;
const PRIMARY_REWRITE_HEADING_RE = /(?:定稿|正文|降重成稿|改写|我方成稿|完整文案|成稿|脚本)/;
const SKIP_SPEC_HEADING_RE = /^(?:基础规格|基本信息|规格说明|元数据)/;
const EXPLICIT_REF_SCRIPT_RE = /^(?:[-*•]\s*)?(?:\*\*)?(?:原逐字稿|原片逐字稿|原文参考|原稿正文)(?:\*\*)?[：:]\s*(.*)$/m;

function sliceHeadingSections(text: string, re: RegExp): Array<{ heading: string; body: string }> {
  const matches = [...text.matchAll(re)];
  if (!matches.length) return [];
  const out: Array<{ heading: string; body: string }> = [];
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!;
    const heading = m[1]!.trim();
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? text.length) : text.length;
    const body = text.slice(start, end).trim();
    if (heading && body) out.push({ heading, body });
  }
  return out;
}

function extractReferenceFromText(text: string): VisualCardSection | null {
  if (!text.trim()) return null;
  const mdSections = sliceHeadingSections(text, /^#{2,3}\s+(.+)$/gm);
  for (const sec of mdSections) {
    if (classifyHeading(sec.heading) !== "reference") continue;
    const parsed = parseSectionFields(sec.heading, "reference", sec.body);
    if (parsed.script) return parsed;
  }
  // 无 ### 标题时仅认显式「原逐字稿：/ 原片逐字稿：/ 原文参考：」标记，绝不误把前序步骤的改写稿当成原稿
  const explicit = EXPLICIT_REF_SCRIPT_RE.exec(text);
  if (explicit && explicit.index !== undefined) {
    const rest = text.slice(explicit.index + explicit[0].length);
    const stopIdx = rest.search(/\n(?:#{2,3}\s|[一二三四五六七八九十]+[、.．]\s)/);
    const tail = stopIdx >= 0 ? rest.slice(0, stopIdx) : rest;
    const script = [explicit[1]?.trim() ?? "", tail.trim()].filter(Boolean).join("\n").trim();
    if (script) {
      return {
        heading: "原版参考",
        role: "reference",
        headline: "",
        hook: "",
        script,
        notes: [],
        raw: script,
      };
    }
  }
  return null;
}

// 从任务输入与当前步骤之前的已产出成果里收集上游参考原文（纯函数，避免在路由组件内拼装跨步上下文）。
export function collectReferenceFallbackText(
  taskInput: string,
  steps: readonly Pick<WorkflowStep, "id">[],
  outputs: readonly Pick<StepOutput, "stepId" | "content">[],
  currentStepId: string,
): string {
  const parts: string[] = [];
  if (taskInput.trim()) parts.push(taskInput);
  const curIdx = steps.findIndex((s) => s.id === currentStepId);
  for (const prev of outputs) {
    if (prev.stepId === currentStepId) continue;
    const prevIdx = steps.findIndex((s) => s.id === prev.stepId);
    if (curIdx < 0 || (prevIdx >= 0 && prevIdx < curIdx)) {
      if (prev.content.trim()) parts.push(prev.content);
    }
  }
  return parts.join("\n\n");
}

function buildCompareView(
  ref: VisualCardSection,
  rewrite: {
    heading: string;
    headline: string;
    hook: string;
    script: string;
    notes: Array<{ label: string; value: string }>;
  },
  extraSections: Array<{ heading: string; body: string }>,
): CompareViewData {
  return {
    referenceHeading: ref.heading || "原版参考",
    referenceHeadline: ref.headline,
    referenceHook: ref.hook,
    referenceMeta: ref.notes.map((n) => `${n.label}：${n.value}`).join(" · "),
    referenceScript: ref.script,
    rewriteHeading: rewrite.heading || "我方二创定稿",
    rewriteHeadline: rewrite.headline,
    rewriteHook: rewrite.hook,
    rewriteScript: rewrite.script,
    rewriteNotes: rewrite.notes,
    extraSections,
  };
}

// 统一解析「左栏原版参考 + 右栏我方二创定稿」双栏视图数据：
// 1. 若当前卡片自身已包含 ### 原版参考 与 ### 我方成稿，直接使用（并保留其余 ### 附注区块）；
// 2. 若当前卡片含编号「二、纯净定稿」段落，或属于单张内容步纯正文（allowPlainFallback=true），且上游带原版参考原文，则自动配对。
export function resolveCompareView(
  item: OutputItem,
  visual: ParsedVisualCard,
  fallbackReferenceText = "",
  opts?: { allowPlainFallback?: boolean },
): CompareViewData | null {
  if (visual.reference?.script && visual.rewrite?.script) {
    return buildCompareView(
      visual.reference,
      {
        heading: visual.rewrite.heading,
        headline: visual.rewrite.headline,
        hook: visual.rewrite.hook,
        script: visual.rewrite.script,
        notes: visual.rewrite.notes,
      },
      visual.otherSections,
    );
  }

  const ref = visual.reference?.script ? visual.reference : extractReferenceFromText(fallbackReferenceText);
  if (!ref?.script) return null;

  if (visual.rewrite?.script) {
    return buildCompareView(
      ref,
      {
        heading: visual.rewrite.heading,
        headline: visual.rewrite.headline,
        hook: visual.rewrite.hook,
        script: visual.rewrite.script,
        notes: visual.rewrite.notes,
      },
      visual.otherSections,
    );
  }

  const sections = sliceHeadingSections(item.body, CN_SECTION_RE);
  if (sections.length > 0) {
    const primaryIdx = sections.findIndex((s) => PRIMARY_REWRITE_HEADING_RE.test(s.heading));
    if (primaryIdx < 0) return null;
    const primary = sections[primaryIdx]!;
    const spec = sections.find((s) => SKIP_SPEC_HEADING_RE.test(s.heading));
    const titleLine = spec?.body.match(/(?:成品标题|标题)[：:]\s*([^\r\n]+)/)?.[1]?.trim() ?? "";
    const extraSections = sections.filter((_, i) => i !== primaryIdx && !SKIP_SPEC_HEADING_RE.test(sections[i]!.heading));
    return buildCompareView(
      ref,
      { heading: "我方二创定稿", headline: titleLine, hook: "", script: primary.body, notes: [] },
      extraSections,
    );
  }

  // 仅当调用方明确允许（单张「内容」步纯成稿）才走纯正文回退，避免后续清单/录屏/发布说明卡被误配对成二创稿
  if (!opts?.allowPlainFallback) return null;
  const { main, meta } = splitBodyAndMeta(item.body);
  if (!main) return null;
  const extraSections = meta ? [{ heading: "发布备注与说明", body: meta }] : [];
  return buildCompareView(
    ref,
    { heading: "我方二创定稿", headline: "", hook: "", script: main, notes: [] },
    extraSections,
  );
}
