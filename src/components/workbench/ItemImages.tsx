// 一条成果的配图：把图和文案放在一起备着发，不改正文、不发给 AI。正文改过之后图先留着，问一声还用不用。
import { useRef, useState } from "react";
import { ImagePlus, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { isImageFile, readImageAttachment } from "@/lib/image-upload";
import { ITEM_IMAGE_LIMIT, ITEM_IMAGE_MAX_URL, type ImageRef } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

export function ItemImages({ stepId, itemId, title, images, ask, small = false, locked = false }: { stepId: string; itemId: string; title: string; images: ImageRef[]; ask: boolean; small?: boolean; locked?: boolean }) {
  const wb = useWorkbench();
  const fileRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const save = (next: ImageRef[]) => wb.act({ type: "itemImages", stepId, itemId, images: next });
  const add = async (list: FileList | null) => {
    const files = Array.from(list ?? []).filter(isImageFile);
    if (!files.length) { if (list?.length) toast.error("这里只能放图片（PNG、JPG、WebP、GIF）"); return; }
    setReading(true);
    try {
      let next = [...images];
      for (const file of files) {
        if (next.length >= ITEM_IMAGE_LIMIT) { toast.error(`一条最多配 ${ITEM_IMAGE_LIMIT} 张图`); break; }
        const img = await readImageAttachment(file, { maxUrl: ITEM_IMAGE_MAX_URL - 10_000, maxDim: 960 });
        if (img && !next.some((x) => x.dataUrl === img.dataUrl)) next = [...next, img];
      }
      if (next.length !== images.length) await save(next);
    } finally { setReading(false); if (fileRef.current) fileRef.current.value = ""; }
  };
  const size = small ? "size-16" : "size-24";
  return (
    <div className="mt-3" data-testid="item-images">
      {ask && images.length > 0 && !locked && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-attention/50 bg-attention-soft px-3 py-2 text-sm" role="status" data-testid="images-ask">
          <span className="min-w-0 flex-1 text-attention-foreground">正文改过了，这 {images.length} 张配图还继续用吗？</span>
          <Button size="sm" disabled={wb.busy} onClick={() => void save(images)}>继续用这些图</Button>
          <Button size="sm" variant="outline" className="bg-card" disabled={wb.busy} onClick={() => void save([])}>不用了，去掉</Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {images.map((im, i) => (
          <span key={`${im.name}-${i}`} className="relative">
            <img src={im.dataUrl} alt={`配图：${im.name}`} className={`${size} rounded-lg border border-border object-cover`} />
            {!locked && <button type="button" aria-label={`去掉配图 ${im.name}`} disabled={wb.busy} onClick={() => void save(images.filter((_, idx) => idx !== i))} className="absolute -right-1.5 -top-1.5 rounded-full border border-border bg-card p-0.5 text-muted-foreground hover:text-destructive"><X className="size-3.5" /></button>}
          </span>
        ))}
        {images.length < ITEM_IMAGE_LIMIT && !locked && (
          <>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple className="hidden" aria-label={`给「${title}」加配图`} onChange={(e) => void add(e.target.files)} />
            <button type="button" disabled={wb.busy || reading} onClick={() => fileRef.current?.click()} className={`flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-border text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary ${images.length ? `${size} flex-col` : "px-3 py-2"}`}>
              <ImagePlus className="size-4" />{reading ? "正在读图…" : images.length ? `再加（${images.length}/${ITEM_IMAGE_LIMIT}）` : `加配图（最多 ${ITEM_IMAGE_LIMIT} 张）`}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
