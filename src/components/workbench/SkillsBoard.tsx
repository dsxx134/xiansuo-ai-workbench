// Skill 板块：账号里保存的 Skill（粘贴或上传说明，各种登录方式都能用）+ 本机版接入的电脑文件夹。Skill 只当作规范资料读，不运行脚本。
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { FileUp, Loader2, Pencil, Plus, ScrollText, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/lib/auth-context";
import { SKILL_MAX_CHARS, skillRefKey, skillRefSchema } from "@/lib/skills";
import { deleteSkillFn, getSavedSkillFn, getSavedSkillsFn, saveSkillFn, type SavedSkill } from "@/lib/skills.functions";
import { useWorkbench } from "@/lib/workbench-store";
import { ConfirmDelete } from "./ConfirmDelete";
import { LocalSkillsCard } from "./LocalSkillsCard";

export function useSavedSkills() {
  const { user } = useAuth();
  const fetchSkills = useServerFn(getSavedSkillsFn);
  return useQuery<SavedSkill[]>({ queryKey: ["saved-skills"], queryFn: () => fetchSkills(), enabled: Boolean(user), staleTime: 30_000 });
}

// 每个 Skill 被哪些 SOP 的哪一步引用（只看各 SOP 当前这一版）。
export function useSkillUsage(): Map<string, string[]> {
  const wb = useWorkbench();
  const usage = new Map<string, string[]>();
  for (const p of wb.playbooks) {
    const v = wb.versions.find((x) => x.playbook_id === p.id && x.version === p.current_version);
    const steps: unknown[] = Array.isArray(v?.steps) ? v.steps : [];
    steps.forEach((raw, i) => {
      const ref = skillRefSchema.safeParse(typeof raw === "object" && raw !== null && "skill" in raw ? raw.skill : null);
      if (!ref.success) return;
      const key = skillRefKey(ref.data);
      usage.set(key, [...(usage.get(key) ?? []), `${p.title} · 第 ${i + 1} 步`]);
    });
  }
  return usage;
}

const EMPTY = { id: "", name: "", content: "" };

export function SkillsBoard() {
  const { mode } = useAuth();
  const wb = useWorkbench();
  const qc = useQueryClient();
  const { data: saved, isLoading } = useSavedSkills();
  const usage = useSkillUsage();
  const save = useServerFn(saveSkillFn);
  const remove = useServerFn(deleteSkillFn);
  const read = useServerFn(getSavedSkillFn);
  const fileRef = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState<typeof EMPTY | null>(null);
  const [opening, setOpening] = useState("");
  const saving = useMutation({
    mutationFn: (f: typeof EMPTY) => save({ data: { ...(f.id ? { id: f.id } : {}), name: f.name, content: f.content } }),
    onSuccess: (r) => { toast.success(`已保存 Skill「${r.name}」`); setForm(null); void qc.invalidateQueries({ queryKey: ["saved-skills"] }); },
    onError: (e) => toast.error(e instanceof Error ? e.message : "没有保存成功"),
  });
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > SKILL_MAX_CHARS * 4) { toast.error("这个文件太大了，Skill 说明请控制在 25 万字以内"); return; }
    const text = (await file.text()).replace(/\u0000/g, "");
    if (!text.trim()) { toast.error("文件里没有读到文字"); return; }
    setForm((f) => ({ id: f?.id ?? "", name: f?.name ?? "", content: text.slice(0, SKILL_MAX_CHARS) }));
    toast.success("已读入文件内容，看一眼再保存");
  };
  const edit = async (id: string) => {
    setOpening(id);
    try { const s = await read({ data: { id } }); setForm({ id: s.id, name: s.name, content: s.content }); window.scrollTo({ top: 0, behavior: "smooth" }); }
    catch (e) { toast.error(e instanceof Error ? e.message : "没有打开成功"); }
    finally { setOpening(""); }
  };
  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-border bg-card p-5" aria-label="添加 Skill">
        {form ? (
          <form onSubmit={(e) => { e.preventDefault(); if (form.content.trim()) saving.mutate(form); }}>
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-semibold">{form.id ? "查看 / 修改 Skill" : "添加 Skill"}</h2>
              <button type="button" aria-label="收起" onClick={() => setForm(null)} className="rounded-md p-1 text-muted-foreground hover:bg-muted"><X className="size-4" /></button>
            </div>
            <label className="mt-3 block text-sm">名称<span className="ml-1 text-xs text-muted-foreground">（可不填，会从说明开头取）</span>
              <Input aria-label="Skill 名称" value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：朋友圈口语化写法" className="mt-1" />
            </label>
            <label className="mt-3 block text-sm">Skill 说明
              <Textarea aria-label="Skill 说明" value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value.slice(0, SKILL_MAX_CHARS) })} placeholder="把 SKILL.md 的内容粘贴到这里，或点下面的按钮上传文件…" className="mt-1 min-h-56 font-mono text-xs leading-relaxed" />
            </label>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={!form.content.trim() || saving.isPending}>{saving.isPending ? <Loader2 className="size-4 animate-spin" /> : null}保存</Button>
              <input ref={fileRef} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" aria-label="选择 Skill 说明文件" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ""; void pick(f); }} />
              <Button type="button" variant="outline" onClick={() => fileRef.current?.click()}><FileUp className="size-4" />上传 SKILL.md</Button>
              <span className="text-xs text-muted-foreground">只保存文字，不保存文件本身；不会运行里面的脚本。</span>
            </div>
          </form>
        ) : (
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><ScrollText className="size-5" /></span>
              <p className="min-w-0 text-sm text-muted-foreground">粘贴或上传一份 Skill 说明，存在你的账号下，只有你能看到。之后在业务 SOP 的每一步里可以引用一个。</p>
            </div>
            <Button className="shrink-0" onClick={() => setForm(EMPTY)}><Plus className="size-4" />添加 Skill</Button>
          </div>
        )}
      </section>

      <section aria-label="已保存的 Skill">
        <h2 className="text-sm font-medium">已保存的 Skill{saved?.length ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{saved.length} 个</span> : null}</h2>
        {isLoading ? <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取…</p>
          : !saved?.length ? <p className="mt-3 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground">还没有 Skill。点上面的「添加 Skill」，把你常用的做事规范存进来。</p>
          : (
            <ul className="mt-3 grid gap-3 md:grid-cols-2">
              {saved.map((s) => {
                const used = usage.get(skillRefKey({ id: s.id, name: s.name })) ?? [];
                return (
                  <li key={s.id} className="rounded-2xl border border-border bg-card p-4" data-testid="skill-card">
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
                      <div className="min-w-0">
                        <p className="truncate font-medium">{wb.mask(s.name)}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">已上传 · {s.chars} 字 · {new Date(s.updatedAt).toLocaleDateString()}</p>
                      </div>
                      <span className="flex shrink-0 items-center gap-1">
                        <button type="button" aria-label={`查看或修改 ${s.name}`} title="查看 / 修改" disabled={opening === s.id} onClick={() => void edit(s.id)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-primary">{opening === s.id ? <Loader2 className="size-4 animate-spin" /> : <Pencil className="size-4" />}</button>
                        <ConfirmDelete title={`删除 Skill「${s.name}」？`} trigger={<button type="button" aria-label={`删除 ${s.name}`} title="删除" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"><Trash2 className="size-4" /></button>}
                          onConfirm={async () => { try { await remove({ data: { id: s.id } }); await qc.invalidateQueries({ queryKey: ["saved-skills"] }); if (form?.id === s.id) setForm(null); toast.success("已删除"); return true; } catch { toast.error("没有删除成功"); return false; } }}>
                          <p>会删掉：这份 Skill 说明。删除后不能恢复。</p>
                          <p>会保留：SOP、任务和已有成果都不动。</p>
                          {used.length > 0 && <p className="text-attention-foreground">现在有 {used.length} 处 SOP 步骤在引用它（{used.join("、")}）。删掉后，任务运行到这些步骤会暂停提醒你。</p>}
                        </ConfirmDelete>
                      </span>
                    </div>
                    {s.description && <p className="mt-2 line-clamp-3 text-sm text-muted-foreground">{wb.mask(s.description)}</p>}
                    <p className="mt-3 text-xs text-muted-foreground">{used.length ? `被引用：${used.join("、")}` : "还没有 SOP 步骤引用"}</p>
                  </li>
                );
              })}
            </ul>
          )}
      </section>

      {mode === "local" ? <LocalSkillsCard /> : <p className="text-xs text-muted-foreground">想直接读电脑上的 Skill 文件夹（不用一个个上传），需要用本机版；网页版读不到你的电脑。</p>}
    </div>
  );
}
