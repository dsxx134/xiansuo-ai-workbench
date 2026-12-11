// 成果配图全屏预览弹层：支持手机端左右滑动切图、单图一键保存、多图一键全部保存与长按原生存相册。
import { useEffect, useRef, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ChevronLeft, ChevronRight, Download, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { saveImagesToDevice, type ImageSaveResult } from "@/lib/image-save";
import type { ImageRef } from "@/lib/workbench-engine";

export function notifyImageSaveOutcome(res: ImageSaveResult, countLabel?: string): void {
  if (res.outcome === "shared") {
    toast.success(res.count > 1 ? `已调起系统面板，可点「存储 ${res.count} 张图像」进相册` : "已调起系统面板，可点「存储图像」进相册");
  } else if (res.outcome === "downloaded") {
    toast.success(countLabel || (res.count > 1 ? `已开始保存全部 ${res.count} 张图片` : "已保存图片"));
  } else if (res.outcome === "wechat_longpress") {
    toast.info("微信内置浏览器不支持直接保存，请长按大图点「保存到手机」");
  } else if (res.outcome === "failed") {
    toast.error("保存没有成功，可点开大图长按保存");
  }
}

export function ImagePreviewDialog({
  images,
  index,
  title,
  onClose,
  onIndexChange,
}: {
  images: readonly ImageRef[];
  index: number | null;
  title?: string | undefined;
  onClose: () => void;
  onIndexChange: (nextIndex: number) => void;
}) {
  const open = index !== null && images.length > 0;
  const safeIdx = open ? Math.max(0, Math.min(images.length - 1, index)) : 0;
  const current = open ? images[safeIdx] : null;
  const [savingMode, setSavingMode] = useState<"one" | "all" | null>(null);
  const touchStartX = useRef<number | null>(null);

  const hasPrev = safeIdx > 0;
  const hasNext = safeIdx < images.length - 1;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && safeIdx > 0) {
        e.preventDefault();
        onIndexChange(safeIdx - 1);
      } else if (e.key === "ArrowRight" && safeIdx < images.length - 1) {
        e.preventDefault();
        onIndexChange(safeIdx + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, safeIdx, images.length, onIndexChange]);

  const handleSaveOne = async () => {
    if (!current || savingMode) return;
    setSavingMode("one");
    try {
      const res = await saveImagesToDevice([current], { title });
      notifyImageSaveOutcome(res);
    } finally {
      setSavingMode(null);
    }
  };

  const handleSaveAll = async () => {
    if (!images.length || savingMode) return;
    setSavingMode("all");
    try {
      const res = await saveImagesToDevice(images, { title });
      notifyImageSaveOutcome(res);
    } finally {
      setSavingMode(null);
    }
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/92 backdrop-blur-xs data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          data-testid="image-preview-dialog"
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex h-[100dvh] w-screen flex-col justify-between bg-transparent p-0 text-white outline-hidden"
        >
          <DialogPrimitive.Title className="sr-only">
            {current ? `预览配图：${current.name}` : "预览配图"}
          </DialogPrimitive.Title>

          {/* 顶部栏：页码 + 文件名 + 大触控关闭 */}
          <div className="flex items-center justify-between gap-3 bg-gradient-to-b from-black/80 to-transparent px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
            <div className="min-w-0">
              <p className="text-sm font-medium tabular-nums" data-testid="image-preview-counter">
                {safeIdx + 1} / {images.length}
              </p>
              {current && (
                <p className="truncate text-xs text-white/70">{current.name}</p>
              )}
            </div>
            <button
              type="button"
              data-testid="image-preview-close"
              aria-label="关闭图片预览"
              onClick={onClose}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25 active:scale-95"
            >
              <X className="size-5" />
            </button>
          </div>

          {/* 中央大图区：支持左右滑动切图与移动端长按存相册 */}
          <div
            className="relative flex min-h-0 flex-1 items-center justify-center px-3 py-2 sm:px-14"
            onTouchStart={(e) => {
              touchStartX.current = e.touches[0]?.clientX ?? null;
            }}
            onTouchEnd={(e) => {
              const start = touchStartX.current;
              touchStartX.current = null;
              const end = e.changedTouches[0]?.clientX;
              if (start === null || end === undefined) return;
              const delta = end - start;
              if (delta > 45 && hasPrev) onIndexChange(safeIdx - 1);
              else if (delta < -45 && hasNext) onIndexChange(safeIdx + 1);
            }}
          >
            {images.length > 1 && (
              <button
                type="button"
                data-testid="image-preview-prev"
                aria-label="上一张图片"
                disabled={!hasPrev}
                onClick={() => hasPrev && onIndexChange(safeIdx - 1)}
                className="absolute left-2 z-10 inline-flex size-11 items-center justify-center rounded-full bg-black/55 text-white transition-colors hover:bg-black/80 disabled:opacity-25 sm:left-4"
              >
                <ChevronLeft className="size-6" />
              </button>
            )}

            {current && (
              <img
                src={current.dataUrl}
                alt={`大图预览：${current.name}`}
                data-testid="image-preview-img"
                className="max-h-[68dvh] max-w-full rounded-lg object-contain shadow-2xl"
                style={{ WebkitTouchCallout: "default" }}
              />
            )}

            {images.length > 1 && (
              <button
                type="button"
                data-testid="image-preview-next"
                aria-label="下一张图片"
                disabled={!hasNext}
                onClick={() => hasNext && onIndexChange(safeIdx + 1)}
                className="absolute right-2 z-10 inline-flex size-11 items-center justify-center rounded-full bg-black/55 text-white transition-colors hover:bg-black/80 disabled:opacity-25 sm:right-4"
              >
                <ChevronRight className="size-6" />
              </button>
            )}
          </div>

          {/* 底部缩略图条 + 移动端大按钮操作栏 */}
          <div className="space-y-3 bg-gradient-to-t from-black/90 via-black/75 to-transparent px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
            {images.length > 1 && (
              <div className="flex justify-center gap-2 overflow-x-auto pb-0.5">
                {images.map((im, i) => (
                  <button
                    key={`${im.name}-${i}`}
                    type="button"
                    aria-label={`切换到第 ${i + 1} 张配图`}
                    onClick={() => onIndexChange(i)}
                    className={`relative size-11 shrink-0 overflow-hidden rounded-md border-2 transition-all ${
                      i === safeIdx ? "border-white scale-105" : "border-transparent opacity-60 hover:opacity-90"
                    }`}
                  >
                    <img src={im.dataUrl} alt="" className="size-full object-cover" />
                  </button>
                ))}
              </div>
            )}

            <div className="mx-auto flex max-w-md flex-wrap items-center justify-center gap-2.5">
              <Button
                type="button"
                size="lg"
                data-testid="image-preview-save-one"
                disabled={savingMode !== null}
                onClick={() => void handleSaveOne()}
                className="min-h-11 flex-1 bg-white text-black hover:bg-white/90"
              >
                {savingMode === "one" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                保存这张图
              </Button>
              {images.length > 1 && (
                <Button
                  type="button"
                  size="lg"
                  variant="secondary"
                  data-testid="image-preview-save-all"
                  disabled={savingMode !== null}
                  onClick={() => void handleSaveAll()}
                  className="min-h-11 flex-1 border border-white/25 bg-white/15 text-white hover:bg-white/25"
                >
                  {savingMode === "all" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                  一键保存全部（{images.length}张）
                </Button>
              )}
            </div>
            <p className="text-center text-[11px] text-white/65">
              点按钮可一键保存；在 iPhone / 微信内也可直接长按上方大图保存到相册
            </p>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
