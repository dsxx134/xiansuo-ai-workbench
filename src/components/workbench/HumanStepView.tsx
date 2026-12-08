// 「轮到你本人去做」的步骤：只给成品（可复制）和一个说清楚的按钮；备注要点一下才展开，过程稿和步骤说明不在这里。
import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PlaceholderText } from "./DocArea";
import { SupplementComposer } from "./SupplementComposer";
import { plainText } from "@/lib/doc-text";
import { HUMAN_TEXT, partitionDeliverableNotes, splitDeliverable, type HumanKind } from "@/lib/human-step";
import { ItemImages } from "./ItemImages";
import type { ImageRef, StepOutput } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

export function HumanStepView({ kind, decisionId, option, output, from }: { kind: HumanKind; decisionId: string; option: string; output: StepOutput | null; from: string }) {
  const wb = useWorkbench();
  const words = HUMAN_TEXT[kind];
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [images, setImages] = useState<ImageRef[]>([]);
  const items = output ? (output.items.length ? output.items.map((it) => ({ id: it.id, title: it.title, body: it.body, images: it.images ?? [], ask: !!it.imagesAsk, item: true })) : [{ id: output.stepId, title: output.title, body: output.content, images: [] as ImageRef[], ask: false, item: false }]) : [];
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast.success("已复制，去粘贴吧"); } catch { toast.error("没有复制成功，请长按或拖选正文手动复制"); }
  };
  const done = async () => {
    const text = note.trim();
    if (await wb.act({ type: "resolve", id: decisionId, option, ...(text ? { note: text } : {}), ...(materialIds.length ? { materialIds } : {}), ...(images.length ? { images } : {}) })) { setNote(""); setMaterialIds([]); setImages([]); setNoting(false); }
  };
  return (
    <div className="mt-6 space-y-5" data-testid="human-step">
      <section aria-label={words.deliverable}>
        <h3 className="text-sm font-medium">{words.deliverable}{items.length > 1 && `（共 ${items.length} 条）`}{from && <span className="ml-2 text-xs font-normal text-muted-foreground">来自「{from}」</span>}</h3>
        {!items.length && <p className="mt-2 rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">前面没有已确认的成果可用。可以展开下面的过程稿查看。</p>}
        <ul className="mt-3 space-y-4">
          {items.map((it) => {
            const { text, notes } = splitDeliverable(wb.mask(it.body));
            const { visible, folded } = partitionDeliverableNotes(notes);
            const foldSummary = folded.length === 1
              ? `查看${folded[0]!.label}`
              : `查看 ${folded.map((n) => n.label).join(" · ")}（${folded.length} 项）`;
            return (
              <li key={it.id} className="rounded-2xl border border-border bg-card p-5" data-testid="deliverable-card">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 text-xs text-muted-foreground">{wb.mask(it.title)}</p>
                  <Button size="sm" className="shrink-0" onClick={() => void copy(plainText(text))}><Copy className="size-3.5" />复制正文</Button>
                </div>
                <p className="mt-3 whitespace-pre-wrap text-base leading-relaxed" data-testid="deliverable-text"><PlaceholderText text={text} /></p>
                {it.item && output && <ItemImages stepId={output.stepId} itemId={it.id} title={wb.mask(it.title)} images={it.images} ask={it.ask} />}
                {visible.length > 0 && (
                  <div className="mt-3 space-y-1.5 rounded-xl bg-muted/55 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground" data-testid="deliverable-visible-notes">
                    {visible.map((n) => (
                      <p key={n.label} className="whitespace-pre-wrap"><span className="font-medium text-foreground/85">{n.label}：</span>{n.text}</p>
                    ))}
                  </div>
                )}
                {folded.length > 0 && (
                  <details className="mt-2.5 text-xs text-muted-foreground" data-testid="deliverable-folded-notes">
                    <summary className="cursor-pointer select-none py-0.5 transition-colors hover:text-foreground">{foldSummary}</summary>
                    <div className="mt-1.5 space-y-1.5 rounded-xl border border-border/60 bg-muted/35 px-3 py-2.5 leading-relaxed">
                      {folded.map((n) => (
                        <p key={n.label} className="whitespace-pre-wrap"><span className="font-medium text-foreground/80">{n.label}：</span><PlaceholderText text={n.text} /></p>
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
        {noting && <SupplementComposer label="备注" placeholder={words.noteHint} value={note} onChange={setNote} materialIds={materialIds} onMaterialIds={setMaterialIds} images={images} onImages={setImages} disabled={wb.busy} />}
        <Button size="lg" className="w-full sm:w-auto" disabled={wb.busy} onClick={() => void done()}><Check className="size-4" />{words.done}</Button>
        {!noting && <button type="button" className="block text-left text-xs text-muted-foreground underline-offset-2 hover:text-primary hover:underline" onClick={() => setNoting(true)}>{words.noteAsk}</button>}
      </div>
    </div>
  );
}
