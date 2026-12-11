import { describe, expect, it } from "vitest";
import {
  computeRewriteHighlights,
  defaultOutputLayout,
  parseVisualCard,
  partitionOutputItems,
  resolveCompareView,
} from "@/lib/output-presentation";
import type { OutputItem } from "@/lib/workbench-engine";

const mk = (id: string, title: string, body: string, extra: Partial<OutputItem> = {}): OutputItem => ({
  id,
  title,
  body,
  edited: false,
  ok: false,
  ...extra,
});

describe("output-presentation", () => {
  it("separates schedule/overview summary card from peer cards and extracts schedule slots", () => {
    const items: OutputItem[] = [
      mk("s3-1", "选题卡 1｜通用 AI 像套话", "排期：2026-12-10 周四 19:30｜抖音主发\n正文"),
      mk("s3-2", "选题卡 2｜一人公司先跑顺一件事", "排期：2026-12-11 周五 19:30｜小红书主发\n正文"),
      mk("s3-6", "本周短视频飞书排期表（建议 2026-12-10 至 2026-12-14）", "一、排期总览"),
    ];
    const part = partitionOutputItems(items);
    expect(part.peers.map((p) => p.item.id)).toEqual(["s3-1", "s3-2"]);
    expect(part.overviews.map((o) => o.item.id)).toEqual(["s3-6"]);
    expect(part.scheduleSlots).toHaveLength(2);
    expect(part.scheduleSlots[0]?.when).toBe("2026-12-10 周四 19:30");
    expect(part.scheduleSlots[0]?.platforms).toContain("抖音");
  });

  it("does not empty peer cards when there is only 1 schedule card", () => {
    const items = [mk("only-1", "本周排期表", "排期内容")];
    const part = partitionOutputItems(items);
    expect(part.peers).toHaveLength(1);
    expect(part.overviews).toHaveLength(0);
  });

  it("parses cover image, clickable source link, and reference vs rewrite comparison blocks", () => {
    const item = mk(
      "s3-3",
      "选题卡 3｜实体批发老板找询价客户",
      [
        "排期：2026-12-12 周六 19:30｜抖音主推、小红书同步",
        "",
        "### 原视频参考",
        "- **抖音链接**：https://www.douyin.com/video/7501690759184583970",
        "- **原视频标题**：今年做餐饮最好的引流方式，就是老板自己拍抖音",
        "- **原开头**：店里没人、不会拍视频怎么办？",
        "- **原逐字稿**：",
        "各位餐饮老板听我说一句大实话，今年不要再花钱买水视频了。",
        "",
        "### 我方降重成稿",
        "- **降重后标题**：不会拍视频的实体和批发老板，先找正在询价的人",
        "- **降重后逐字稿**：",
        "很多做实体和批发的老板跟我说，不会拍视频，挨家跑店跑断腿还碰不上要货的人。",
      ].join("\n"),
      {
        images: [{ name: "cover.jpg", dataUrl: "data:image/jpeg;base64,AAAA" }],
      },
    );

    const parsed = parseVisualCard(item);
    expect(parsed.coverSrc).toBe("data:image/jpeg;base64,AAAA");
    expect(parsed.schedule).toBe("2026-12-12 周六 19:30");
    expect(parsed.links).toEqual([
      { label: "原抖音视频", url: "https://www.douyin.com/video/7501690759184583970" },
    ]);
    expect(parsed.reference?.headline).toBe("今年做餐饮最好的引流方式，就是老板自己拍抖音");
    expect(parsed.reference?.hook).toBe("店里没人、不会拍视频怎么办？");
    expect(parsed.reference?.script).toContain("今年不要再花钱买水视频了");
    expect(parsed.rewrite?.headline).toBe("不会拍视频的实体和批发老板，先找正在询价的人");
    expect(parsed.rewrite?.script).toContain("跑断腿还碰不上要货的人");
    expect(parsed.richVisual).toBe(true);
    expect(defaultOutputLayout([{ item, index: 0 }, { item: mk("s3-4", "卡4", "普通"), index: 1 }], "文档", false)).toBe("gallery");
  });

  it("extracts cover URL from markdown cover line without polluting source links", () => {
    const item = mk(
      "s3-1",
      "选题卡 1",
      [
        "排期：2026-12-10 周四 19:30｜抖音主发",
        "",
        "### 原视频参考",
        "- **抖音链接**：https://www.douyin.com/video/7716854640385559834",
        "- **原视频封面**：[查看原封面](https://p26-sign.douyinpic.com/cover~c5_300x400.webp)",
        "- **原视频标题**：你只要比同行会装，就能拿到客户",
      ].join("\n"),
    );
    const parsed = parseVisualCard(item);
    expect(parsed.coverSrc).toBe("https://p26-sign.douyinpic.com/cover~c5_300x400.webp");
    expect(parsed.links).toEqual([
      { label: "原抖音视频", url: "https://www.douyin.com/video/7716854640385559834" },
    ]);
    expect(parsed.video).toEqual({
      kind: "cdn",
      embedSrc: "https://open.douyin.com/player/video?vid=7716854640385559834&autoplay=1",
      sourceUrl: "https://www.douyin.com/video/7716854640385559834",
      aspect: "portrait",
      label: "播放原抖音视频",
    });
  });

  it("maps direct mp4 and bilibili links into playable video embeds", () => {
    const bili = parseVisualCard(
      mk("b1", "B站样本", "原链接：https://www.bilibili.com/video/BV1xx411c7mD"),
    );
    expect(bili.video?.kind).toBe("iframe");
    expect(bili.video?.embedSrc).toContain("player.bilibili.com");

    const mp4 = parseVisualCard(
      mk("m1", "直链样本", "原片：https://cdn.example.com/demo.mp4"),
    );
    expect(mp4.video?.kind).toBe("video");
    expect(mp4.video?.embedSrc).toBe("https://cdn.example.com/demo.mp4");
  });

  it("folds compliance/audit auxiliary cards out of peers even when there is only 1 primary deliverable card", () => {
    const items: OutputItem[] = [
      mk("v2-1", "口播定稿脚本与 6 段分镜节奏｜你只要比同行显得更专业", "二、纯净口播定稿\n正文"),
      mk("v2-2", "原爆款对照与合规红线核查卡｜控制变量法留痕", "三、6 条合规与表达红线核查结果"),
    ];
    const part = partitionOutputItems(items);
    expect(part.peers.map((p) => p.item.id)).toEqual(["v2-1"]);
    expect(part.audits.map((a) => a.item.id)).toEqual(["v2-2"]);

    // 如果整步只有一张核查卡，绝不把 peers 拆空
    const onlyAudit = partitionOutputItems([items[1]!]);
    expect(onlyAudit.peers.map((p) => p.item.id)).toEqual(["v2-2"]);
    expect(onlyAudit.audits).toHaveLength(0);
  });

  it("computes smooth green-highlight rewrite spans without Swiss-cheese 1-char coincidental matches", () => {
    const ref =
      "你只要比你的同行会装，你就能拿到客户。先讲明白，我说的装不是撒谎造假，是让你在客户的眼里比别的同行更专业、更有价值、更值得信任。我有一个做母婴的朋友，发开箱比价格粉丝涨得很慢。";
    const rewrite =
      "你只要比你的同行会装，你就能拿到客户。先讲明白，我说的装跟造假吹牛没关系，就是让客户刷到你时，一眼觉得你比同行更专业、更值得信任。我在杭州办线下沙龙就踩过这个坑，海报只写工具名只有两个人报名。";

    const spans = computeRewriteHighlights(ref, rewrite);
    // 重建文本必须 100% 还原改写稿，不丢字不乱序
    expect(spans.map((s) => s.text).join("")).toBe(rewrite);
    // 保留的原爆款前 3 秒钩子必须保持原样（非绿底）
    expect(spans[0]).toEqual({ kind: "kept", text: "你只要比你的同行会装，你就能拿到客户。先讲明白，我说的装" });
    // 全新替换的杭州沙龙案例整段应连续标为 changed（不能被孤立的“我”“在”“的”切成碎块）
    const salonSpan = spans.find((s) => s.text.includes("杭州办线下沙龙"));
    expect(salonSpan?.kind).toBe("changed");
    expect(salonSpan?.text).toContain("我在杭州办线下沙龙就踩过这个坑");

    // 真实长稿回归：760+ 字原稿 vs 320+ 字二创稿绝不退回整段标绿，中后段保留短语仍精准保持白底
    const longRef = `${ref}\n${"就像两个私教，一个天天发教学动作身材对比发报价，另一个拍专家交流参赛内容。".repeat(16)}\n别想靠不停发视频堆数量去弥补定位短板。`;
    const longRewrite = `${rewrite}\n别靠每天凑流水账堆数量，先把真实案例摆出来。`;
    const longSpans = computeRewriteHighlights(longRef, longRewrite);
    expect(longSpans.map((s) => s.text).join("")).toBe(longRewrite);
    expect(longSpans.filter((s) => s.kind === "kept").length).toBeGreaterThanOrEqual(2);
    expect(longSpans.some((s) => s.kind === "kept" && s.text.includes("更值得信任"))).toBe(true);
  });

  it("pairs a standalone L2 rewrite card with original reference script from fallback context and folds extra notes", () => {
    const fallbackInput = [
      "### 原视频参考",
      "- **原视频标题**：你只要比同行会装，就能拿到客户",
      "- **原博主与数据**：搞钱的王四业 · 119 秒",
      "- **原逐字稿**：",
      "你只要比你的同行会装，你就能拿到客户。很多做生意的做短视频都有一个误区。",
    ].join("\n");

    const item = mk(
      "v2-1",
      "口播定稿脚本与 6 段分镜节奏｜你只要比同行显得更专业",
      [
        "一、基础规格",
        "1. 成品标题：你只要比同行显得更专业，就能拿到客户",
        "2. 面向人群：一人公司老板",
        "",
        "二、纯净口播定稿（确认后直接用于第 3 步克隆配音）",
        "你只要比你的同行会装，你就能拿到客户。",
        "很多老板发视频有个通病，满屏都在说你卖什么。",
        "",
        "三、6 段画面切换与大字卡提示（按句首定位）",
        "1. 第 0 至 3 秒：数字人近景开场。",
        "",
        "四、后续步骤素材准备提醒",
        "提前备好三样脱敏素材。",
      ].join("\n"),
    );

    const visual = parseVisualCard(item);
    const compare = resolveCompareView(item, visual, fallbackInput);
    expect(compare).not.toBeNull();
    expect(compare?.referenceScript).toContain("你只要比你的同行会装");
    expect(compare?.rewriteScript).toBe(
      "你只要比你的同行会装，你就能拿到客户。\n很多老板发视频有个通病，满屏都在说你卖什么。",
    );
    expect(compare?.extraSections.map((s) => s.heading)).toEqual([
      "6 段画面切换与大字卡提示（按句首定位）",
      "后续步骤素材准备提醒",
    ]);

    // 非内容步骤或未显式开启 allowPlainFallback 时，绝不误把后续清单/录屏记录卡配成双栏二创
    const brollNote = mk("v5-1", "脱敏 B-roll 录屏记录", "已录制 3 段工作台脱敏操作画面，全程静音无客户隐私。");
    expect(resolveCompareView(brollNote, parseVisualCard(brollNote), fallbackInput)).toBeNull();

    // 单张「内容」步纯成稿开启 allowPlainFallback 时自动配对并剥离底部发布备注
    const cleanCopy = mk("v2-clean", "成稿", "你只要比你的同行会装，你就能拿到客户。\n---\n建议发布时间：今晚 19:30");
    const pairedClean = resolveCompareView(cleanCopy, parseVisualCard(cleanCopy), fallbackInput, { allowPlainFallback: true });
    expect(pairedClean?.rewriteScript).toBe("你只要比你的同行会装，你就能拿到客户。");
    expect(pairedClean?.extraSections[0]?.heading).toBe("发布备注与说明");

    // 单卡内若除了 ### 原版参考 / ### 我方成稿 外还有第 3 个 ### 附注区，保留进 extraSections 不丢弃
    const threeSecCard = mk(
      "s3-extra",
      "带分镜附注的对比卡",
      "### 原版参考\n- 原逐字稿：原句测试。\n### 我方成稿\n- 逐字稿：改写测试。\n### 分镜提醒\n第 1 段近景。",
    );
    const parsedThree = parseVisualCard(threeSecCard);
    const threeCompare = resolveCompareView(threeSecCard, parsedThree);
    expect(threeCompare?.extraSections).toEqual([{ heading: "分镜提醒", body: "第 1 段近景。" }]);

    // 边界：完全一致与空字符串 diff 不报错
    expect(computeRewriteHighlights("相同正文", "相同正文")).toEqual([{ kind: "kept", text: "相同正文" }]);
    expect(computeRewriteHighlights("参考", "")).toEqual([]);
  });
});
