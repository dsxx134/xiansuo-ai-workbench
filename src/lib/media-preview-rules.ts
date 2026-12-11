// 视频 CDN 映射与防过期纯规则（移植并通用化自 xiansuo-ai-v3 host/video_media.py + host/video.py）：
// 1. 严格清洗外部视频地址（仅允许干净 https://，无凭据/空白/控制字符）；
// 2. 优先挑选 H.264 直链 CDN（*.douyinvod.com 优先于重定向 /aweme/v1/play/）；
// 3. 解析抖音 CDN 路径内嵌 8 位十六进制过期时间戳（提前 5 分钟判定需续签）。

export const BYTEDANCE_MEDIA_SUFFIXES = [
  "douyinvod.com",
  "douyin.com",
  "douyincdn.com",
  "douyinpic.com",
  "amemv.com",
  "zjcdn.com",
  "snssdk.com",
] as const;

const DOUYIN_HEX_STAMP_RE = /\/([0-9a-f]{8})\/video\//;
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const FALLBACK_CACHE_TTL_MS = 50 * 60 * 1000;

function isHostSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function sanitizeRemoteVideoUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return "";
  }
  const candidate = raw.trim();
  if (!candidate || /\s/.test(candidate)) return "";
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  if (!parsed.hostname) return "";
  if (parsed.username || parsed.password) return "";
  return candidate;
}

export function extractDouyinAwemeId(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{8,}$/.test(s)) return s;
  const fromPath = s.match(/douyin\.com\/(?:video|note)\/(\d{8,})/i);
  if (fromPath?.[1]) return fromPath[1];
  const fromModal = s.match(/douyin\.com\/[^\s]*[?&]modal_id=(\d{8,})/i);
  if (fromModal?.[1]) return fromModal[1];
  return null;
}

export function extractCdnExpiryMs(url: string): number | null {
  const m = url.match(DOUYIN_HEX_STAMP_RE);
  if (!m?.[1]) return null;
  const sec = Number.parseInt(m[1], 16);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return sec * 1000;
}

export function cdnUrlNeedsRefetch(url: string, nowMs = Date.now(), fetchedAtMs?: number): boolean {
  const clean = sanitizeRemoteVideoUrl(url);
  if (!clean) return true;
  const exp = extractCdnExpiryMs(clean);
  if (exp !== null) return nowMs >= exp - EXPIRY_MARGIN_MS;
  if (fetchedAtMs === undefined) return true;
  return nowMs >= fetchedAtMs + FALLBACK_CACHE_TTL_MS;
}

export function pickBestCdnUrl(urls: readonly unknown[]): string {
  const cleanUrls: string[] = [];
  for (const raw of urls) {
    const u = sanitizeRemoteVideoUrl(raw);
    if (u) cleanUrls.push(u);
  }
  if (!cleanUrls.length) return "";

  const rank = (url: string): number => {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    const isRedirect = path.includes("/aweme/v1/play/");
    const isDouyinvod = isHostSuffix(host, "douyinvod.com");
    const isBytedance = BYTEDANCE_MEDIA_SUFFIXES.some((s) => isHostSuffix(host, s));
    if (isDouyinvod && !isRedirect) return 0;
    if (isBytedance && !isRedirect) return 1;
    if (isBytedance) return 2;
    if (!isRedirect) return 3;
    return 4;
  };

  let best = cleanUrls[0]!;
  let bestRank = rank(best);
  for (let i = 1; i < cleanUrls.length; i += 1) {
    const cur = cleanUrls[i]!;
    const r = rank(cur);
    if (r < bestRank) {
      best = cur;
      bestRank = r;
    }
  }
  return best;
}

export function selectPlayableCdnUrl(
  detail: Record<string, unknown> | null | undefined,
  fallbackUrl = "",
): string {
  if (detail && typeof detail === "object") {
    const rawDetail = detail["aweme_detail"];
    const inner =
      rawDetail && typeof rawDetail === "object"
        ? (rawDetail as Record<string, unknown>)
        : detail;
    const rawVideo = inner["video"];
    const video = rawVideo && typeof rawVideo === "object" ? (rawVideo as Record<string, unknown>) : null;
    if (video) {
      for (const key of ["play_addr_h264", "play_addr"] as const) {
        const addr = video[key];
        if (addr && typeof addr === "object" && Array.isArray((addr as { url_list?: unknown[] }).url_list)) {
          const picked = pickBestCdnUrl((addr as { url_list: unknown[] }).url_list);
          if (picked) return picked;
        }
      }
    }
  }
  return sanitizeRemoteVideoUrl(fallbackUrl);
}
