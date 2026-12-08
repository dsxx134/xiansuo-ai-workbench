import { createFileRoute, Link } from "@tanstack/react-router";
import { EyeOff, LogOut, Settings, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { WorkspaceCard } from "@/components/workbench/KnowledgeBase";
import { KnowledgeBackupCard } from "@/components/workbench/KnowledgeBackupCard";
import { LocalModelCard } from "@/components/workbench/LocalModelCard";
import { PageHeader } from "@/components/workbench/bits";
import { useAuth } from "@/lib/auth-context";
import { WIPE_WORD, useWorkbench } from "@/lib/workbench-store";
import { AgentConnectCard } from "@/components/workbench/AgentConnectCard";
import { DeviceBridgeCard } from "@/components/workbench/DeviceBridgeCard";
import { ConfirmDelete } from "@/components/workbench/ConfirmDelete";
import { toast } from "sonner";

export const Route = createFileRoute("/settings")({
  head: () => ({
    meta: [
      { title: "设置 · 线索 AI" },
      { name: "description", content: "连接本地工作区、演示时隐藏真实姓名、账号。" },
      { property: "og:title", content: "设置 · 线索 AI" },
      { property: "og:description", content: "连接本地工作区、演示时隐藏真实姓名、账号。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: SettingsPage,
});

function SettingsPage() {
  const wb = useWorkbench();
  const { user, logout, askLogin } = useAuth();
  return (
    <div className="mx-auto max-w-2xl px-5 pb-16 pt-6 md:px-8">
      <PageHeader icon={Settings} title="设置" hint="不常改的东西都放在这里。" />
      {!wb.userId ? (
        <p className="mt-8 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground"><button type="button" onClick={() => askLogin("登录后可以连接本地工作区并保存设置")} className="text-primary hover:underline">登录</button>后可以连接本地工作区并保存设置。</p>
      ) : (
        <div className="mt-6 space-y-4">
          <LocalModelCard />
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5" aria-label="Skill">
            <div className="min-w-0"><h2 className="font-semibold">Skill</h2><p className="text-sm text-muted-foreground">Skill 的添加、查看和电脑文件夹接入，已搬到左侧的「Skill」板块。</p></div>
            <Button asChild variant="outline" size="sm" className="shrink-0"><Link to="/skills">去 Skill 板块</Link></Button>
          </section>
          <WorkspaceCard />
          <KnowledgeBackupCard />
          <AgentConnectCard />
          <DeviceBridgeCard />
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5" aria-label="演示模式">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><EyeOff className="size-5" /></span>
              <label htmlFor="demo-mode" className="min-w-0"><span className="block font-semibold">演示时隐藏真实姓名</span><span className="block text-sm text-muted-foreground">所有页面里客户的真实称呼显示成代称（如“客户 A”）。只影响显示。</span></label>
            </div>
            <Switch id="demo-mode" checked={wb.demoMode} onCheckedChange={(on) => void wb.setDemoMode(on)} />
          </section>
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5" aria-label="账号">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><UserRound className="size-5" /></span>
              <div className="min-w-0"><h2 className="font-semibold">账号</h2><p className="truncate text-sm text-muted-foreground">{user?.email ?? "已登录"}</p></div>
            </div>
            <Button variant="outline" onClick={() => void logout()}><LogOut className="size-4" />退出登录</Button>
          </section>
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-border bg-card p-5" aria-label="删除我的全部数据">
            <div className="min-w-0"><h2 className="font-semibold">删除我的全部数据</h2><p className="text-sm text-muted-foreground">现在有 {wb.tasks.length}{wb.hasMore ? "+" : ""} 件任务、{wb.results.length}{wb.hasMore ? "+" : ""} 份成果、{wb.playbooks.length} 套 SOP、{wb.materials.length} 份资料。单个的可以在各自页面里删。</p></div>
            <ConfirmDelete title="删除我的全部数据？" word={WIPE_WORD} action="全部删除" trigger={<Button variant="outline" className="shrink-0 text-destructive">全部删除</Button>}
              onConfirm={async () => { const ok = await wb.wipeAll(); if (ok) toast.success("已全部删除"); return ok; }}>
              <p>会删掉：全部任务和成果、全部 SOP 和版本、知识库与客户资料、对话记录、任务清单的布局备份和设置。删除后不能恢复。</p>
              <p>会保留：你的登录账号，和你电脑上的原文件。</p>
            </ConfirmDelete>
          </section>
        </div>
      )}
    </div>
  );
}
