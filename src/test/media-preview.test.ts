import { describe, expect, it } from "vitest";
import {
  cdnUrlNeedsRefetch,
  extractCdnExpiryMs,
  extractDouyinAwemeId,
  pickBestCdnUrl,
  sanitizeRemoteVideoUrl,
  selectPlayableCdnUrl,
} from "@/lib/media-preview-rules";

describe("media-preview-rules", () => {
  it("sanitizes remote video URLs strictly (HTTPS only, no credentials/whitespace)", () => {
    expect(sanitizeRemoteVideoUrl("https://v5-jx.douyinvod.com/abc/video/tos/test/")).toBe(
      "https://v5-jx.douyinvod.com/abc/video/tos/test/",
    );
    expect(sanitizeRemoteVideoUrl("http://v5-jx.douyinvod.com/abc")).toBe("");
    expect(sanitizeRemoteVideoUrl("https://user:pass@v5-jx.douyinvod.com/abc")).toBe("");
    expect(sanitizeRemoteVideoUrl("https://v5-jx.douyinvod.com/abc\nmalicious")).toBe("");
    expect(sanitizeRemoteVideoUrl("javascript:alert(1)")).toBe("");
  });

  it("extracts Douyin aweme IDs from video path, modal_id query, or bare digits", () => {
    expect(extractDouyinAwemeId("https://www.douyin.com/video/7716854640385559834")).toBe("7716854640385559834");
    expect(extractDouyinAwemeId("https://www.douyin.com/user/MS4w?modal_id=7669057843261181235")).toBe("7669057843261181235");
    expect(extractDouyinAwemeId("7705375156747241894")).toBe("7705375156747241894");
    expect(extractDouyinAwemeId("https://example.com/demo.mp4")).toBeNull();
  });

  it("prefers H.264 direct *.douyinvod.com CDN streams over redirect /aweme/v1/play/ URLs", () => {
    const picked = selectPlayableCdnUrl({
      aweme_detail: {
        video: {
          play_addr: {
            url_list: ["https://aweme.snssdk.com/aweme/v1/play/?video_id=1"],
          },
          play_addr_h264: {
            url_list: [
              "https://aweme.snssdk.com/aweme/v1/play/?video_id=2",
              "https://v5-jx-daily.douyinvod.com/0125/6b1a901d/video/tos/cn/tos-cn-ve-15/abc/",
            ],
          },
        },
      },
    });
    expect(picked).toBe("https://v5-jx-daily.douyinvod.com/0125/6b1a901d/video/tos/cn/tos-cn-ve-15/abc/");
    expect(
      pickBestCdnUrl([
        "https://other.example.com/a.mp4",
        "https://v3.zjcdn.com/stream.mp4",
        "https://v5-e.douyinvod.com/direct/video/tos/x",
      ]),
    ).toBe("https://v5-e.douyinvod.com/direct/video/tos/x");
  });

  it("parses embedded hex expiry timestamp and respects 5-minute safety margin", () => {
    const expSec = 0x6b1a901d;
    const url = `https://v5-jx-daily.douyinvod.com/0125/${expSec.toString(16)}/video/tos/cn/test/`;
    expect(extractCdnExpiryMs(url)).toBe(expSec * 1000);
    expect(cdnUrlNeedsRefetch(url, expSec * 1000 - 10 * 60 * 1000)).toBe(false);
    expect(cdnUrlNeedsRefetch(url, expSec * 1000 - 2 * 60 * 1000)).toBe(true);
  });
});
