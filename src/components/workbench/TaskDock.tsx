// 任务页底部悬浮的两样：「步骤和 SOP」条紧贴在聊天框上沿（中间不插别的东西）。
// 要你回答的卡片在页面里；它滚出屏幕时，这里只多出一行很矮的提示，点了滚回去。对齐理解和后面每一步共用。
import { useEffect, useState, type ReactNode } from "react";
import { ArrowUp, ChevronDown, Loader2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SupplementComposer } from "@/components/workbench/SupplementComposer";
import { aiStream } from "@/lib/ai-stream";
import { getTaskChat } from "@/lib/tuning.functions";
import type { ImageRef } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";
import { draftId } from "@/lib/drafts";
import { useDraft } from "@/hooks/use-draft";

function useOffscreen(target: string | null, watch: string) {
  const [off, setOff] = useState(false);
  useEffect(() => {
    const el = target ? document.getElementById(target) : null;
    if (!el) { setOff(false); return; }
    const io = new IntersectionObserver((entries) => { const e = entries[0]; if (e) setOff(!e.isIntersecting); }, { rootMargin: "0px 0px -200px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [target, watch]);
  return off;
}

export function TaskDock({ progress, open, onOpenChange, steps, nudge, watch, children }: {
  progress: string; open: boolean; onOpenChange: (v: boolean) => void; steps: ReactNode;
  nudge?: { label: string; target: string } | null; watch: string; children?: ReactNode;
}) {
  const off = useOffscreen(nudge?.target ?? null, watch);
  return (
    <div data-testid="task-dock" className="pointer-events-none sticky bottom-0 z-10 pb-4">
      <div className="mx-auto w-full max-w-3xl px-4 md:px-8 [&>*]:pointer-events-auto">
        {nudge && off && (
          <button type="button" data-testid="decide-nudge" onClick={() => document.getElementById(nudge.target)?.scrollIntoView({ behavior: "smooth", block: "center" })}
            className="mb-2 flex w-full items-center gap-2 rounded-full border border-attention/50 bg-attention-soft px-4 py-1.5 text-left text-xs shadow-lg">
            <span className="size-1.5 shrink-0 rounded-full bg-attention" />
            <span className="min-w-0 flex-1 truncate">{nudge.label}</span>
            <span className="shrink-0 font-medium text-attention-foreground">去回答</span>
          </button>
        )}
        <div className={`overflow-hidden border border-border bg-card ${children ? "mx-4 rounded-t-xl border-b-0" : "rounded-2xl shadow-lg"}`}>
          <button type="button" aria-expanded={open} onClick={() => onOpenChange(!open)} data-testid="steps-toggle" className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground">
            <ChevronDown className={`size-3.5 shrink-0 transition-transform ${open ? "" : "rotate-180"}`} />
            <span className="min-w-0 flex-1 truncate">{progress}</span>
            <span className="shrink-0">{open ? "收起" : "步骤和 SOP"}</span>
          </button>
          {open && <div className="max-h-[40vh] overflow-y-auto border-t border-border px-4 py-3">{steps}</div>}
        </div>
        {children}
      </div>
    </div>
  );
}

// 聊天框：和 AI 说这件事的想法。它会判断这句话该记到哪（写作偏好 / SOP / 知识库 / Skill），记成一条等你确认的调优。
// attach：附了资料或图片时怎么带进这件事（对齐理解时是「按补充重新理解」，后面是挂到后续步骤）。
export function useTaskChat(id: string, opts: { attach: (text: string, ids: string[], images: ImageRef[]) => Promise<boolean>; attachOnly?: boolean; follow?: boolean }) {
  const wb = useWorkbench();
  const [saying, setSaying] = useState("");
  // 没发出去的话自动存着，切页面回来还在。
  const [draft, setDraft] = useDraft(draftId(id, "chat"), { msg: "", ids: [] as string[], images: [] as ImageRef[] });
  const msg = draft.msg; const msgIds = draft.ids; const msgImages = draft.images;
  const setMsg = (v: string) => setDraft({ msg: v }); const setMsgIds = (v: string[]) => setDraft({ ids: v }); const setMsgImages = (v: ImageRef[]) => setDraft({ images: v });
  const [fresh, setTalk] = useState<{ role: "me" | "ai"; text: string; opinion?: boolean }[]>([]);
  // 以前在这件事里说过的对话从服务端读回来（刷新后还在）；这次新说的接在后面。
  const loadChat = useServerFn(getTaskChat);
  const past = useQuery({ queryKey: ["task-chat", id], queryFn: () => loadChat({ data: { taskId: id } }), enabled: !!wb.userId, staleTime: Infinity, gcTime: 0 });
  const talk = [...(past.data?.messages ?? []).map((m) => ({ role: m.role, text: m.text })), ...fresh] as { role: "me" | "ai"; text: string; opinion?: boolean }[];
  const hasAttach = msgIds.length > 0 || msgImages.length > 0;
  const say = async () => {
    const text = msg.trim();
    if ((!text && !hasAttach) || saying) return;
    if (hasAttach) {
      if (!(await opts.attach(text, msgIds, msgImages))) return;
      const done = opts.attachOnly || !text;
      setTalk((x) => [...x, { role: "me", text: [text, msgIds.length ? `（引用了 ${msgIds.length} 份资料）` : "", msgImages.length ? `（附了 ${msgImages.length} 张图）` : ""].filter(Boolean).join(" ") }, ...(done ? [{ role: "ai" as const, text: opts.attachOnly ? "收到，正在按你补充的重新理解。" : "收到，已经带进这件事，后面的步骤会用上。" }] : [])]);
      setDraft({ ids: [], images: [], ...(done ? { msg: "" } : {}) });
      if (done) return;
    } else setTalk((x) => [...x, { role: "me", text }]);
    setMsg(""); setSaying("正在想…");
    try {
      const r = await aiStream("/api/tune", { mode: "say", taskId: id, message: text }, { status: setSaying }) as { reply?: string; kind?: string; created?: unknown[] };
      await wb.refresh();
      setTalk((x) => [...x, { role: "ai", text: r.reply || (r.created?.length ? "记下了，在「这一轮调优」里等你确认。" : "这句和已经记下的规则是一个意思，没有重复记。"), opinion: r.kind !== "question" && !hasAttach }]);
      document.getElementById("task-talk")?.scrollIntoView({ behavior: "smooth", block: "end" });
    } catch (e) { setTalk((x) => [...x, { role: "ai", text: e instanceof Error ? e.message : "AI 这次没有完成" }]); setMsg(text); }
    finally { setSaying(""); }
  };

  const talkView = (talk.length > 0 || saying) ? (
    <div id="task-talk" className="mt-6 scroll-mb-40 space-y-2 text-sm" aria-live="polite" aria-label="和 AI 的对话" data-testid="task-talk">
      {talk.map((m, i) => (
        <div key={i} className={m.role === "me" ? "ml-10 flex justify-end" : "mr-10"}>
          <div className={`inline-block rounded-2xl px-3 py-2 leading-relaxed ${m.role === "me" ? "rounded-br-md bg-primary text-primary-foreground" : "rounded-bl-md bg-muted"}`}>
            <p className="whitespace-pre-wrap">{wb.mask(m.text)}</p>
            {m.role === "ai" && m.opinion && opts.follow && talk[i - 1]?.role === "me" && (
              <button type="button" disabled={wb.busy || wb.ai.active} onClick={() => void wb.act({ type: "attach", ids: [], note: talk[i - 1]?.text ?? "" }).then((ok) => { if (ok) toast.success("已带进这件事后面的步骤"); })} className="mt-1.5 text-xs font-medium text-primary underline-offset-4 hover:underline disabled:opacity-50">这件事后面的步骤也照这句做</button>
            )}
          </div>
        </div>
      ))}
      {saying && <p className="mr-10 flex items-center gap-2 rounded-2xl rounded-bl-md bg-muted px-3 py-2 text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />{saying}</p>}
    </div>
  ) : null;

  const box = (
    <div className="rounded-3xl border border-input bg-card p-3 shadow-lg focus-within:border-primary [&_textarea]:min-h-14 [&_textarea]:text-sm" data-testid="task-chat">
      <SupplementComposer roomy label="和 AI 说这件事" placeholder="和 AI 说说这件事：哪里想调、以后都要怎么做…也可以附文件、截图或引用知识库。" value={msg} onChange={setMsg} materialIds={msgIds} onMaterialIds={setMsgIds} images={msgImages} onImages={setMsgImages} disabled={!!saying} />
      <div className="mt-2 flex items-center justify-between gap-3">
        <p className="min-w-0 truncate text-xs text-muted-foreground">{saying || (hasAttach ? (wb.ai.active ? "AI 正在写，附的资料等它停下来才能带进去" : opts.attachOnly ? "附的资料和图片会用来重新理解这件事" : "附的资料和图片会带进这件事后面的步骤") : "你说的每条意见都会记下来，等你确认存到哪")}</p>
        <Button size="sm" aria-label="发送" disabled={!!saying || wb.busy || (!msg.trim() && !hasAttach) || (hasAttach && wb.ai.active)} className="shrink-0 rounded-xl" onClick={() => void say()}>发送<ArrowUp className="size-4" /></Button>
      </div>
    </div>
  );
  return { talkView, box };
}
