// 服务端视频 CDN 直链解析与短期缓存（按 xiansuo-ai-v3 host/video_media.py 的 aweme/detail 直查方案实现）：
// - 鉴权：严格走 resolveCaller，未登录拒绝；
// - 缓存：按 awemeId 内存缓存至 CDN 签名到期前 5 分钟，并发同 ID 合并为单次请求；
// - 安全：仅接受校验通过的 HTTPS 地址，超时 12 秒兜底，无本机采集器时优雅返回降级信息不报错崩页。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { localRequestAllowed, resolveCaller } from "./caller.server";
import { ownerAllowed } from "./connectors/connector";
import { serverAuthMode } from "./hosting";
import { log } from "./log.server";
import {
  cdnUrlNeedsRefetch,
  extractCdnExpiryMs,
  extractDouyinAwemeId,
  pickBestCdnUrl,
  sanitizeRemoteVideoUrl,
} from "./media-preview-rules";

const execFileAsync = promisify(execFile);

interface CachedCdnVideo {
  url: string;
  coverUrl: string;
  expiresAt: number | null;
  fetchedAt: number;
}

export interface MediaPreviewResolution {
  ok: boolean;
  kind: "video" | "iframe";
  url: string;
  coverUrl?: string;
  sourceUrl: string;
  expiresAt?: number | null;
  cached?: boolean;
  fallbackEmbedUrl?: string;
  error?: string;
}

const cdnCache = new Map<string, CachedCdnVideo>();
const inflight = new Map<string, Promise<CachedCdnVideo>>();

const RESOLVE_PY = `
import json, sys
import dymsgr_collect
from dymsgr_collect import ContentApi

aweme_id = sys.argv[1].strip()
client = dymsgr_collect.CollectClient()
dev = client.open()
try:
    device = getattr(client, "device", None) or dev
    payload = ContentApi(client._transport, device)._signed(
        "GET",
        "https://api5-core.amemv.com/aweme/v1/aweme/detail/",
        {"aweme_id": aweme_id},
        None,
    )
    detail = payload.get("aweme_detail") if isinstance(payload, dict) else None
    if not isinstance(detail, dict):
        print(json.dumps({"ok": False, "error": "empty_detail"}, ensure_ascii=False))
        sys.exit(0)
    video = detail.get("video") if isinstance(detail.get("video"), dict) else {}
    h264 = (video.get("play_addr_h264") or {}).get("url_list") or []
    play = (video.get("play_addr") or {}).get("url_list") or []
    covers = (
        ((video.get("origin_cover") or {}).get("url_list") or [])
        + ((video.get("cover") or {}).get("url_list") or [])
    )
    print(json.dumps({
        "ok": True,
        "h264": [u for u in h264 if isinstance(u, str)],
        "play": [u for u in play if isinstance(u, str)],
        "covers": [u for u in covers if isinstance(u, str)],
    }, ensure_ascii=False))
finally:
    client.close()
`.trim();

function findCollectorPython(): string | null {
  const bin = process.env["MEDIA_PREVIEW_PYTHON"]?.trim() || "";
  if (!bin || !existsSync(bin)) return null;
  return bin;
}

function canUseLocalCollector(request: Request, userId: string): boolean {
  if (serverAuthMode() === "local") {
    return localRequestAllowed(request);
  }
  return ownerAllowed(process.env["CONNECTOR_OWNER_IDS"], userId);
}

async function fetchDouyinCdnFresh(awemeId: string): Promise<CachedCdnVideo> {
  const pythonBin = findCollectorPython();
  if (!pythonBin) {
    throw new Error("COLLECTOR_UNAVAILABLE");
  }
  const { stdout } = await execFileAsync(pythonBin, ["-c", RESOLVE_PY, awemeId], {
    timeout: 12_000,
    maxBuffer: 512 * 1024,
    env: {
      ...process.env,
      // 清除 socks 代理，避免 httpx 缺少 socksio 报错（与 xiansuo-collect-cli 实测口径一致）
      ALL_PROXY: "",
      all_proxy: "",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
    },
  });
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  const parsed = JSON.parse(last) as {
    ok?: boolean;
    h264?: unknown[];
    play?: unknown[];
    covers?: unknown[];
    error?: string;
  };
  if (!parsed.ok) {
    throw new Error(parsed.error || "EMPTY_DETAIL");
  }
  const url = pickBestCdnUrl(parsed.h264 ?? []) || pickBestCdnUrl(parsed.play ?? []);
  if (!url) {
    throw new Error("NO_CDN_URL");
  }
  const coverUrl = pickBestCdnUrl(parsed.covers ?? []);
  const entry: CachedCdnVideo = {
    url,
    coverUrl,
    expiresAt: extractCdnExpiryMs(url),
    fetchedAt: Date.now(),
  };
  cdnCache.set(awemeId, entry);
  // 控制缓存上限，防止长时间运行膨胀
  if (cdnCache.size > 300) {
    const oldest = cdnCache.keys().next().value;
    if (oldest) cdnCache.delete(oldest);
  }
  return entry;
}

async function resolveDouyinCdn(awemeId: string, forceRefresh: boolean): Promise<{ entry: CachedCdnVideo; cached: boolean }> {
  const now = Date.now();
  const existing = cdnCache.get(awemeId);
  if (!forceRefresh && existing && !cdnUrlNeedsRefetch(existing.url, now, existing.fetchedAt)) {
    return { entry: existing, cached: true };
  }
  if (!forceRefresh) {
    const pending = inflight.get(awemeId);
    if (pending) {
      const entry = await pending;
      return { entry, cached: false };
    }
  }
  const work = fetchDouyinCdnFresh(awemeId).finally(() => {
    if (inflight.get(awemeId) === work) inflight.delete(awemeId);
  });
  inflight.set(awemeId, work);
  const entry = await work;
  return { entry, cached: false };
}

function jsonResponse(payload: MediaPreviewResolution | { ok: false; error: string }, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function handleMediaPreviewRequest(request: Request): Promise<Response> {
  const caller = await resolveCaller(request);
  if (!caller) {
    return jsonResponse({ ok: false, error: "请先登录后再预览视频" }, 401);
  }

  let body: { sourceUrl?: unknown; forceRefresh?: unknown };
  try {
    body = (await request.json()) as { sourceUrl?: unknown; forceRefresh?: unknown };
  } catch {
    return jsonResponse({ ok: false, error: "请求参数格式不正确" }, 400);
  }

  const rawSource = typeof body.sourceUrl === "string" ? body.sourceUrl.trim() : "";
  const forceRefresh = body.forceRefresh === true;
  if (!rawSource || rawSource.length > 2000) {
    return jsonResponse({ ok: false, error: "缺少有效的视频链接" }, 400);
  }

  // 1. 抖音作品链接：仅本机模式或 CONNECTOR_OWNER_IDS 白名单账号且配置了 MEDIA_PREVIEW_PYTHON 时走本机解析器
  const awemeId = extractDouyinAwemeId(rawSource);
  if (awemeId) {
    const sourceUrl = `https://www.douyin.com/video/${awemeId}`;
    const fallbackEmbedUrl = `https://open.douyin.com/player/video?vid=${awemeId}&autoplay=1`;
    if (!canUseLocalCollector(request, caller.userId) || !findCollectorPython()) {
      return jsonResponse({
        ok: false,
        kind: "video",
        url: "",
        sourceUrl,
        fallbackEmbedUrl,
        error: "当前运行环境未接入本机视频 CDN 解析器，可点下方原站打开或切换兼容预览。",
      });
    }
    try {
      const { entry, cached } = await resolveDouyinCdn(awemeId, forceRefresh);
      log("info", "media_preview_resolved", { kind: "douyin_cdn", cached, ok: true });
      return jsonResponse({
        ok: true,
        kind: "video",
        url: entry.url,
        ...(entry.coverUrl ? { coverUrl: entry.coverUrl } : {}),
        sourceUrl,
        expiresAt: entry.expiresAt,
        cached,
        fallbackEmbedUrl,
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "UNKNOWN";
      log("warn", "media_preview_failed", { kind: "douyin_cdn", code });
      const message =
        code === "COLLECTOR_UNAVAILABLE"
          ? "当前运行环境未接入本机视频 CDN 解析器，可点下方原站打开或切换兼容预览。"
          : "没能取到新的视频 CDN 地址，请点「换一条地址试试」或在原站打开。";
      return jsonResponse({
        ok: false,
        kind: "video",
        url: "",
        sourceUrl,
        fallbackEmbedUrl,
        error: message,
      });
    }
  }

  // 2. 已是直接可播的 HTTPS 视频直链
  const cleanUrl = sanitizeRemoteVideoUrl(rawSource);
  if (cleanUrl && (/\.(?:mp4|webm|mov|m3u8)(?:\?|$)/i.test(cleanUrl) || /douyinvod\.com/i.test(cleanUrl))) {
    return jsonResponse({
      ok: true,
      kind: "video",
      url: cleanUrl,
      sourceUrl: cleanUrl,
      expiresAt: extractCdnExpiryMs(cleanUrl),
    });
  }

  // 3. B 站 / YouTube 等标准嵌入播放器
  const bili = cleanUrl.match(/bilibili\.com\/video\/(BV[0-9A-Za-z]+)/i);
  if (bili?.[1]) {
    return jsonResponse({
      ok: true,
      kind: "iframe",
      url: `https://player.bilibili.com/player.html?bvid=${bili[1]}&autoplay=1&high_quality=1`,
      sourceUrl: cleanUrl,
    });
  }
  const yt = cleanUrl.match(/(?:youtube\.com\/watch\?[^\s]*v=|youtu\.be\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{6,})/i);
  if (yt?.[1]) {
    return jsonResponse({
      ok: true,
      kind: "iframe",
      url: `https://www.youtube.com/embed/${yt[1]}?autoplay=1`,
      sourceUrl: cleanUrl,
    });
  }

  return jsonResponse({ ok: false, error: "暂不支持解析该链接的视频流，请直接打开原链接查看。" }, 400);
}
