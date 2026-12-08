// 本机版专属「本机 Skill」卡片：自动找到常见的 Skill 文件夹，接入后只读；移除只删工作台记录。
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { BookOpenCheck, FolderPlus, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/lib/auth-context";
import { addSkillDirFn, getSkillsFn, removeSkillDirFn, type SkillOverview } from "@/lib/skills.functions";
import { ConfirmDelete } from "./ConfirmDelete";

export function useLocalSkills() {
  const { mode, user } = useAuth();
  const fetchSkills = useServerFn(getSkillsFn);
  return useQuery<SkillOverview>({ queryKey: ["local-skills"], queryFn: () => fetchSkills(), enabled: mode === "local" && Boolean(user), staleTime: 30_000 });
}

export function LocalSkillsCard() {
  const { mode } = useAuth();
  const qc = useQueryClient();
  const { data, isFetching, refetch } = useLocalSkills();
  const add = useServerFn(addSkillDirFn);
  const remove = useServerFn(removeSkillDirFn);
  const [path, setPath] = useState("");
  const addDir = useMutation({
    mutationFn: (dir: string) => add({ data: { dir } }),
    onSuccess: (r) => { toast.success(`已接入，找到 ${r.count} 个 Skill`); setPath(""); void qc.invalidateQueries({ queryKey: ["local-skills"] }); },
    onError: (e) => toast.error(e instanceof Error ? e.message : "没有接入成功"),
  });
  if (mode !== "local") return null;
  return (
    <section className="rounded-2xl border border-border bg-card p-5" aria-label="本机 Skill">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><BookOpenCheck className="size-5" /></span>
          <div className="min-w-0"><h2 className="font-semibold">本机 Skill</h2><p className="text-sm text-muted-foreground">接入电脑上的 Skill 文件夹（只读），业务 SOP 的每一步可以引用一个，AI 按它的说明做。不会运行里面的脚本。</p></div>
        </div>
        <Button size="sm" variant="outline" className="shrink-0" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}重新扫描</Button>
      </div>
      {data?.candidates.length ? (
        <div className="mt-4 space-y-2">
          <p className="text-xs font-medium text-muted-foreground">发现可接入</p>
          {data.candidates.map((c) => (
            <div key={c.dir} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl bg-muted/55 px-3 py-2">
              <p className="min-w-0 truncate text-sm"><span className="font-mono text-xs">{c.dir}</span> · {c.count} 个 Skill</p>
              <Button size="sm" disabled={addDir.isPending} onClick={() => addDir.mutate(c.dir)}>接入（只读）</Button>
            </div>
          ))}
        </div>
      ) : null}
      {data?.dirs.length ? (
        <div className="mt-4 space-y-3">
          <p className="text-xs font-medium text-muted-foreground">已接入</p>
          {data.dirs.map((d) => (
            <div key={d.dir} className="rounded-xl border border-border/80 p-3">
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                <p className="min-w-0 truncate font-mono text-xs">{d.dir}</p>
                <ConfirmDelete title="移除这个 Skill 文件夹？" action="移除" trigger={<Button size="sm" variant="ghost" className="text-destructive">移除</Button>}
                  onConfirm={async () => { try { await remove({ data: { dir: d.dir } }); await qc.invalidateQueries({ queryKey: ["local-skills"] }); toast.success("已移除"); return true; } catch { toast.error("没有移除成功"); return false; } }}>
                  <p>只删工作台里的接入记录，电脑上的文件不动。引用了这里 Skill 的 SOP 步骤，下次运行到时会暂停提醒。</p>
                </ConfirmDelete>
              </div>
              {!d.ok ? <p className="mt-2 text-xs text-destructive">这个文件夹现在找不到了。</p>
                : d.skills.length ? (
                  <ul className="mt-2 space-y-1">{d.skills.map((s) => <li key={s.name} className="text-xs"><span className="font-medium text-foreground">{s.title}</span>{s.description ? <span className="text-muted-foreground"> · {s.description}</span> : null}</li>)}</ul>
                ) : <p className="mt-2 text-xs text-muted-foreground">里面还没有带 SKILL.md 的文件夹。</p>}
            </div>
          ))}
        </div>
      ) : null}
      <form className="mt-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (path.trim()) addDir.mutate(path.trim()); }}>
        <Input aria-label="Skill 文件夹路径" value={path} onChange={(e) => setPath(e.target.value)} placeholder="手填文件夹路径，如 ~/my-skills" className="min-w-0 flex-1" />
        <Button type="submit" variant="outline" disabled={!path.trim() || addDir.isPending}><FolderPlus className="size-4" />接入</Button>
      </form>
    </section>
  );
}
