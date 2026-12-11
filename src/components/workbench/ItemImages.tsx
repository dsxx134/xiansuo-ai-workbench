// 一条成果的配图：把图和文案放在一起备着发，不改正文、不发给 AI。
// 支持手机端与桌面端点击任意缩略图进入全屏大图预览、单图/全部一键保存；正文改过之后图先留着，问一声还用不用。
import { useRef, useState } from "react";
import { Download, Expand, ImagePlus, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ImagePreviewDialog, notifyImageSaveOutcome } from "./ImagePreviewDialog";
import { saveImagesToDevice } from "@/lib/image-save";
import { isImageFile, readImageAttachment } from "@/lib/image-upload";
import { ITEM_IMAGE_LIMIT, ITEM_IMAGE_MAX_URL, type ImageRef } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

export function ItemImages({
  stepId,
  itemId,
  title,
  images,
  ask,
  small = false,
  locked = false,
  hideQuickSave = false,
}: {
  stepId: string;
  itemId: string;
  title: string;
  images: ImageRef[];
  ask: boolean;
  small?: boolean;
  locked?: boolean;
  hideQuickSave?: boolean;
}) {
  const wb = useWorkbench();
  const fileRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const save = (next: ImageRef[]) => wb.act({ type: "itemImages", stepId, itemId, images: next });

  const add = async (list: FileList | null) => {
    const files = Array.from(list ?? []).filter(isImageFile);
    if (!files.length) {
      if (list?.length) toast.error("这里只能放图片（PNG、JPG、WebP、GIF）");
      return;
    }
    setReading(true);
    try {
      let next = [...images];
      for (const file of files) {
        if (next.length >= ITEM_IMAGE_LIMIT) {
          toast.error(`一条最多配 ${ITEM_IMAGE_LIMIT} 张图`);
          break;
        }
        const img = await readImageAttachment(file, { maxUrl: ITEM_IMAGE_MAX_URL - 10_000, maxDim: 960 });
        if (img && !next.some((x) => x.dataUrl === img.dataUrl)) next = [...next, img];
      }
      if (next.length !== images.length) await save(next);
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleQuickSaveAll = async () => {
    if (!images.length || savingAll) return;
    setSavingAll(true);
    try {
      const res = await saveImagesToDevice(images, { title });
      notifyImageSaveOutcome(res);
      if (res.outcome === "wechat_longpress") setPreviewIdx(0);
    } finally {
      setSavingAll(false);
    }
  };

  const size = small ? "size-20 sm:size-16" : "size-24 sm:size-28";

  return (
    <div className="mt-3" data-testid="item-images">
      {ask && images.length > 0 && !locked && (
        <div
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-attention/50 bg-attention-soft px-3 py-2 text-sm"
          role="status"
          data-testid="images-ask"
        >
          <span className="min-w-0 flex-1 text-attention-foreground">正文改过了，这 {images.length} 张配图还继续用吗？</span>
          <Button size="sm" disabled={wb.busy} onClick={() => void save(images)}>继续用这些图</Button>
          <Button size="sm" variant="outline" className="bg-card" disabled={wb.busy} onClick={() => void save([])}>不用了，去掉</Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5 sm:gap-2">
        {images.map((im, i) => (
          <span key={`${im.name}-${i}`} className="relative">
            <button
              type="button"
              data-testid="item-image-preview-btn"
              aria-label={`点击预览配图 ${im.name}`}
              onClick={() => setPreviewIdx(i)}
              className={`group relative block overflow-hidden rounded-xl border border-border bg-muted/30 transition-all hover:border-primary/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary active:scale-[0.98] ${size}`}
            >
              <img
                src={im.dataUrl}
                alt={`配图：${im.name}`}
                className="size-full object-cover transition-transform duration-200 group-hover:scale-105"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-1 right-1 inline-flex size-5 items-center justify-center rounded-md bg-black/55 text-white/95 backdrop-blur-2xs"
              >
                <Expand className="size-3" />
              </span>
            </button>
            {!locked && (
              <button
                type="button"
                aria-label={`去掉配图 ${im.name}`}
                disabled={wb.busy}
                onClick={(e) => {
                  e.stopPropagation();
                  void save(images.filter((_, idx) => idx !== i));
                }}
                className="absolute -right-1.5 -top-1.5 inline-flex size-6 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-xs hover:border-destructive/50 hover:text-destructive"
              >
                <X className="size-3.5" />
              </button>
            )}
          </span>
        ))}
        {images.length < ITEM_IMAGE_LIMIT && !locked && (
          <>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              className="hidden"
              aria-label={`给「${title}」加配图`}
              onChange={(e) => void add(e.target.files)}
            />
            <button
              type="button"
              disabled={wb.busy || reading}
              onClick={() => fileRef.current?.click()}
              className={`flex items-center justify-center gap-1.5 rounded-xl border border-dashed border-border text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary ${images.length ? `${size} flex-col` : "min-h-9 px-3 py-2"}`}
            >
              <ImagePlus className="size-4" />
              {reading ? "正在读图…" : images.length ? `再加（${images.length}/${ITEM_IMAGE_LIMIT}）` : `加配图（最多 ${ITEM_IMAGE_LIMIT} 张）`}
            </button>
          </>
        )}
      </div>

      {images.length > 0 && !hideQuickSave && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2" data-testid="item-images-action-bar">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="item-images-preview-all"
            onClick={() => setPreviewIdx(0)}
            className="min-h-9 bg-card px-3 text-xs sm:min-h-7"
          >
            <Expand className="size-3.5" />
            {images.length === 1 ? "一键预览图片" : `预览全部 ${images.length} 张图`}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="item-images-save-all"
            disabled={savingAll}
            onClick={() => void handleQuickSaveAll()}
            className="min-h-9 border-primary/40 bg-primary-soft/35 px-3 text-xs text-primary hover:bg-primary-soft/65 sm:min-h-7"
          >
            {savingAll ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
            {savingAll
              ? "正在保存…"
              : images.length === 1
                ? "一键保存图片"
                : `一键保存全部 ${images.length} 张图`}
          </Button>
        </div>
      )}

      <ImagePreviewDialog
        images={images}
        index={previewIdx}
        title={title}
        onClose={() => setPreviewIdx(null)}
        onIndexChange={setPreviewIdx}
      />
    </div>
  );
}
