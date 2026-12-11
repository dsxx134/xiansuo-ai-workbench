// 「轮到你本人去做」的步骤：只给成品（移动端友好的一键复制文案 + 一键保存图片 + 点击大图预览）和一个说清楚的按钮；
// 备注要点一下才展开，过程稿和步骤说明不在这里。
import { useState } from "react";
import { Check, Copy, Download, Expand, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PlaceholderText } from "./DocArea";
import { ImagePreviewDialog, notifyImageSaveOutcome } from "./ImagePreviewDialog";
import { ItemImages } from "./ItemImages";
import { SupplementComposer } from "./SupplementComposer";
import { copyText } from "@/lib/clipboard";
import { plainText } from "@/lib/doc-text";
import { HUMAN_TEXT, partitionDeliverableNotes, splitDeliverable, type HumanKind } from "@/lib/human-step";
import { saveImagesToDevice } from "@/lib/image-save";
import type { ImageRef, StepOutput } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

export function HumanStepView({
  kind,
  decisionId,
  option,
  output,
  from,
}: {
  kind: HumanKind;
  decisionId: string;
  option: string;
  output: StepOutput | null;
  from: string;
}) {
  const wb = useWorkbench();
  const words = HUMAN_TEXT[kind];
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<{ images: ImageRef[]; title: string; index: number } | null>(null);

  const items = output
    ? output.items.length
      ? output.items.map((it) => ({
          id: it.id,
          title: it.title,
          body: it.body,
          images: it.images ?? [],
          ask: !!it.imagesAsk,
          item: true,
        }))
      : [{ id: output.stepId, title: output.title, body: output.content, images: [] as ImageRef[], ask: false, item: false }]
    : [];

  const copyBody = async (itemId: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedId(itemId);
      window.setTimeout(() => setCopiedId((cur) => (cur === itemId ? null : cur)), 2000);
      toast.success("文案已复制，切回手机直接粘贴发吧");
    } else {
      toast.error("没有复制成功，请长按正文手动复制");
    }
  };

  const saveCardImages = async (itemId: string, imgs: ImageRef[], title: string) => {
    if (!imgs.length || savingId) return;
    setSavingId(itemId);
    try {
      const res = await saveImagesToDevice(imgs, { title });
      notifyImageSaveOutcome(res);
      if (res.outcome === "wechat_longpress") {
        setPreviewState({ images: imgs, title, index: 0 });
      }
    } finally {
      setSavingId(null);
    }
  };

  const done = async () => {
    const text = note.trim();
    if (
      await wb.act({
        type: "resolve",
        id: decisionId,
        option,
        ...(text ? { note: text } : {}),
        ...(materialIds.length ? { materialIds } : {}),
        ...(images.length ? { images } : {}),
      })
    ) {
      setNote("");
      setMaterialIds([]);
      setImages([]);
      setNoting(false);
    }
  };

  return (
    <div className="mt-5 space-y-5 sm:mt-6" data-testid="human-step">
      <section aria-label={words.deliverable}>
        <h3 className="text-sm font-medium">
          {words.deliverable}
          {items.length > 1 && `（共 ${items.length} 条）`}
          {from && <span className="ml-2 text-xs font-normal text-muted-foreground">来自「{from}」</span>}
        </h3>
        {!items.length && (
          <p className="mt-2 rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
            前面没有已确认的成果可用。可以展开下面的过程稿查看。
          </p>
        )}
        <ul className="mt-3 space-y-4">
          {items.map((it, idx) => {
            const maskedTitle = wb.mask(it.title);
            const { text, notes } = splitDeliverable(wb.mask(it.body));
            const cleanCopy = plainText(text);
            const { visible, folded } = partitionDeliverableNotes(notes);
            const foldSummary =
              folded.length === 1
                ? `查看${folded[0]!.label}`
                : `查看 ${folded.map((n) => n.label).join(" · ")}（${folded.length} 项）`;
            const isCopied = copiedId === it.id;
            const isSaving = savingId === it.id;
            const hasImages = it.images.length > 0;

            return (
              <li
                key={it.id}
                className="rounded-2xl border border-border bg-card p-4 sm:p-5"
                data-testid="deliverable-card"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 text-xs font-medium text-muted-foreground">
                    {items.length > 1 && (
                      <span className="mr-1.5 inline-flex size-4 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-foreground">
                        {idx + 1}
                      </span>
                    )}
                    {maskedTitle}
                  </p>
                  {hasImages && (
                    <span className="shrink-0 rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-medium text-primary">
                      配图 {it.images.length} 张
                    </span>
                  )}
                </div>

                <p
                  className="mt-3 select-text whitespace-pre-wrap text-[15px] leading-relaxed sm:text-base"
                  data-testid="deliverable-text"
                >
                  <PlaceholderText text={text} />
                </p>

                {it.item && output && (
                  <ItemImages
                    stepId={output.stepId}
                    itemId={it.id}
                    title={maskedTitle}
                    images={it.images}
                    ask={it.ask}
                    hideQuickSave
                  />
                )}

                {/* 手机端高频发布操作栏：大触控按钮，一键复制纯文案 + 一键保存图片 + 大图预览 */}
                <div
                  data-testid="deliverable-action-bar"
                  className={`mt-4 grid gap-2 border-t border-border/70 pt-3.5 ${
                    hasImages ? "grid-cols-2 sm:flex sm:flex-wrap sm:items-center" : "grid-cols-1 sm:flex sm:items-center"
                  }`}
                >
                  <Button
                    type="button"
                    size="default"
                    data-testid="deliverable-copy-btn"
                    className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                    onClick={() => void copyBody(it.id, cleanCopy)}
                  >
                    {isCopied ? <Check className="size-4" /> : <Copy className="size-4" />}
                    {isCopied ? "已复制文案" : "一键复制文案"}
                  </Button>

                  {hasImages && (
                    <>
                      <Button
                        type="button"
                        size="default"
                        variant="outline"
                        data-testid="deliverable-save-images-btn"
                        disabled={isSaving}
                        className="min-h-11 w-full border-primary/40 bg-primary-soft/35 text-primary hover:bg-primary-soft/65 sm:min-h-9 sm:w-auto"
                        onClick={() => void saveCardImages(it.id, it.images, maskedTitle)}
                      >
                        {isSaving ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                        {isSaving
                          ? "保存中…"
                          : it.images.length === 1
                            ? "一键保存图片"
                            : `保存 ${it.images.length} 张图`}
                      </Button>
                      <Button
                        type="button"
                        size="default"
                        variant="ghost"
                        data-testid="deliverable-preview-images-btn"
                        className="col-span-2 min-h-10 w-full text-muted-foreground hover:text-foreground sm:col-span-1 sm:min-h-9 sm:w-auto"
                        onClick={() => setPreviewState({ images: it.images, title: maskedTitle, index: 0 })}
                      >
                        <Expand className="size-4" />
                        大图预览（点缩略图也可看）
                      </Button>
                    </>
                  )}
                </div>

                {visible.length > 0 && (
                  <div
                    className="mt-3 space-y-1.5 rounded-xl bg-muted/55 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
                    data-testid="deliverable-visible-notes"
                  >
                    {visible.map((n) => (
                      <p key={n.label} className="whitespace-pre-wrap">
                        <span className="font-medium text-foreground/85">{n.label}：</span>
                        {n.text}
                      </p>
                    ))}
                  </div>
                )}
                {folded.length > 0 && (
                  <details className="mt-2.5 text-xs text-muted-foreground" data-testid="deliverable-folded-notes">
                    <summary className="cursor-pointer select-none py-1 transition-colors hover:text-foreground">
                      {foldSummary}
                    </summary>
                    <div className="mt-1.5 space-y-1.5 rounded-xl border border-border/60 bg-muted/35 px-3 py-2.5 leading-relaxed">
                      {folded.map((n) => (
                        <p key={n.label} className="whitespace-pre-wrap">
                          <span className="font-medium text-foreground/80">{n.label}：</span>
                          <PlaceholderText text={n.text} />
                        </p>
                      ))}
                    </div>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <div className="space-y-2.5" data-testid="decision-card">
        {noting && (
          <SupplementComposer
            label="备注"
            placeholder={words.noteHint}
            value={note}
            onChange={setNote}
            materialIds={materialIds}
            onMaterialIds={setMaterialIds}
            images={images}
            onImages={setImages}
            disabled={wb.busy}
          />
        )}
        <Button size="lg" className="min-h-11 w-full sm:w-auto" disabled={wb.busy} onClick={() => void done()}>
          <Check className="size-4" />
          {words.done}
        </Button>
        {!noting && (
          <button
            type="button"
            className="block py-1 text-left text-xs text-muted-foreground underline-offset-2 hover:text-primary hover:underline"
            onClick={() => setNoting(true)}
          >
            {words.noteAsk}
          </button>
        )}
      </div>

      <ImagePreviewDialog
        images={previewState?.images ?? []}
        index={previewState ? previewState.index : null}
        title={previewState?.title}
        onClose={() => setPreviewState(null)}
        onIndexChange={(nextIndex) =>
          setPreviewState((prev) => (prev ? { ...prev, index: nextIndex } : null))
        }
      />
    </div>
  );
}
