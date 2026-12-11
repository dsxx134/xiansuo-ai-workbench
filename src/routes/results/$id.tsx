import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, Check, Copy, Download, Expand, Loader2, RotateCcw, Trash2, WandSparkles } from "lucide-react";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { ImagePreviewDialog, notifyImageSaveOutcome } from "@/components/workbench/ImagePreviewDialog";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { copyText } from "@/lib/clipboard";
import { copyableDeliverableText } from "@/lib/human-step";
import { saveImagesToDevice } from "@/lib/image-save";
import { DocArea } from "@/components/workbench/DocArea";
import { ResultTools } from "@/components/workbench/PageTools";
import { aiStream } from "@/lib/ai-stream";
import { stateOf, useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/results/$id")({
  head: () => ({
    meta: [
      { title: "查看成果 · 线索 AI" },
      { name: "description", content: "打开、修改、让 AI 再改、导出或复用一份成果。" },
      { property: "og:title", content: "查看成果 · 线索 AI" },
      { property: "og:description", content: "打开、修改、让 AI 再改、导出或复用一份成果。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ResultPage,
});

function ResultPage() {
  const { id } = Route.useParams();
  const wb = useWorkbench();
  const navigate = useNavigate();
  const r = wb.results.find((x) => x.id === id);
  const [mode, setMode] = useState<"view" | "edit" | "ask">("view");
  const [draft, setDraft] = useState(r?.content ?? "");
  const [instruction, setInstruction] = useState("");
  const [revising, setRevising] = useState(false);
  const [status, setStatus] = useState("");
  const [proposal, setProposal] = useState<{ content: string; note: string } | null>(null);
  const [partial, setPartial] = useState("");
  const [copied, setCopied] = useState(false);
  const [savingImages, setSavingImages] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);

  const attachedImages = useMemo(() => {
    if (!r?.taskId) return [];
    const ownerTask = wb.tasks.find((t) => t.id === r.taskId);
    if (!ownerTask) return [];
    const st = stateOf(ownerTask);
    const out = r.stepId ? st.outputs.find((o) => o.stepId === r.stepId) : undefined;
    const pool = out ? out.items : st.outputs.flatMap((o) => o.items);
    const matched = pool.find((it) => it.title === r.title && (it.images?.length ?? 0) > 0);
    return matched?.images ?? [];
  }, [r?.taskId, r?.stepId, r?.title, wb.tasks]);

  if (!r) return <div className="px-8 py-24 text-center text-muted-foreground">没找到这份成果。<Link to="/tasks" className="text-primary">回任务清单</Link></div>;

  const client = wb.materials.find((m) => m.id === r.materialId);
  const real = wb.userId && !r.sample;
  const shown = wb.mask(r.content);
  const handleCopy = async () => {
    const clean = copyableDeliverableText(shown);
    if (await copyText(clean)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
      toast.success("文案已复制（已自动去掉底部发布备注），可直接粘贴发布");
    } else {
      toast.error("无法复制，请手动选择文字复制");
    }
  };
  const handleSaveImages = async () => {
    if (!attachedImages.length || savingImages) return;
    setSavingImages(true);
    try {
      const res = await saveImagesToDevice(attachedImages, { title: wb.mask(r.title) });
      notifyImageSaveOutcome(res);
      if (res.outcome === "wechat_longpress") setPreviewIdx(0);
    } finally {
      setSavingImages(false);
    }
  };
  const revise = async () => {
    if (revising) return;
    setRevising(true); setProposal(null); setPartial(""); setStatus("AI 正在准备…");
    try {
      const data = await aiStream("/api/revise", { content: r.content, instruction: instruction.trim() }, { status: setStatus, delta: setPartial });
      const out = data as { content: string; note: string };
      setProposal({ content: out.content, note: out.note }); setStatus("");
    } catch (e) { setStatus(""); toast.error(e instanceof Error ? e.message : "AI 这次没有改成功，原文没有变"); }
    finally { setRevising(false); setPartial(""); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([`# ${wb.mask(r.title)}\n\n${shown}\n`], { type: "text/markdown;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `${wb.mask(r.title).replace(/[\\/:*?"<>|]/g, "_").slice(0, 60)}.md`; a.click(); URL.revokeObjectURL(url);
  };

  return (
    <div className="mx-auto max-w-3xl px-5 pb-16 pt-6 md:px-8">
      <ResultTools results={[r]} />
      <Link to="/tasks" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary"><ArrowLeft className="size-4" />任务清单</Link>
      <p className="mt-6 text-xs text-muted-foreground">{r.business} · {r.kind} · {r.createdAt}{client ? ` · ${wb.demoMode ? client.alias || "客户" : client.title}` : ""} · <span className="text-attention-foreground">{r.sample ? "示例内容，不是真实成果" : "你确认过的成果"}</span></p>
      <h1 className="mt-1 text-3xl font-semibold tracking-tight">{wb.mask(r.title)}</h1>
      <p className="mt-2 text-muted-foreground">{wb.mask(r.summary)}</p>

      {mode === "view" && (
        <div className="mt-6 flex flex-wrap gap-2">
          <Button data-testid="result-copy-btn" onClick={() => void handleCopy()}>
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            {copied ? "已复制文案" : "一键复制文案"}
          </Button>
          {attachedImages.length > 0 && (
            <>
              <Button variant="outline" data-testid="result-preview-images-btn" onClick={() => setPreviewIdx(0)}>
                <Expand className="size-4" />
                {attachedImages.length === 1 ? "一键预览图片" : `预览 ${attachedImages.length} 张图`}
              </Button>
              <Button
                variant="outline"
                data-testid="result-save-images-btn"
                disabled={savingImages}
                onClick={() => void handleSaveImages()}
                className="border-primary/40 bg-primary-soft/35 text-primary hover:bg-primary-soft/65"
              >
                {savingImages ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                {savingImages ? "保存中…" : attachedImages.length === 1 ? "一键保存图片" : `一键保存 ${attachedImages.length} 张图`}
              </Button>
            </>
          )}
          <Button variant="outline" onClick={download}><Download className="size-4" />导出文档</Button>
          {real && !wb.demoMode && <Button variant="outline" onClick={() => { setDraft(r.content); setMode("edit"); }}>修改</Button>}
          {real && !wb.demoMode && <Button variant="outline" onClick={() => { setProposal(null); setMode("ask"); }}><WandSparkles className="size-4" />让 AI 改</Button>}
          {wb.tasks.some((t) => t.id === r.taskId) && <Button variant="outline" onClick={() => navigate({ to: "/tasks/$id", params: { id: r.taskId } })}>回到这件事</Button>}
          <Button variant="outline" onClick={() => { wb.setComposer(`参考之前的成果「${r.title}」，再做一份：`); void navigate({ to: "/" }); }}><RotateCcw className="size-4" />据此再做一件事</Button>
          {real && <ConfirmDelete title={`删除成果「${wb.mask(r.title)}」？`} trigger={<Button variant="ghost" className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" />删除</Button>}
            onConfirm={async () => { const ok = await wb.removeResult(r.id); if (ok) { toast.success("已删除这份成果"); void navigate({ to: "/tasks" }); } return ok; }}>
            <p>只删这一份成果，删除后不能恢复。</p>
            <p>会保留：它所属的任务、其他成果，以及已经归档到知识库里的那份文件。</p>
          </ConfirmDelete>}
        </div>
      )}
      {wb.demoMode && real && <p className="mt-3 text-xs text-muted-foreground">演示模式下隐藏了真实姓名，复制和导出的也是隐藏后的文字；要修改请先关闭演示模式。</p>}

      {mode === "edit" && (
        <div className="mt-6">
          <DocArea editable value={r.content} onChange={setDraft} label="成果内容" />
          <div className="mt-3 flex gap-2">
            <Button onClick={async () => { if (await wb.updateResult(r.id, draft)) { setMode("view"); toast.success("已保存修改"); } }}>保存</Button>
            <Button variant="ghost" onClick={() => setMode("view")}>取消</Button>
          </div>
        </div>
      )}

      {mode === "ask" && (
        <div className="mt-6 rounded-xl border-2 border-primary/40 bg-card p-5">
          <label className="block text-sm font-medium" htmlFor="revise-instruction">想怎么改？</label>
          <Textarea id="revise-instruction" value={instruction} disabled={revising} onChange={(e) => setInstruction(e.target.value)} placeholder="例如：语气再口语一点；第二篇缩短到 200 字；把“批发”都改成“源头直供”。" className="mt-2 min-h-20" />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button disabled={revising || !instruction.trim()} onClick={() => void revise()}>{revising ? "正在修改…" : proposal ? "再改一次" : "让 AI 改"}</Button>
            <Button variant="ghost" disabled={revising} onClick={() => { setMode("view"); setProposal(null); }}>取消</Button>
            <span className="text-xs text-muted-foreground" role="status">{status || "每次修改会用一次 AI 额度；你点“采用”之前原文不会变。"}</span>
          </div>
          {revising && partial && <div className="mt-4 whitespace-pre-wrap rounded-lg bg-muted p-4 text-sm leading-relaxed text-muted-foreground">{partial}</div>}
          {proposal && (
            <div className="mt-4">
              <p className="text-sm text-primary">{proposal.note}</p>
              <Textarea aria-label="AI 改好的内容" value={proposal.content} onChange={(e) => setProposal({ ...proposal, content: e.target.value })} className="mt-2 min-h-80 leading-relaxed" />
              <div className="mt-3 flex gap-2">
                <Button onClick={async () => { if (await wb.updateResult(r.id, proposal.content)) { setProposal(null); setInstruction(""); setMode("view"); toast.success("已采用修改"); } }}>采用这一版</Button>
                <Button variant="ghost" onClick={() => setProposal(null)}>不采用</Button>
              </div>
            </div>
          )}
        </div>
      )}

      {mode !== "edit" && attachedImages.length > 0 && (
        <div className="mt-5 flex flex-wrap gap-2.5" data-testid="result-images">
          {attachedImages.map((im, i) => (
            <button
              key={`${im.name}-${i}`}
              type="button"
              onClick={() => setPreviewIdx(i)}
              aria-label={`预览配图 ${im.name}`}
              className="group relative size-24 overflow-hidden rounded-xl border border-border bg-muted/30 transition-all hover:border-primary/60"
            >
              <img src={im.dataUrl} alt={im.name} className="size-full object-cover transition-transform duration-200 group-hover:scale-105" />
              <span aria-hidden="true" className="pointer-events-none absolute bottom-1 right-1 inline-flex size-5 items-center justify-center rounded-md bg-black/55 text-white">
                <Expand className="size-3" />
              </span>
            </button>
          ))}
        </div>
      )}

      {mode !== "edit" && <DocArea value={shown} className="mt-6" label="成果内容" />}

      <ImagePreviewDialog
        images={attachedImages}
        index={previewIdx}
        title={wb.mask(r.title)}
        onClose={() => setPreviewIdx(null)}
        onIndexChange={setPreviewIdx}
      />
    </div>
  );
}
