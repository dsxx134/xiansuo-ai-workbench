import { createFileRoute, Link } from "@tanstack/react-router";
import { EyeOff, LogOut, Settings, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { WorkspaceCard } from "@/components/workbench/KnowledgeBase";
import { PageHeader } from "@/components/workbench/bits";
import { useAuth } from "@/lib/auth-context";
import { useWorkbench } from "@/lib/workbench-store";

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
  const { user, logout } = useAuth();
  return (
    <div className="mx-auto max-w-2xl px-5 pb-16 pt-6 md:px-8">
      <PageHeader icon={Settings} title="设置" hint="不常改的东西都放在这里。" />
      {!wb.userId ? (
        <p className="mt-8 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground"><Link to="/auth" className="text-primary">登录</Link>后可以连接本地工作区并保存设置。</p>
      ) : (
        <div className="mt-6 space-y-4">
          <WorkspaceCard />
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
        </div>
      )}
    </div>
  );
}
