import { useCloudAutoSync } from "@/hooks/use-cloud-auto-sync";
import { useConflictWatch } from "@/hooks/use-conflict-watch";
import { useTelemetryHeartbeat } from "@/hooks/use-telemetry-heartbeat";
import { Link, useLocation, useParams } from "@tanstack/react-router";
import { BookOpen, Cloud, CloudOff, CornerUpLeft, Cpu, Home, Library, ListTree, Lock, Menu, PanelLeftClose, PanelLeftOpen, RefreshCw, ScrollText, Settings, Sparkles, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useAuth } from "@/lib/auth-context";
import { isPrimaryDeviceEngine, isStrictAntigravityLock, primaryEngineBadgeLabel } from "@/lib/device-bridge";
import { capabilitiesFor } from "@/lib/edition";
import { navPendingCounts } from "@/lib/tuning";
import { useWorkbench } from "@/lib/workbench-store";

const SIDEBAR_LS_KEY = "xiansuo-sidebar-collapsed-v1";

// 两组：上面是每天做事的地方，下面是方法和资料（平时不用进）。
const NAV = [
  { to: "/", label: "首页", icon: Home, exact: true },
  { to: "/tasks", label: "任务清单", icon: ListTree, key: "tasks" as const },
  { to: "/playbooks", label: "业务 SOP", icon: BookOpen, group: "方法和资料", key: "playbooks" as const },
  { to: "/materials", label: "知识库", icon: Library, key: "materials" as const },
  { to: "/skills", label: "Skill", icon: ScrollText, key: "skills" as const },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const { pendingCount, memories, kb, materials, saveStatus, userId, demoMode, returnTo, setReturnTo } = useWorkbench();
  const counts = userId
    ? navPendingCounts({
        tasksPending: pendingCount,
        memories,
        openConflicts: kb.conflicts.filter((c) => c.status === "open").length,
        proposedCategories: materials.filter((m) => m.kind === "knowledge" && !!m.proposed_category?.trim()).length,
      })
    : { tasks: pendingCount, playbooks: 0, materials: 0, skills: 0, total: pendingCount };
  // 全站都在看：知识库资料有新增或改动时查一次冲突，查到了弹通知指到知识库。
  useConflictWatch();
  const { user, ready, mode, askLogin } = useAuth();
  const caps = capabilitiesFor(mode);
  useTelemetryHeartbeat(Boolean(userId && caps.telemetryEnabled));
  const cloudSync = useCloudAutoSync(Boolean(userId && caps.cloudSyncEnabled));
  const location = useLocation();
  const params = useParams({ strict: false });
  const taskId = location.pathname.startsWith("/tasks/") && "id" in params && typeof params.id === "string" ? params.id : null;
  const [mobileNav, setMobileNav] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const chatSlotRef = useRef<HTMLDivElement>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const compactDensity =
    typeof location.searchStr === "string"
      ? new URLSearchParams(location.searchStr).get("density") === "compact"
      : false;
  useEffect(() => { setMobileNav(false); }, [location.pathname]);
  useEffect(() => {
    const slot = chatSlotRef.current;
    if (!slot) return;
    const sync = () => setAssistantOpen(slot.childElementCount > 0);
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(slot, { childList: true });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(SIDEBAR_LS_KEY) === "1") setCollapsed(true);
    } catch { /* ignore */ }
  }, []);
  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try { window.localStorage.setItem(SIDEBAR_LS_KEY, next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  };
  const active = "bg-card font-medium text-foreground shadow-xs ring-1 ring-border";
  const activeCollapsed = "relative flex size-10 items-center justify-center rounded-xl bg-card font-medium text-foreground shadow-xs ring-1 ring-border";
  const item = "flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-card hover:text-foreground";
  const itemCollapsed = "relative flex size-10 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-card hover:text-foreground";
  const navBody = (onPick?: () => void, isCollapsed = false) => (
    <>
      {isCollapsed ? (
        <div className="mb-4 flex flex-col items-center gap-2">
          <Link to="/" onClick={onPick} title="线索 AI · 一人公司工作台" aria-label="线索 AI 首页" className="flex size-10 items-center justify-center rounded-xl transition-colors hover:bg-card">
            <img src="/logo.png" alt="线索 AI" width={32} height={32} fetchPriority="high" className="size-8" />
          </Link>
          {!onPick && (
            <button
              type="button"
              onClick={toggleCollapsed}
              data-testid="sidebar-collapse-toggle"
              aria-label="展开侧边栏"
              title="展开侧边栏"
              className="inline-flex size-9 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
            >
              <PanelLeftOpen className="size-4" />
            </button>
          )}
        </div>
      ) : (
        <div className="mb-7 flex items-center justify-between gap-1 px-1">
          <Link to="/" onClick={onPick} className="flex min-w-0 items-center gap-2.5 px-1">
            <img src="/logo.png" alt="线索 AI" width={36} height={36} fetchPriority="high" className="size-9 shrink-0" />
            <span className="min-w-0 leading-tight"><span className="block truncate font-semibold tracking-tight">线索 AI</span><span className="block truncate text-xs text-muted-foreground">一人公司工作台</span></span>
          </Link>
          {!onPick && (
            <button
              type="button"
              onClick={toggleCollapsed}
              data-testid="sidebar-collapse-toggle"
              aria-label="折叠侧边栏"
              title="折叠侧边栏（只保留板块图示）"
              className="shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
            >
              <PanelLeftClose className="size-4" />
            </button>
          )}
        </div>
      )}
      <nav className={`flex flex-col gap-1 ${isCollapsed ? "items-center" : ""}`} aria-label="板块">
        {NAV.map((n) => {
          const count = "key" in n ? counts[n.key] : 0;
          const badgeLabel = "key" in n && n.key === "tasks" ? `${count} 件事等你` : `${count} 项待确认`;
          const linkTitle = count > 0 ? `${n.label}（${badgeLabel}）` : n.label;
          const linkAria = count > 0 ? `${n.label}，${badgeLabel}` : n.label;
          return (
            <Fragment key={n.to}>
            {"group" in n && (isCollapsed
              ? <div className="my-2 h-px w-7 bg-sidebar-border" aria-hidden />
              : <p className="mt-4 px-3 pb-1 text-[11px] font-medium text-muted-foreground" data-testid="nav-group">{n.group}</p>)}
            <Link
              to={n.to}
              onClick={onPick}
              title={linkTitle}
              aria-label={linkAria}
              activeOptions={{ exact: "exact" in n }}
              className={isCollapsed ? itemCollapsed : item}
              activeProps={{ className: isCollapsed ? activeCollapsed : active }}
            >
              <n.icon className="size-4.5 shrink-0" />
              {!isCollapsed && (
                <>
                  <span className="flex-1 truncate">{n.label}</span>
                  {count > 0 && <span className="rounded-full bg-attention px-1.5 text-xs font-medium text-primary-foreground" aria-label={badgeLabel}>{count}</span>}
                </>
              )}
              {isCollapsed && count > 0 && (
                <span className="absolute -right-1 -top-1 flex min-w-4 items-center justify-center rounded-full bg-attention px-1 text-[10px] font-medium leading-4 text-primary-foreground" aria-hidden>
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </Link>
            </Fragment>
          );
        })}
      </nav>
      <div className={`mt-auto space-y-2 ${isCollapsed ? "flex flex-col items-center" : ""}`}>
        <Link
          to="/settings"
          onClick={onPick}
          title={userId ? `设置（${user?.email ?? "已登录"}）` : "设置"}
          aria-label="设置"
          className={isCollapsed ? itemCollapsed : item}
          activeProps={{ className: isCollapsed ? activeCollapsed : active }}
        >
          <Settings className="size-4.5 shrink-0" />
          {!isCollapsed && (
            <span className="min-w-0 flex-1"><span className="block">设置</span>{userId && <span className="block truncate text-[11px] text-muted-foreground" data-testid="signed-in-account">{user?.email ?? "已登录"}</span>}</span>
          )}
          {isCollapsed && userId && (
            <span className="sr-only" data-testid="signed-in-account">{user?.email ?? "已登录"}</span>
          )}
          {isCollapsed && userId && (
            <span aria-hidden className="absolute bottom-1.5 right-1.5 size-2 rounded-full border border-sidebar bg-success" />
          )}
        </Link>
      </div>
    </>
  );
  const engineTooltip = isPrimaryDeviceEngine(kb.bridge.primaryEngine)
    ? `当前主 AI 引擎：${primaryEngineBadgeLabel(kb.bridge.primaryEngine)}${isStrictAntigravityLock(kb.bridge.primaryEngine) ? "（已锁定禁止静默回退 DeepSeek）" : ""}，点击前往设置调整`
    : "当前主 AI 引擎：内置 DeepSeek，点击前往设置切换 Antigravity 接管";
  const syncLabel =
    cloudSync.phase === "syncing"
      ? "同步中…"
      : cloudSync.phase === "offline"
        ? "离线待同步"
        : cloudSync.phase === "error"
          ? "同步待重试"
          : "云端已对齐";
  const syncTooltip = cloudSync.lastError
    ? `${cloudSync.lastError}（点击重试）`
    : cloudSync.status?.lastSyncAt
      ? `上次对齐：${new Date(cloudSync.status.lastSyncAt).toLocaleString("zh-CN", { hour12: false })}（点击立即双向对齐）`
      : "点击立即与云端双向对齐";
  const pillLabelClass = compactDensity ? "header-pill-label sr-only" : "header-pill-label";
  return (
    <div
      data-testid="app-shell"
      data-assistant={assistantOpen ? "open" : "closed"}
      data-density={compactDensity ? "compact" : "default"}
      className="flex min-h-screen overflow-x-clip bg-background font-sans text-foreground"
    >
      <aside
        data-testid="desktop-sidebar"
        data-collapsed={collapsed ? "true" : "false"}
        className={`sticky top-0 hidden h-screen shrink-0 flex-col border-r border-sidebar-border bg-sidebar py-5 transition-[width] duration-200 md:flex ${collapsed ? "w-16 items-center px-2" : "w-44 px-3 lg:w-52"}`}
      >
        {navBody(undefined, collapsed)}
      </aside>
      <Sheet open={mobileNav} onOpenChange={setMobileNav}>
        <SheetContent side="left" className="flex w-64 flex-col bg-sidebar px-3 py-5">
          <SheetTitle className="sr-only">工作台导航</SheetTitle>
          <SheetDescription className="sr-only">在首页、任务清单、业务 SOP、知识库和设置之间切换</SheetDescription>
          {navBody(() => setMobileNav(false), false)}
        </SheetContent>
      </Sheet>
      <main className="min-w-0 flex-1">
        <div
          data-testid="app-header-bar"
          className="sticky top-0 z-30 flex min-h-11 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-border/60 bg-background/95 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur md:static md:flex-nowrap md:border-b-0 md:bg-transparent md:px-8"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <button type="button" onClick={() => setMobileNav(true)} aria-label="打开导航" data-testid="mobile-nav-btn" className="relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground md:hidden">
              <Menu className="size-4" />
              {counts.total > 0 && <span className="absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full bg-attention text-[10px] font-medium text-primary-foreground">{counts.total}</span>}
            </button>
            <span role="status" data-testid="save-status" className="min-w-0 flex-1 truncate">
              {ready ? saveStatus : "正在检查登录…"}
              {demoMode && (
                <span title="演示模式 · 已隐藏真实姓名" className="ml-2 rounded-full bg-attention-soft px-2 py-0.5 text-attention-foreground">
                  演示模式<span className={pillLabelClass}> · 已隐藏真实姓名</span>
                </span>
              )}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5 sm:gap-3">
            {userId && (
              <Link
                to="/settings"
                data-testid="primary-engine-pill"
                aria-label={engineTooltip}
                title={engineTooltip}
                className={`inline-flex items-center gap-1.5 rounded-full border py-0.5 text-[11px] font-medium transition-colors ${compactDensity ? "px-2" : "px-2 min-[480px]:px-2.5"} ${
                  isPrimaryDeviceEngine(kb.bridge.primaryEngine)
                    ? "border-primary/35 bg-primary-soft text-primary hover:bg-primary/15"
                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                }`}
              >
                {isPrimaryDeviceEngine(kb.bridge.primaryEngine) ? (
                  <Cpu className="size-3 shrink-0" />
                ) : (
                  <Sparkles className="size-3 shrink-0" />
                )}
                <span className={`${pillLabelClass} max-w-36 truncate sm:max-w-44`}>{primaryEngineBadgeLabel(kb.bridge.primaryEngine)}</span>
                {isStrictAntigravityLock(kb.bridge.primaryEngine) && <Lock className="size-2.5 shrink-0" aria-label="已锁定防回退" />}
              </Link>
            )}
            {cloudSync.phase !== "hidden" && (
              cloudSync.phase === "paused" ? (
                <Link
                  to="/settings"
                  data-testid="cloud-sync-pill"
                  aria-label="自动双向同步已暂停，点击前往设置开启"
                  title="自动双向同步已暂停，点击前往设置开启"
                  className={`inline-flex items-center gap-1.5 rounded-full border border-border bg-card py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground ${compactDensity ? "px-2" : "px-2 min-[480px]:px-2.5"}`}
                >
                  <Cloud className="size-3 shrink-0" />
                  <span className={pillLabelClass}>自动同步已暂停</span>
                </Link>
              ) : (
                <button
                  type="button"
                  data-testid="cloud-sync-pill"
                  disabled={cloudSync.phase === "syncing"}
                  onClick={() => void cloudSync.syncNow()}
                  aria-label={`${syncLabel}：${syncTooltip}`}
                  title={syncTooltip}
                  className={`inline-flex items-center gap-1.5 rounded-full border py-0.5 text-[11px] transition-colors ${compactDensity ? "px-2" : "px-2 min-[480px]:px-2.5"} ${
                    cloudSync.phase === "offline" || cloudSync.phase === "error"
                      ? "border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300"
                      : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300"
                  }`}
                >
                  {cloudSync.phase === "syncing" ? (
                    <RefreshCw className="size-3 shrink-0 animate-spin" />
                  ) : cloudSync.phase === "offline" || cloudSync.phase === "error" ? (
                    <CloudOff className="size-3 shrink-0" />
                  ) : (
                    <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
                  )}
                  <span className={pillLabelClass}>{syncLabel}</span>
                </button>
              )
            )}
            {!userId && (caps.isWechat
              ? <button type="button" onClick={() => askLogin("登录后保存你的任务、SOP 和成果")} className="font-medium text-primary hover:underline">登录并保存</button>
              : <Link to="/auth" className="font-medium text-primary">登录并保存</Link>)}
          </span>
        </div>
        {returnTo && returnTo.taskId !== taskId && (
          <div className="mx-4 mb-2 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary-soft px-3 py-2 text-sm md:mx-8" role="status">
            <CornerUpLeft className="size-4 shrink-0 text-primary" />
            <span className="min-w-0 flex-1 truncate">你是从「{returnTo.label}」过来的，办完可以直接回去。</span>
            <Link to="/tasks/$id" params={{ id: returnTo.taskId }} onClick={() => setReturnTo(null)} className="shrink-0 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground">回到刚才那件事</Link>
            <button type="button" aria-label="不用回去了" onClick={() => setReturnTo(null)} className="shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground"><X className="size-3.5" /></button>
          </div>
        )}
        {children}
      </main>
      {/* 右侧统一 AI 对话栏插槽（宽屏贴顶到底、无对话栏时宽度为 0；全屏最多三列）。 */}
      <div ref={chatSlotRef} id="chat-side-slot" className="sticky top-0 hidden h-screen shrink-0 xl:flex" />
    </div>
  );
}
