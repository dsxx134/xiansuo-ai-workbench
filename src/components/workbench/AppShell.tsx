import { Link, useLocation, useParams } from "@tanstack/react-router";
import { BookOpen, CornerUpLeft, Home, Library, ListTree, Menu, Settings, Sparkles, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { AssistantPanel, surfaceOf } from "@/components/workbench/AssistantPanel";
import { useAuth } from "@/lib/auth-context";
import { useWorkbench } from "@/lib/workbench-store";

const NAV = [
  { to: "/", label: "首页", icon: Home, exact: true },
  { to: "/tasks", label: "任务清单", icon: ListTree, badge: true },
  { to: "/playbooks", label: "业务 SOP", icon: BookOpen },
  { to: "/materials", label: "知识库", icon: Library },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const { pendingCount, saveStatus, userId, demoMode, returnTo, setReturnTo, panel } = useWorkbench();
  const { user, ready, mode, askLogin } = useAuth();
  const location = useLocation();
  const params = useParams({ strict: false });
  const surface = surfaceOf(location.pathname);
  const taskId = location.pathname.startsWith("/tasks/") && "id" in params && typeof params.id === "string" ? params.id : null;
  // 对话栏默认展开；窗口太窄时默认收起，记住你上次的选择。
  const [open, setOpen] = useState(true);
  const [mobileNav, setMobileNav] = useState(false);
  useEffect(() => { const saved = window.localStorage.getItem("assistant-open"); setOpen(saved ? saved === "1" : window.innerWidth >= 1000); }, []);
  useEffect(() => { setMobileNav(false); }, [location.pathname]);
  const toggle = (next: boolean) => { setOpen(next); window.localStorage.setItem("assistant-open", next ? "1" : "0"); };
  // 页面上点“看 AI 的工作过程”时，把右侧栏打开。
  useEffect(() => { if (panel.tick) setOpen(true); }, [panel.tick]);
  const active = "bg-card font-medium text-foreground shadow-xs ring-1 ring-border";
  const item = "flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-card hover:text-foreground";
  const navBody = (onPick?: () => void) => (
    <>
      <Link to="/" onClick={onPick} className="mb-7 flex items-center gap-2.5 px-2">
        <img src="/logo.png" alt="线索 AI" width={36} height={36} fetchPriority="high" className="size-9" />
        <span className="min-w-0 leading-tight"><span className="block font-semibold tracking-tight">线索 AI</span><span className="block text-xs text-muted-foreground">一人公司工作台</span></span>
      </Link>
      <nav className="flex flex-col gap-1" aria-label="板块">
        {NAV.map((n) => (
          <Link key={n.to} to={n.to} onClick={onPick} activeOptions={{ exact: "exact" in n }} className={item} activeProps={{ className: active }}>
            <n.icon className="size-4.5" />
            <span className="flex-1">{n.label}</span>
            {"badge" in n && pendingCount > 0 && <span className="rounded-full bg-attention px-1.5 text-xs font-medium text-primary-foreground" aria-label={`${pendingCount} 件事等你`}>{pendingCount}</span>}
          </Link>
        ))}
      </nav>
      <div className="mt-auto space-y-2">
        <Link to="/settings" onClick={onPick} className={item} activeProps={{ className: active }}>
          <Settings className="size-4.5" />
          <span className="min-w-0 flex-1"><span className="block">设置</span>{userId && <span className="block truncate text-[11px] text-muted-foreground" data-testid="signed-in-account">{user?.email ?? "已登录"}</span>}</span>
        </Link>
      </div>
    </>
  );
  return (
    <div className="flex min-h-screen bg-background font-sans text-foreground">
      <aside className="sticky top-0 hidden h-screen w-44 shrink-0 flex-col border-r border-sidebar-border bg-sidebar px-3 py-5 md:flex lg:w-52">
        {navBody()}
      </aside>
      <Sheet open={mobileNav} onOpenChange={setMobileNav}>
        <SheetContent side="left" className="flex w-64 flex-col bg-sidebar px-3 py-5">
          <SheetTitle className="sr-only">工作台导航</SheetTitle>
          <SheetDescription className="sr-only">在首页、任务清单、业务 SOP、知识库和设置之间切换</SheetDescription>
          {navBody(() => setMobileNav(false))}
        </SheetContent>
      </Sheet>
      <main className="min-w-0 flex-1">
        <div className="flex min-h-11 items-center justify-between gap-3 px-4 text-xs text-muted-foreground md:px-8">
          <span className="flex min-w-0 items-center gap-2">
            <button type="button" onClick={() => setMobileNav(true)} aria-label="打开导航" data-testid="mobile-nav-btn" className="relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground md:hidden">
              <Menu className="size-4" />
              {pendingCount > 0 && <span className="absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full bg-attention text-[10px] font-medium text-primary-foreground">{pendingCount}</span>}
            </button>
            <span role="status" className="truncate">{ready ? saveStatus : "正在检查登录…"}{demoMode && <span className="ml-2 rounded-full bg-attention-soft px-2 py-0.5 text-attention-foreground">演示模式 · 已隐藏真实姓名</span>}</span>
          </span>
          <span className="flex shrink-0 items-center gap-3">
            {!userId && (mode === "wechat"
              ? <button type="button" onClick={() => askLogin("登录后保存你的任务、SOP 和成果")} className="font-medium text-primary hover:underline">登录并保存</button>
              : <Link to="/auth" className="font-medium text-primary">登录并保存</Link>)}
            {surface && !open && <button type="button" onClick={() => toggle(true)} className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 font-medium text-primary-foreground shadow-soft"><Sparkles className="size-3.5" />和 AI 说</button>}
          </span>
        </div>
        {returnTo && returnTo.taskId !== taskId && (
          <div className="mx-4 mb-2 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary-soft px-3 py-2 text-sm md:mx-8" role="status">
            <CornerUpLeft className="size-4 shrink-0 text-primary" />
            <span className="min-w-0 flex-1 truncate">你是从「{returnTo.label}」过来的，办完可以直接回去。</span>
            {returnTo.confirm
              ? <Link to="/tasks/$id/confirm" params={{ id: returnTo.taskId }} onClick={() => setReturnTo(null)} className="shrink-0 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground">回到刚才那件事</Link>
              : <Link to="/tasks/$id" params={{ id: returnTo.taskId }} onClick={() => setReturnTo(null)} className="shrink-0 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground">回到刚才那件事</Link>}
            <button type="button" aria-label="不用回去了" onClick={() => setReturnTo(null)} className="shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground"><X className="size-3.5" /></button>
          </div>
        )}
        {children}
      </main>
      {surface && open && <AssistantPanel surface={surface} taskId={taskId} onClose={() => toggle(false)} />}
    </div>
  );
}
