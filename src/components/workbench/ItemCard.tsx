// 单张成果卡片：支持内联改写（实质重写 / 轻度润色）、红删绿增版本差异对比、成稿预览、手动微调、留作标杆样张、一键恢复上一版及 Antigravity 接管改卡。
import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Calendar, Check, ChevronDown, Copy, Expand, ExternalLink, GitCompareArrows, ImagePlus, Laptop, Loader2, Pencil, Play, RefreshCw, RotateCcw, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DocArea, PlaceholderText } from "./DocArea";
import { ImagePreviewDialog } from "./ImagePreviewDialog";
import { ItemImages } from "./ItemImages";
import { SourceBadge } from "./SourceBadge";
import { SupplementComposer } from "./SupplementComposer";
import { useBridgeTakeover } from "@/hooks/use-bridge-takeover";
import { aiStream } from "@/lib/ai-stream";
import { ATTACHED_ONLY } from "@/lib/answers";
import { copyText } from "@/lib/clipboard";
import { isPrimaryDeviceEngine } from "@/lib/device-bridge";
import { plainText } from "@/lib/doc-text";
import { copyableDeliverableText } from "@/lib/human-step";
import { resolveMediaPreview } from "@/lib/media-preview";
import { computeRewriteHighlights, parseVisualCard, resolveCompareView, type RewriteHighlightSpan } from "@/lib/output-presentation";
import type { RemarkInput } from "@/lib/remark-graph";
import { diffTextBlocks, splitBodyAndMeta } from "@/lib/text-diff";
import { placeholders, type ImageRef, type OutputItem } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

const ITEM_CHIPS = ["换个切入角度重写", "语气更口语、去流水账", "缩短一半、突出冲突"];

function extractReviseInstruction(prompt: string): string {
  const m = prompt.match(/机主的修改要求：([\s\S]*?)(?:\n\n引用资料：|$)/);
  return (m?.[1] ?? prompt).trim();
}

function InlineDiffView({ before, after, mask }: { before: string; after: string; mask: (t: string) => string }) {
  const bParts = useMemo(() => splitBodyAndMeta(before), [before]);
  const aParts = useMemo(() => splitBodyAndMeta(after), [after]);
  const diff = useMemo(() => diffTextBlocks(bParts.main, aParts.main), [bParts.main, aParts.main]);
  const metaChanged = bParts.meta.trim() !== aParts.meta.trim();

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-2">
          <span className="inline-flex items-center gap-1 text-destructive">
            <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
            删除 {diff.removedChars} 字
          </span>
          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
            <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
            新增 {diff.addedChars} 字
          </span>
        </span>
        {aParts.meta && (
          <span className="text-[11px] text-muted-foreground">
            {metaChanged ? "底部发布备注亦有微调" : "底部发布时间 / 配图 / 口径备注保持不变"}
          </span>
        )}
      </div>

      {diff.identical && (
        <div
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          data-testid="diff-identical-warning"
        >
          与上一版正文几乎没有变化，建议点击下方「换个角度重写」或把要求写得更具体。
        </div>
      )}

      <div
        className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-background/80 p-3 text-sm leading-relaxed"
        data-testid="inline-diff-body"
      >
        {diff.segments.map((seg, idx) =>
          seg.kind === "del" ? (
            <del
              key={idx}
              className="rounded-xs bg-destructive/15 px-0.5 text-destructive line-through decoration-destructive/70"
            >
              {mask(seg.text)}
            </del>
          ) : seg.kind === "add" ? (
            <ins
              key={idx}
              className="rounded-xs bg-emerald-500/15 px-0.5 font-medium text-emerald-800 no-underline dark:text-emerald-200"
            >
              {mask(seg.text)}
            </ins>
          ) : (
            <span key={idx}>{mask(seg.text)}</span>
          ),
        )}
      </div>
    </div>
  );
}

function RewriteHighlightText({
  spans,
  highlight,
}: {
  spans: readonly RewriteHighlightSpan[];
  highlight: boolean;
}) {
  if (!highlight) {
    return <PlaceholderText text={spans.map((s) => s.text).join("")} />;
  }
  return (
    <>
      {spans.map((seg, idx) =>
        seg.kind === "changed" ? (
          <mark
            key={idx}
            data-testid="rewrite-diff-add"
            className="rounded-xs border-b border-emerald-500/40 bg-emerald-500/15 px-0.5 text-foreground dark:bg-emerald-500/20"
          >
            <PlaceholderText text={seg.text} />
          </mark>
        ) : (
          <span key={idx}>
            <PlaceholderText text={seg.text} />
          </span>
        ),
      )}
    </>
  );
}

function CompareExtraSections({
  sections,
  mask,
}: {
  sections: ReadonlyArray<{ heading: string; body: string }>;
  mask: (t: string) => string;
}) {
  if (!sections.length) return null;
  return (
    <div className="space-y-1 border-t border-border/70 bg-muted/15 px-3.5 py-2 text-xs" data-testid="compare-extra-sections">
      {sections.map((sec) => (
        <details key={sec.heading} className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-0.5 text-muted-foreground hover:text-foreground">
            <span className="font-medium">▸ {mask(sec.heading)}</span>
            <span className="text-[11px] text-primary group-open:hidden">展开</span>
            <span className="hidden text-[11px] text-primary group-open:inline">收起</span>
          </summary>
          <p className="mt-1.5 whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            <PlaceholderText text={mask(sec.body)} />
          </p>
        </details>
      ))}
    </div>
  );
}

export function ItemCard({
  item,
  index,
  stepId,
  canEdit,
  done,
  single,
  pics,
  layout = "list",
  highlighted = false,
  parentEngineLabel,
  referenceFallbackText,
  allowPlainReferenceFallback = false,
}: {
  item: OutputItem;
  index: number;
  stepId: string;
  canEdit: boolean;
  done: boolean;
  single: boolean;
  pics: boolean;
  layout?: "gallery" | "list";
  highlighted?: boolean;
  parentEngineLabel?: string | undefined;
  referenceFallbackText?: string | undefined;
  allowPlainReferenceFallback?: boolean;
}) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const primaryTakeover = isPrimaryDeviceEngine(wb.primaryEngine) && !wb.task.sample;
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);
  const takeover = useBridgeTakeover({
    kind: "task_revise",
    targetKey: wb.currentId,
    userId: wb.userId,
    stepId,
    itemIndex: index,
    fast: primaryTakeover,
    onComplete: () => {
      void wb.refresh().then(() => {
        setMode("view");
        setAsk("");
        setRefIds([]);
        setRefImages([]);
        void qc.invalidateQueries({ queryKey: ["task-chat", wb.currentId] });
      });
    },
    onError: (settled) => {
      setDismissedJobId(null);
      toast.error(settled.error ? `改卡失败：${settled.error.slice(0, 90)}` : "Antigravity 改卡未成功，已保留你的修改要求");
    },
  });
  const activeReviseJob = takeover.activeJob;
  const latestReviseJob = takeover.latestJob;

  const [mode, setMode] = useState<"view" | "edit" | "ai">("view");
  const [open, setOpen] = useState(single);
  const [rawOpen, setRawOpen] = useState(false);
  const [refScriptOpen, setRefScriptOpen] = useState(false);
  const [showRewriteDiff, setShowRewriteDiff] = useState(true);
  const [picsOpen, setPicsOpen] = useState(Boolean(item.images?.length || item.imagesAsk));
  const [coverPreviewOpen, setCoverPreviewOpen] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [videoModalOpen, setVideoModalOpen] = useState(false);
  const [videoState, setVideoState] = useState<{
    preparing: boolean;
    refreshing: boolean;
    kind: "video" | "iframe";
    streamUrl: string;
    coverOverride: string;
    error: string;
    fallbackEmbedUrl: string;
    reloadToken: number;
  }>({
    preparing: false,
    refreshing: false,
    kind: "video",
    streamUrl: "",
    coverOverride: "",
    error: "",
    fallbackEmbedUrl: "",
    reloadToken: 0,
  });
  const videoAutoRenewedRef = useRef(false);
  const videoSessionRef = useRef(0);
  const [copied, setCopied] = useState(false);
  const [showPrevDiff, setShowPrevDiff] = useState(false);
  const [d, setD] = useState({ title: item.title, body: item.body });
  const [ask, setAsk] = useState("");
  const [reviseMode, setReviseMode] = useState<"rewrite" | "polish">("rewrite");
  const [previewTab, setPreviewTab] = useState<"diff" | "preview" | "edit">("diff");
  const [refIds, setRefIds] = useState<string[]>([]);
  const [refImages, setRefImages] = useState<ImageRef[]>([]);
  const [fill, setFill] = useState(false);
  const gaps = placeholders(item.body);
  const visual = useMemo(() => parseVisualCard(item), [item]);
  const compareView = useMemo(
    () => resolveCompareView(item, visual, referenceFallbackText, { allowPlainFallback: allowPlainReferenceFallback }),
    [item, visual, referenceFallbackText, allowPlainReferenceFallback],
  );
  // 先对客户名脱敏再做差异对比，防止客户名被切分在 kept/changed 边界导致演示态漏脱敏
  const rewriteHighlights = useMemo(
    () => (compareView ? computeRewriteHighlights(wb.mask(compareView.referenceScript), wb.mask(compareView.rewriteScript)) : []),
    [compareView, wb],
  );
  const isGallery = layout === "gallery";
  const hasCompareVisual = Boolean(compareView);
  const showItemEngineBadge = Boolean(item.engineLabel && item.engineLabel !== parentEngineLabel);
  const effectiveCoverSrc = visual.coverSrc || videoState.coverOverride;
  const showHeroCover = Boolean((effectiveCoverSrc || visual.video) && (isGallery || hasCompareVisual || visual.video) && mode !== "edit");

  const startVideoPlayback = async (forceRefresh = false) => {
    if (!visual.video) return;
    const session = ++videoSessionRef.current;
    setVideoPlaying(true);
    if (!forceRefresh) videoAutoRenewedRef.current = false;

    if (visual.video.kind === "video" || visual.video.kind === "iframe") {
      setVideoState((s) => ({
        ...s,
        preparing: false,
        refreshing: false,
        kind: visual.video!.kind === "iframe" ? "iframe" : "video",
        streamUrl: visual.video!.embedSrc,
        error: "",
        reloadToken: s.reloadToken + 1,
      }));
      return;
    }

    // 与线索 AI v3 一致：抖音链接通过服务端 aweme/detail 秒取 H.264 CDN 直链，交给原生 <video> 直连播放
    setVideoState((s) => ({
      ...s,
      preparing: !forceRefresh && !s.streamUrl,
      refreshing: forceRefresh || Boolean(s.streamUrl),
      error: "",
    }));
    try {
      const res = await resolveMediaPreview(visual.video.sourceUrl, { forceRefresh });
      if (videoSessionRef.current !== session) return;
      if (res.ok && res.url) {
        setVideoState((s) => ({
          ...s,
          preparing: false,
          refreshing: false,
          kind: res.kind,
          streamUrl: res.url,
          coverOverride: res.coverUrl || s.coverOverride,
          error: "",
          fallbackEmbedUrl: res.fallbackEmbedUrl || visual.video?.embedSrc || "",
          reloadToken: s.reloadToken + 1,
        }));
      } else {
        setVideoState((s) => ({
          ...s,
          preparing: false,
          refreshing: false,
          streamUrl: "",
          error: res.error || "没能取到视频 CDN 播放地址，请重试或在原站打开。",
          fallbackEmbedUrl: res.fallbackEmbedUrl || visual.video?.embedSrc || "",
        }));
      }
    } catch {
      if (videoSessionRef.current !== session) return;
      setVideoState((s) => ({
        ...s,
        preparing: false,
        refreshing: false,
        streamUrl: "",
        error: "获取视频 CDN 地址失败，请稍后重试或在原站打开。",
        fallbackEmbedUrl: visual.video?.embedSrc || "",
      }));
    }
  };

  const handleNativeVideoError = async () => {
    if (!visual.video || visual.video.kind !== "cdn" || videoAutoRenewedRef.current) {
      setVideoState((s) => ({
        ...s,
        preparing: false,
        refreshing: false,
        error: s.error || "这条视频 CDN 地址已失效或无法播放，可点「换地址」重试。",
      }));
      return;
    }
    // 沿用 xiansuo-ai-v3 单次自动续签：首次播失败自动强制刷一条新 CDN 地址，避免死循环
    videoAutoRenewedRef.current = true;
    await startVideoPlayback(true);
  };

  const closeVideoPlayback = () => {
    videoSessionRef.current += 1;
    setVideoModalOpen(false);
    setVideoPlaying(false);
  };
  const [ai, setAi] = useState<{
    busy: boolean;
    status: string;
    proposal: string | null;
    note: string;
    engineLabel: string;
  }>({ busy: false, status: "", proposal: null, note: "", engineLabel: "" });

  const long = item.body.length > 160 || item.body.split("\n").length > 4;
  const dot = done || item.ok ? "bg-success" : item.edited ? "bg-attention" : "bg-border";
  const hasPrevVersion = Boolean(item.prevBody && item.prevBody !== item.body);

  const rewrite = async (
    saidText: string,
    mids = refIds,
    imgs = refImages,
    forceBuiltin = false,
    overrideMode?: "rewrite" | "polish",
  ) => {
    if ((!saidText.trim() && !mids.length && !imgs.length) || ai.busy) return;
    const effectiveMode = fill ? "polish" : (overrideMode ?? reviseMode);
    const instruction = fill
      ? `用下面的信息（含附带的参考资料与图片）把正文里【待补充：……】的地方补上；资料里没有提到的【待补充】原样保留，不要猜；其他地方一个字都不改。信息：${saidText.trim() || "见附带的参考资料或图片"}`
      : saidText.trim();

    if (primaryTakeover && !forceBuiltin) {
      setAi({ busy: true, status: "正在转交 Antigravity 改卡…", proposal: null, note: "", engineLabel: "" });
      try {
        await takeover.dispatchRevise({
          taskId: wb.currentId,
          stepId,
          itemIndex: index,
          instruction:
            effectiveMode === "rewrite" && !fill
              ? `【实质重写，拒绝流水账与近义词微调】${instruction}`
              : instruction,
          ...(mids.length ? { materialIds: mids } : {}),
          ...(imgs.length ? { images: imgs } : {}),
        });
        void qc.invalidateQueries({ queryKey: ["task-chat", wb.currentId] });
        setDismissedJobId(null);
        toast.success("已交给 Antigravity 修改卡片（同时记入右侧任务对话）");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "派发改卡失败");
      } finally {
        setAi({ busy: false, status: "", proposal: null, note: "", engineLabel: "" });
      }
      return;
    }

    setAi({ busy: true, status: "AI 正在改这一张…", proposal: null, note: "", engineLabel: "" });
    try {
      const out = (await aiStream(
        "/api/revise",
        {
          content: item.body,
          instruction,
          taskId: wb.currentId,
          stepId,
          mode: effectiveMode,
          ...(mids.length ? { materialIds: mids } : {}),
          ...(imgs.length ? { images: imgs } : {}),
          ...(forceBuiltin ? { allowBuiltinFallback: true } : {}),
        },
        { status: (status) => setAi((a) => ({ ...a, status })), delta: () => undefined },
      )) as { content: string; note?: string; engineLabel?: string };
      setPreviewTab("diff");
      setAi({
        busy: false,
        status: "",
        proposal: out.content,
        note: out.note ?? "",
        engineLabel: out.engineLabel ?? "",
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "AI 这次没有改成");
      setAi({ busy: false, status: "", proposal: null, note: "", engineLabel: "" });
    }
  };

  const said = (): RemarkInput[] =>
    mode === "ai" && (ask.trim() || refIds.length || refImages.length)
      ? [
          {
            kind: fill ? "supplement" : "edit",
            said: (ask.trim() || ATTACHED_ONLY).slice(0, 2000),
            asked: fill ? "正文里的【待补充】" : "",
            stepId,
            about: {
              itemId: item.id,
              excerpt: `${item.title}：${plainText(item.body)}`.slice(0, 400),
              ...(refIds.length ? { materialIds: refIds.slice(0, 20) } : {}),
              ...(refImages.length ? { images: Math.min(refImages.length, 9) } : {}),
            },
          },
        ]
      : [];

  const save = async (body: string, title?: string, engineLabel?: string) => {
    if (
      await wb.act(
        {
          type: "editItem",
          stepId,
          itemId: item.id,
          body,
          ...(title ? { title } : {}),
          ...(engineLabel ? { engineLabel } : {}),
        },
        said(),
      )
    ) {
      setMode("view");
      setAi({ busy: false, status: "", proposal: null, note: "", engineLabel: "" });
      setAsk("");
      setRefIds([]);
      setRefImages([]);
    }
  };

  const proposalParts = useMemo(
    () => (ai.proposal !== null ? splitBodyAndMeta(ai.proposal) : null),
    [ai.proposal],
  );

  const handleCopyBody = async () => {
    const preferred =
      compareView?.rewriteScript
        ? copyableDeliverableText(wb.mask(compareView.rewriteScript))
        : visual.rewrite && (visual.rewrite.headline || visual.rewrite.script)
          ? [visual.rewrite.headline, visual.rewrite.script].filter(Boolean).join("\n\n")
          : copyableDeliverableText(wb.mask(item.body));
    const clean = wb.mask(preferred).trim();
    if (!clean) return;
    const ok = await copyText(clean);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
      toast.success(
        compareView?.rewriteScript ? "已复制纯净二创成稿" : visual.rewrite ? "已复制降重后的标题与口播逐字稿" : "文案已复制（已自动去掉底部发布备注），可直接粘贴发布",
      );
    } else {
      toast.error("没有复制成功，请长按正文手动复制");
    }
  };

  return (
    <li
      id={`item-card-${item.id}`}
      data-testid="item-card"
      data-layout={layout}
      className={`overflow-hidden rounded-xl border bg-background text-sm transition-shadow ${
        highlighted ? "border-primary ring-2 ring-primary/25" : "border-border"
      } ${isGallery ? "flex flex-col" : ""}`}
    >
      {showHeroCover && (effectiveCoverSrc || visual.video) && (
        <div
          className={`relative w-full overflow-hidden border-b border-border/70 transition-[height] duration-200 ${
            videoPlaying && visual.video
              ? visual.video.aspect === "portrait"
                ? "h-[430px] bg-black sm:h-[460px]"
                : "aspect-video bg-black"
              : "h-56 bg-muted/50 sm:h-60"
          }`}
          data-testid="item-cover-banner"
        >
          {videoPlaying && visual.video && !videoModalOpen ? (
            <div className="relative size-full bg-black" data-testid="item-inline-video">
              {videoState.preparing || (videoState.refreshing && !videoState.streamUrl) ? (
                <div className="flex size-full flex-col items-center justify-center gap-2 p-6 text-center text-white/80" data-testid="item-video-loading">
                  <Loader2 className="size-6 animate-spin text-white/90" />
                  <p className="text-xs">正在获取 CDN 视频直链…</p>
                </div>
              ) : videoState.error && !videoState.streamUrl ? (
                <div className="flex size-full flex-col items-center justify-center gap-2.5 p-6 text-center text-white" data-testid="item-video-error">
                  <p className="text-sm font-medium">这条视频暂时打不开</p>
                  <p className="max-w-xs text-xs leading-relaxed text-white/70">{videoState.error}</p>
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      disabled={videoState.refreshing}
                      onClick={() => void startVideoPlayback(true)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                    >
                      <RefreshCw className={`size-3.5 ${videoState.refreshing ? "animate-spin" : ""}`} />
                      {videoState.refreshing ? "正在获取…" : "换一条地址试试"}
                    </button>
                    <a
                      href={visual.video.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/25 bg-white/10 px-3 text-xs font-medium text-white hover:bg-white/20"
                    >
                      <ExternalLink className="size-3.5" />在原站打开
                    </a>
                  </div>
                </div>
              ) : videoState.kind === "iframe" ? (
                <iframe
                  key={videoState.reloadToken}
                  src={videoState.streamUrl}
                  title={wb.mask(item.title)}
                  allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
                  allowFullScreen
                  referrerPolicy="no-referrer"
                  className="size-full border-0"
                  data-testid="item-video-player"
                />
              ) : (
                <video
                  key={videoState.reloadToken}
                  src={videoState.streamUrl}
                  poster={effectiveCoverSrc ?? undefined}
                  controls
                  autoPlay
                  playsInline
                  className="size-full bg-black object-contain"
                  data-testid="item-video-player"
                  onLoadedData={() => {
                    videoAutoRenewedRef.current = false;
                    setVideoState((s) => (s.error ? { ...s, error: "" } : s));
                  }}
                  onError={() => {
                    void handleNativeVideoError();
                  }}
                />
              )}
              <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1.5">
                {visual.video.kind === "cdn" && (
                  <button
                    type="button"
                    disabled={videoState.refreshing}
                    onClick={() => void startVideoPlayback(true)}
                    aria-label="刷新 CDN 播放地址"
                    title="换一条 CDN 地址"
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-black/70 px-2 text-[11px] font-medium text-white backdrop-blur-xs transition-colors hover:bg-black/85 disabled:opacity-50"
                  >
                    <RefreshCw className={`size-3 ${videoState.refreshing ? "animate-spin" : ""}`} />换地址
                  </button>
                )}
                {videoState.streamUrl && (
                  <button
                    type="button"
                    onClick={() => setVideoModalOpen(true)}
                    aria-label="放大播放视频"
                    title="放大播放"
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-black/70 px-2 text-[11px] font-medium text-white backdrop-blur-xs transition-colors hover:bg-black/85"
                  >
                    <Expand className="size-3" />放大
                  </button>
                )}
                <a
                  href={visual.video.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="在原平台打开"
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-black/70 px-2 text-[11px] font-medium text-white backdrop-blur-xs transition-colors hover:bg-black/85"
                >
                  <ExternalLink className="size-3" />原站
                </a>
                <button
                  type="button"
                  onClick={closeVideoPlayback}
                  aria-label="收起回到封面图"
                  title="收起回到封面图"
                  className="inline-flex size-7 items-center justify-center rounded-lg bg-black/70 text-white backdrop-blur-xs transition-colors hover:bg-black/85"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (visual.video) {
                  void startVideoPlayback(false);
                } else {
                  setCoverPreviewOpen(true);
                }
              }}
              className="group relative flex size-full items-center justify-center text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary"
              aria-label={visual.video ? `${visual.video.label} ${wb.mask(item.title)}` : `预览封面 ${wb.mask(visual.coverAlt)}`}
            >
              {effectiveCoverSrc ? (
                <>
                  <img
                    src={effectiveCoverSrc}
                    alt=""
                    aria-hidden
                    referrerPolicy="no-referrer"
                    className="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-35 blur-xl"
                  />
                  <img
                    src={effectiveCoverSrc}
                    alt={wb.mask(visual.coverAlt)}
                    referrerPolicy="no-referrer"
                    className="relative z-[1] h-full w-auto max-w-full object-contain transition-transform duration-300 group-hover:scale-[1.02]"
                  />
                </>
              ) : (
                <div className="flex size-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-900 to-slate-800 text-white/80">
                  <span className="text-xs font-medium">{visual.video?.label ?? "点击播放原视频"}</span>
                </div>
              )}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] h-14 bg-gradient-to-t from-black/60 to-transparent" />
              {visual.video && (
                <span
                  data-testid="item-cover-play-btn"
                  className="pointer-events-none absolute left-1/2 top-1/2 z-[3] inline-flex size-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/60 text-white shadow-lg ring-1 ring-white/30 backdrop-blur-xs transition-transform duration-200 group-hover:scale-110 group-hover:bg-black/75"
                >
                  <Play className="ml-0.5 size-5 fill-current" />
                </span>
              )}
              {(visual.schedule || visual.platforms.length > 0) && (
                <div className="pointer-events-none absolute bottom-2 left-2.5 z-[3] flex flex-wrap items-center gap-1.5">
                  {visual.schedule && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] font-medium text-white backdrop-blur-xs">
                      <Calendar className="size-3" />
                      {visual.schedule}
                    </span>
                  )}
                  {visual.platforms.map((p) => (
                    <span key={p} className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-medium text-foreground">
                      {p}
                    </span>
                  ))}
                </div>
              )}
              <span className="pointer-events-none absolute right-2.5 top-2.5 z-[3] inline-flex items-center gap-1 rounded-lg bg-black/55 px-2 py-1 text-[11px] font-medium text-white backdrop-blur-xs">
                {visual.video ? (
                  <>
                    <Play className="size-3 fill-current" />点开播放
                  </>
                ) : (
                  <Expand className="size-3.5" />
                )}
              </span>
            </button>
          )}
          {effectiveCoverSrc && !visual.video && (
            <ImagePreviewDialog
              images={item.images?.length ? item.images : [{ name: visual.coverAlt, dataUrl: effectiveCoverSrc }]}
              index={coverPreviewOpen ? 0 : null}
              onClose={() => setCoverPreviewOpen(false)}
              onIndexChange={() => undefined}
              title={wb.mask(item.title)}
            />
          )}
          {visual.video && (
            <DialogPrimitive.Root open={videoModalOpen} onOpenChange={setVideoModalOpen}>
              <DialogPrimitive.Portal>
                <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs" />
                <DialogPrimitive.Content
                  className={`fixed left-1/2 top-1/2 z-50 flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-white/15 bg-black shadow-2xl ${
                    visual.video.aspect === "portrait"
                      ? "h-[82dvh] w-[min(92vw,420px)]"
                      : "w-[min(94vw,860px)] aspect-video"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-black/90 px-3.5 py-2 text-xs text-white">
                    <DialogPrimitive.Title className="min-w-0 truncate font-medium">
                      {wb.mask(item.title)}
                    </DialogPrimitive.Title>
                    <div className="flex shrink-0 items-center gap-2">
                      {visual.video.kind === "cdn" && (
                        <button
                          type="button"
                          disabled={videoState.refreshing}
                          onClick={() => void startVideoPlayback(true)}
                          className="inline-flex items-center gap-1 rounded-md bg-white/10 px-2 py-1 text-[11px] text-white/90 hover:bg-white/20 disabled:opacity-50"
                        >
                          <RefreshCw className={`size-3 ${videoState.refreshing ? "animate-spin" : ""}`} />换地址
                        </button>
                      )}
                      <a
                        href={visual.video.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-md bg-white/10 px-2 py-1 text-[11px] text-white/90 hover:bg-white/20"
                      >
                        <ExternalLink className="size-3" />原站打开
                      </a>
                      <DialogPrimitive.Close asChild>
                        <button
                          type="button"
                          aria-label="关闭视频弹窗"
                          className="inline-flex size-7 items-center justify-center rounded-md bg-white/10 text-white hover:bg-white/20"
                        >
                          <X className="size-4" />
                        </button>
                      </DialogPrimitive.Close>
                    </div>
                  </div>
                  <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
                    {videoModalOpen && videoState.streamUrl &&
                      (videoState.kind === "iframe" ? (
                        <iframe
                          key={videoState.reloadToken}
                          src={videoState.streamUrl}
                          title={wb.mask(item.title)}
                          allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
                          allowFullScreen
                          referrerPolicy="no-referrer"
                          className="size-full border-0"
                        />
                      ) : (
                        <video
                          key={videoState.reloadToken}
                          src={videoState.streamUrl}
                          poster={effectiveCoverSrc ?? undefined}
                          controls
                          autoPlay
                          playsInline
                          className="size-full max-h-full bg-black object-contain"
                          onError={() => {
                            void handleNativeVideoError();
                          }}
                        />
                      ))}
                  </div>
                </DialogPrimitive.Content>
              </DialogPrimitive.Portal>
            </DialogPrimitive.Root>
          )}
        </div>
      )}
      <div className="flex flex-1 flex-col p-3.5 sm:p-4">
      <div className={isGallery ? "flex flex-col gap-2" : "flex flex-col gap-2 sm:flex-row sm:items-start"}>
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span className={`mt-1.5 size-2 shrink-0 rounded-full ${dot}`} aria-hidden />
          <p className="min-w-0 flex-1 font-medium leading-snug">
            {!single && <span className="mr-1.5 text-xs font-normal text-muted-foreground">{index + 1}</span>}
            {wb.mask(item.title)}
            {item.edited && (
              <span className="ml-2 inline-block whitespace-nowrap rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">
                你改的
              </span>
            )}
            {showItemEngineBadge && item.engineLabel && (
              <span
                data-testid="item-engine-badge"
                className={`ml-2 inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-normal ${
                  item.engineLabel.includes("Antigravity")
                    ? "border-primary/30 bg-primary-soft text-primary"
                    : "border-border bg-muted/60 text-muted-foreground"
                }`}
              >
                {item.engineLabel.includes("Antigravity") ? <Laptop className="size-2.5" /> : <Sparkles className="size-2.5" />}
                {item.engineLabel}
              </span>
            )}
            {gaps > 0 && (
              <span className="ml-2 inline-block whitespace-nowrap rounded-full bg-attention-soft px-1.5 py-0.5 text-[11px] font-normal text-attention-foreground">
                {gaps} 处待补充
              </span>
            )}
            {item.refs && (
              <SourceBadge
                subject="这一条"
                none={{
                  label: "未引用资料",
                  text: "这一条没有引用知识库里的资料：依据的是你说的话、前面确认过的成果，或者 AI 自己的推断，请你核对。",
                }}
                basis={{ from: item.refs.length ? "material" : "guess", sources: item.refs }}
              />
            )}
          </p>
        </div>
        {mode === "view" && (
          <span className={`flex shrink-0 flex-wrap items-center gap-1.5 ${isGallery ? "justify-start" : "sm:justify-end sm:gap-1"}`}>
            {item.body.trim().length > 0 && (
              <button
                type="button"
                data-testid="item-copy-btn"
                title="一键复制纯文案（自动剔除底部发布备注）"
                onClick={() => void handleCopyBody()}
                className={`inline-flex min-h-8 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-0 sm:px-2 sm:py-0.5 sm:text-[11px] ${
                  copied
                    ? "border-success/50 bg-success/10 text-success"
                    : "border-primary/35 bg-primary-soft/50 text-primary hover:bg-primary-soft"
                }`}
              >
                {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                {copied ? "已复制" : "一键复制文案"}
              </button>
            )}
            {hasPrevVersion && (
              <button
                type="button"
                data-testid="item-prev-diff-toggle"
                aria-pressed={showPrevDiff}
                onClick={() => setShowPrevDiff((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                  showPrevDiff
                    ? "border-primary bg-primary-soft text-primary"
                    : "border-border bg-card text-muted-foreground hover:border-primary/50 hover:text-primary"
                }`}
              >
                <GitCompareArrows className="size-3" />
                {showPrevDiff ? "收起对比" : "对比上一版"}
              </button>
            )}
            {canEdit && hasPrevVersion && (
              <button
                type="button"
                data-testid="item-restore-prev"
                disabled={wb.busy}
                title="恢复为改稿前的上一版"
                onClick={() =>
                  void wb.act({ type: "restoreItemPrev", stepId, itemId: item.id }).then((ok) => {
                    if (ok) {
                      setShowPrevDiff(false);
                      toast.success("已恢复到上一版");
                    }
                  })
                }
                className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground hover:border-attention/60 hover:text-foreground disabled:opacity-50"
              >
                <RotateCcw className="size-3" />
                恢复上一版
              </button>
            )}
            {canEdit && gaps > 0 && wb.userId && (
              <button
                type="button"
                aria-label={`补上 ${item.title} 的待补充`}
                onClick={() => {
                  setFill(true);
                  setMode("ai");
                }}
                className="rounded-full border border-attention/40 bg-card px-2 py-0.5 text-xs hover:border-primary hover:text-primary"
              >
                补上
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                aria-label={`修改 ${item.title}`}
                title="修改"
                onClick={() => {
                  setD({ title: item.title, body: item.body });
                  setMode("edit");
                }}
                className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-primary sm:size-auto sm:p-1"
              >
                <Pencil className="size-3.5" />
              </button>
            )}
            {canEdit && wb.userId && (
              <button
                type="button"
                aria-label={`让 AI 改 ${item.title}`}
                title="让 AI 改这一张"
                onClick={() => {
                  setFill(false);
                  setMode("ai");
                }}
                className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-primary sm:size-auto sm:p-1"
              >
                <Sparkles className="size-3.5" />
              </button>
            )}
            {pics && !picsOpen && !item.images?.length && (wb.task.status === "running" || wb.task.status === "waiting") && (
              <button
                type="button"
                data-testid="item-open-images"
                aria-label={`给 ${wb.mask(item.title)} 配图`}
                title="需要时再加配图"
                onClick={() => setPicsOpen(true)}
                className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-primary sm:size-auto sm:p-1"
              >
                <ImagePlus className="size-3.5" />
              </button>
            )}
            {!wb.task.sample && wb.userId && item.body.trim().length > 0 && (
              <button
                type="button"
                data-testid="item-save-exemplar"
                disabled={wb.busy}
                title="作为标杆样张记进待确认调优"
                onClick={async () => {
                  const stTitle = wb.task.steps.find((x) => x.id === stepId)?.title ?? "";
                  const saved = await wb.saveMemory({
                    rule: `保留「${item.title}」的写法与结构节奏`,
                    rationale: "机主标记为标杆样张，待编辑微调后生效",
                    category: "表达语气",
                    signal: "positive",
                    exemplarRef: `task:${wb.currentId}:${stepId}:${item.id}`,
                    exemplarSnippet: plainText(item.body).slice(0, 800),
                    taskId: wb.currentId,
                    target: "preference",
                    status: "pending",
                    playbookId: wb.task.playbookId,
                    playbookTitle: wb.task.playbookTitle,
                    stepId,
                    stepTitle: stTitle,
                  });
                  if (saved) toast.success("已提交为待确认标杆样张，可在下方调优卡编辑确认");
                }}
                className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground hover:border-success/50 hover:text-success"
              >
                留作样张
              </button>
            )}
            {canEdit && !single && (
              <button
                type="button"
                aria-label={`${item.ok ? "取消确认" : "确认"} ${item.title}`}
                aria-pressed={item.ok}
                title={item.ok ? "已看过，点一下取消" : "这一张没问题"}
                disabled={wb.busy}
                onClick={() => void wb.act({ type: "checkItem", stepId, itemId: item.id, ok: !item.ok })}
                className={`rounded-md p-1 hover:bg-muted ${item.ok ? "text-success" : "text-muted-foreground hover:text-success"}`}
              >
                <Check className="size-3.5" />
              </button>
            )}
          </span>
        )}
      </div>

      {mode === "view" && showPrevDiff && item.prevBody && (
        <div className="mt-3 rounded-xl border border-border bg-card p-3" data-testid="item-prev-diff-panel">
          <div className="mb-2 flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">与上一版对比（红删 / 绿增）</span>
            <button
              type="button"
              onClick={() => setShowPrevDiff(false)}
              className="text-muted-foreground hover:text-foreground"
            >
              收起
            </button>
          </div>
          <InlineDiffView before={item.prevBody} after={item.body} mask={wb.mask} />
        </div>
      )}

      {mode === "edit" ? (
        <div className="mt-3 space-y-2">
          <input
            aria-label="这张卡的标题"
            value={d.title}
            maxLength={300}
            onChange={(e) => setD({ ...d, title: e.target.value })}
            className="w-full rounded-lg border border-input bg-card px-3 py-1.5 text-sm outline-hidden focus:border-primary"
          />
          <DocArea compact editable value={item.body} onChange={(body) => setD((x) => ({ ...x, body }))} label="这张卡的正文" />
          <div className="flex gap-2">
            <Button size="sm" disabled={wb.busy || !d.title.trim()} onClick={() => void save(d.body, d.title.trim())}>
              保存这一张
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setMode("view")}>
              取消
            </Button>
          </div>
        </div>
      ) : (
        <>
          {((!showHeroCover && (visual.schedule || visual.platforms.length > 0)) || visual.links.length > 0) && (
            <div className={`mt-2 flex flex-wrap items-center gap-1.5 ${isGallery ? "" : "sm:pl-4"}`} data-testid="item-visual-meta">
              {!showHeroCover && visual.schedule && (
                <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground/85">
                  <Calendar className="size-3 text-primary" />
                  {visual.schedule}
                </span>
              )}
              {!showHeroCover && visual.platforms.map((p) => (
                <span key={p} className="rounded-full bg-muted/70 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {p}
                </span>
              ))}
              {visual.links.map((lk) => (
                <a
                  key={lk.url}
                  href={lk.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="item-source-link"
                  className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary-soft/50 px-2.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary-soft"
                >
                  <ExternalLink className="size-3" />
                  {lk.label}
                </a>
              ))}
            </div>
          )}

          {compareView && !rawOpen ? (
            isGallery ? (
              <div className="mt-3 space-y-2.5" data-testid="item-compare-view">
                <div className="rounded-lg bg-muted/45 px-3 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-muted-foreground">{wb.mask(compareView.referenceHeading)}</span>
                    {compareView.referenceMeta && (
                      <span className="text-[11px] text-muted-foreground">{wb.mask(compareView.referenceMeta)}</span>
                    )}
                  </div>
                  {compareView.referenceHeadline && (
                    <p className="mt-1 text-xs font-medium text-foreground/90">
                      原标题：{wb.mask(compareView.referenceHeadline)}
                    </p>
                  )}
                  {compareView.referenceHook && (
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      原开头：{wb.mask(compareView.referenceHook)}
                    </p>
                  )}
                  <div className="mt-1.5">
                    <button
                      type="button"
                      onClick={() => setRefScriptOpen((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                    >
                      <ChevronDown className={`size-3 transition-transform ${refScriptOpen ? "rotate-180" : ""}`} />
                      {refScriptOpen ? "收起完整原稿" : "查看完整原稿"}
                    </button>
                    {refScriptOpen && (
                      <p className="mt-1.5 whitespace-pre-wrap break-words rounded-md bg-background/80 p-2.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                        <PlaceholderText text={wb.mask(compareView.referenceScript)} />
                      </p>
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-primary/25 bg-primary-soft/20 px-3 py-2.5" data-testid="item-rewrite-column">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-primary">{wb.mask(compareView.rewriteHeading)}</span>
                    <button
                      type="button"
                      data-testid="toggle-rewrite-diff"
                      aria-pressed={showRewriteDiff}
                      onClick={() => setShowRewriteDiff((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      <span className="inline-block size-2 rounded-xs bg-emerald-500/45 ring-1 ring-emerald-500" aria-hidden />
                      {showRewriteDiff ? "绿底标改写：开" : "绿底标改写：关"}
                    </button>
                  </div>
                  {compareView.rewriteHeadline && (
                    <p className="mt-1 text-sm font-semibold leading-snug text-foreground">
                      {wb.mask(compareView.rewriteHeadline)}
                    </p>
                  )}
                  {compareView.rewriteHook && (
                    <p className="mt-1 text-xs font-medium leading-relaxed text-primary/90">
                      开头：{wb.mask(compareView.rewriteHook)}
                    </p>
                  )}
                  <div
                    data-testid="rewrite-highlight-body"
                    className={`mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/95 [overflow-wrap:anywhere] ${open || single ? "" : "line-clamp-5"}`}
                  >
                    <RewriteHighlightText spans={rewriteHighlights} highlight={showRewriteDiff} />
                  </div>
                  {compareView.rewriteNotes.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 border-t border-primary/15 pt-1.5 text-[11px] text-muted-foreground">
                      {compareView.rewriteNotes.map((n) => (
                        <span key={n.label}><strong className="font-medium text-foreground/80">{wb.mask(n.label)}</strong>：{wb.mask(n.value)}</span>
                      ))}
                    </div>
                  )}
                </div>

                {compareView.extraSections.length > 0 && (
                  <div className="overflow-hidden rounded-lg border border-border/70">
                    <CompareExtraSections sections={compareView.extraSections} mask={wb.mask} />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 pt-0.5 text-xs text-muted-foreground">
                  {!single && (compareView.rewriteScript.length > 160 || compareView.rewriteScript.split("\n").length > 4) && (
                    <button
                      type="button"
                      onClick={() => setOpen(!open)}
                      className="inline-flex items-center gap-1 hover:text-primary"
                    >
                      <ChevronDown className={`size-3 transition-transform ${open ? "rotate-180" : ""}`} />
                      {open ? "收起逐字稿" : "展开完整逐字稿"}
                    </button>
                  )}
                  <button type="button" onClick={() => setRawOpen(true)} className="hover:text-primary">
                    查看完整原文
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-2" data-testid="item-compare-view">
                <div className="overflow-hidden rounded-xl border border-border/80 bg-background/60">
                  <div className="grid grid-cols-1 divide-y divide-border/70 md:grid-cols-2 md:divide-x md:divide-y-0">
                    <div className="min-w-0 bg-muted/20 p-3.5" data-testid="item-reference-column">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2 text-xs">
                        <span className="font-medium text-muted-foreground">{wb.mask(compareView.referenceHeading)}</span>
                        {compareView.referenceMeta && (
                          <span className="truncate text-[11px] text-muted-foreground">{wb.mask(compareView.referenceMeta)}</span>
                        )}
                      </div>
                      {compareView.referenceHeadline && (
                        <p className="mt-2 text-xs font-medium text-foreground/85">{wb.mask(compareView.referenceHeadline)}</p>
                      )}
                      <p className={`mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere] ${refScriptOpen || compareView.referenceScript.length <= 420 ? "" : "line-clamp-8"}`}>
                        <PlaceholderText text={wb.mask(compareView.referenceScript)} />
                      </p>
                      {compareView.referenceScript.length > 420 && (
                        <button
                          type="button"
                          onClick={() => setRefScriptOpen((v) => !v)}
                          className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                        >
                          <ChevronDown className={`size-3 transition-transform ${refScriptOpen ? "rotate-180" : ""}`} />
                          {refScriptOpen ? "收起完整原稿" : `展开完整原稿（${compareView.referenceScript.length} 字）`}
                        </button>
                      )}
                    </div>

                    <div className="min-w-0 p-3.5" data-testid="item-rewrite-column">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">{wb.mask(compareView.rewriteHeading)}</span>
                          <span className="text-[11px] text-muted-foreground">白底留原句 · 绿底标改写</span>
                        </div>
                        <button
                          type="button"
                          data-testid="toggle-rewrite-diff"
                          aria-pressed={showRewriteDiff}
                          onClick={() => setShowRewriteDiff((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-foreground hover:border-primary/50"
                        >
                          <span className="inline-block size-2 rounded-xs bg-emerald-500/45 ring-1 ring-emerald-500" aria-hidden />
                          {showRewriteDiff ? "绿底标改写：开" : "绿底标改写：关"}
                        </button>
                      </div>
                      {compareView.rewriteHeadline && (
                        <p className="mt-2 text-sm font-semibold leading-snug text-foreground">
                          {wb.mask(compareView.rewriteHeadline)}
                        </p>
                      )}
                      {compareView.rewriteHook && (
                        <p className="mt-1 text-xs font-medium leading-relaxed text-primary/90">
                          开头：{wb.mask(compareView.rewriteHook)}
                        </p>
                      )}
                      <div
                        data-testid="rewrite-highlight-body"
                        className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]"
                      >
                        <RewriteHighlightText spans={rewriteHighlights} highlight={showRewriteDiff} />
                      </div>
                      {compareView.rewriteNotes.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                          {compareView.rewriteNotes.map((n) => (
                            <span key={n.label}><strong className="font-medium text-foreground/80">{wb.mask(n.label)}</strong>：{wb.mask(n.value)}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <CompareExtraSections sections={compareView.extraSections} mask={wb.mask} />
                </div>

                <div className="flex items-center justify-end text-xs text-muted-foreground">
                  <button type="button" onClick={() => setRawOpen(true)} className="hover:text-primary">
                    查看完整原文
                  </button>
                </div>
              </div>
            )
          ) : (
            <>
              {hasCompareVisual && rawOpen && (
                <div className="mt-2 sm:pl-4">
                  <button
                    type="button"
                    onClick={() => setRawOpen(false)}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    切回直观对照卡片
                  </button>
                </div>
              )}
              {open || !long || single || rawOpen ? (
                <DocArea compact value={wb.mask(item.body)} className={`mt-1 ${isGallery ? "" : "sm:pl-1"}`} label={item.title} />
              ) : (
                <p className={`mt-2 line-clamp-4 whitespace-pre-wrap leading-relaxed ${isGallery ? "" : "sm:pl-4"}`}>
                  <PlaceholderText text={plainText(wb.mask(item.body))} />
                </p>
              )}
              {long && !single && !rawOpen && (
                <button
                  type="button"
                  onClick={() => setOpen(!open)}
                  className={`mt-1.5 inline-flex min-h-8 items-center gap-1 text-xs text-muted-foreground hover:text-primary sm:mt-1 sm:min-h-0 ${isGallery ? "" : "sm:ml-4"}`}
                >
                  <ChevronDown className={`size-3 transition-transform ${open ? "rotate-180" : ""}`} />
                  {open ? "收起" : "展开全文"}
                </button>
              )}
            </>
          )}
        </>
      )}

      {((pics && picsOpen) || !!item.images?.length) &&
        mode !== "edit" &&
        (wb.task.status === "running" || wb.task.status === "waiting" || !!item.images?.length) && (
          <div className="sm:pl-4">
            <ItemImages
              stepId={stepId}
              itemId={item.id}
              title={wb.mask(item.title)}
              images={item.images ?? []}
              ask={!!item.imagesAsk}
              small
              locked={wb.task.status !== "running" && wb.task.status !== "waiting"}
            />
          </div>
        )}

      {(mode === "ai" || activeReviseJob) && (
        <div className="mt-3">
          {activeReviseJob ? (
            <div className="space-y-2 rounded-xl border border-primary/25 bg-primary-soft/60 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-primary" role="status">
                  <Loader2 className="size-3.5 shrink-0 animate-spin" />
                  <span>
                    {activeReviseJob.status === "queued"
                      ? activeReviseJob.queueReason || "Antigravity 排队改卡中…"
                      : activeReviseJob.progress || "Antigravity 正在修改这张卡片…"}
                    {activeReviseJob.conversationId && activeReviseJob.conversationId !== wb.currentId && (
                      <span className="ml-1.5 rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        会话 {activeReviseJob.conversationId.slice(0, 8)}
                      </span>
                    )}
                  </span>
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    disabled={takeover.cancelling}
                    onClick={() => void takeover.cancel()}
                  >
                    中止
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2 text-xs"
                    disabled={takeover.cancelling}
                    onClick={async () => {
                      const savedReq = extractReviseInstruction(activeReviseJob.prompt || ask);
                      await takeover.cancel({ silent: true });
                      setMode("ai");
                      setAsk(savedReq);
                      void rewrite(savedReq, refIds, refImages, true);
                    }}
                  >
                    仅这次改用内置 DeepSeek
                  </Button>
                </div>
              </div>
              {activeReviseJob.prompt && (
                <p className="line-clamp-2 rounded bg-background/60 px-2 py-1 text-[11px] text-muted-foreground">
                  你的要求：{extractReviseInstruction(activeReviseJob.prompt)}
                </p>
              )}
            </div>
          ) : ai.proposal !== null ? (
            <div
              className="space-y-3 rounded-xl border border-primary/30 bg-card p-3.5 shadow-xs"
              data-testid="item-revise-preview"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground">AI 改好的新版，看过再采用</span>
                    {ai.engineLabel && (
                      <span className="rounded-full border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {ai.engineLabel}
                      </span>
                    )}
                  </div>
                  {ai.note && <p className="text-xs text-muted-foreground">{wb.mask(ai.note)}</p>}
                </div>
                <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                  {(
                    [
                      ["diff", "差异对比"],
                      ["preview", "成稿预览"],
                      ["edit", "手动微调"],
                    ] as const
                  ).map(([tabId, label]) => (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => setPreviewTab(tabId)}
                      className={`rounded-md px-2 py-1 text-xs transition-colors ${
                        previewTab === tabId
                          ? "bg-background font-medium text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {previewTab === "diff" ? (
                <InlineDiffView before={item.body} after={ai.proposal} mask={wb.mask} />
              ) : previewTab === "preview" && proposalParts ? (
                <div className="space-y-2.5">
                  <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-background/70 p-3 text-sm leading-relaxed">
                    {wb.mask(proposalParts.main)}
                  </div>
                  {proposalParts.meta && (
                    <div className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
                      {wb.mask(proposalParts.meta)}
                    </div>
                  )}
                </div>
              ) : (
                <Textarea
                  aria-label="AI 改好的内容"
                  value={ai.proposal}
                  onChange={(e) => setAi({ ...ai, proposal: e.target.value })}
                  className="min-h-44 bg-background leading-relaxed"
                />
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button
                  size="sm"
                  disabled={wb.busy}
                  onClick={() => void save(ai.proposal ?? "", undefined, ai.engineLabel || undefined)}
                >
                  <Check className="size-3.5" />
                  采用新版
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={ai.busy}
                  onClick={() => {
                    const retryInstruction = `换一个更直接的切入角度重写，严禁流水账、不要与原版雷同。${ask.trim() ? `原要求：${ask.trim()}` : ""}`;
                    void rewrite(retryInstruction, refIds, refImages, false, "rewrite");
                  }}
                >
                  <Sparkles className="size-3.5" />
                  换个角度重写
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAi({ busy: false, status: "", proposal: null, note: "", engineLabel: "" });
                    setMode("view");
                  }}
                >
                  放弃
                </Button>
              </div>
            </div>
          ) : ai.busy ? (
            <p className="flex items-center gap-2 rounded-xl border border-primary/25 bg-primary-soft/60 p-3 text-xs text-primary" role="status">
              <Loader2 className="size-3.5 animate-spin" />
              {ai.status}
            </p>
          ) : (
            <div className="rounded-xl border border-border bg-card p-3 shadow-2xs">
              {fill ? (
                <p className="mb-2 text-xs text-primary">
                  把答案写在下面，或直接引用知识库 / 附图片；AI 只补【待补充】的地方，你看过再采用。
                </p>
              ) : (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-foreground">让 AI 改这一张</span>
                  <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
                    <button
                      type="button"
                      onClick={() => setReviseMode("rewrite")}
                      className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                        reviseMode === "rewrite"
                          ? "bg-background font-medium text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      实质重写
                    </button>
                    <button
                      type="button"
                      onClick={() => setReviseMode("polish")}
                      className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                        reviseMode === "polish"
                          ? "bg-background font-medium text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      轻度润色
                    </button>
                  </div>
                </div>
              )}
              <SupplementComposer
                compact
                label={fill ? "待补充的答案" : "想怎么改这一张"}
                placeholder={
                  fill
                    ? "例如：客单价 399，活动到月底；也可以直接引用知识库或附截图"
                    : "说清楚想怎么改这一张，也可引用知识库或附截图"
                }
                value={ask}
                onChange={setAsk}
                materialIds={refIds}
                onMaterialIds={setRefIds}
                images={refImages}
                onImages={setRefImages}
                {...(fill ? {} : { chips: ITEM_CHIPS })}
                maxLength={1800}
              />
              <div className="mt-2 flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={!ask.trim() && !refIds.length && !refImages.length}
                  onClick={() => void rewrite(ask)}
                >
                  {fill ? "补上" : reviseMode === "rewrite" ? "实质重写" : "轻度润色"}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setMode("view")}>
                  取消
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {!activeReviseJob && mode === "view" && latestReviseJob && latestReviseJob.id !== dismissedJobId && latestReviseJob.status === "failed" && (
        <div className="mt-3 space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs" role="alert">
          <div className="flex items-start justify-between gap-2">
            <span className="font-medium text-amber-800 dark:text-amber-200">
              上次 Antigravity 改卡未成功：{latestReviseJob.error || "外部会话执行失败"}
            </span>
            <button
              type="button"
              onClick={() => setDismissedJobId(latestReviseJob.id)}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label="收起改卡失败提示"
            >
              收起
            </button>
          </div>
          {latestReviseJob.prompt && (
            <p className="rounded bg-background/70 px-2 py-1 text-[11px] text-foreground/80">
              已保留你的要求：{extractReviseInstruction(latestReviseJob.prompt)}
            </p>
          )}
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                const req = extractReviseInstruction(latestReviseJob.prompt || "");
                setAsk(req);
                setMode("ai");
                void rewrite(req, [], [], false);
              }}
            >
              重新发给 Antigravity
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                const req = extractReviseInstruction(latestReviseJob.prompt || "");
                setAsk(req);
                setMode("ai");
                void rewrite(req, [], [], true);
              }}
            >
              仅这次改用内置 DeepSeek 重试
            </Button>
          </div>
        </div>
      )}

      {!activeReviseJob && mode === "view" && latestReviseJob && latestReviseJob.status === "done" && latestReviseJob.conversationId && latestReviseJob.conversationId !== wb.currentId && (
        <div className="mt-2 flex flex-wrap items-center gap-2 pl-4 text-[11px] text-muted-foreground">
          <span>上次由 Antigravity 会话</span>
          <button
            type="button"
            title={`点击复制完整 Antigravity 会话 ID：${latestReviseJob.conversationId}`}
            onClick={() => {
              void navigator.clipboard?.writeText(latestReviseJob.conversationId);
              toast.success(`已复制 Antigravity 会话 ID（${latestReviseJob.conversationId.slice(0, 8)}）`);
            }}
            className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:border-primary"
          >
            {latestReviseJob.conversationId.slice(0, 8)}
          </button>
          <span>完成改写（改稿记录已同步到右侧「步骤与 AI 对话」）</span>
        </div>
      )}
      </div>
    </li>
  );
}
