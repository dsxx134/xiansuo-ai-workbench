// 设置页「外部 Agent 与设备」：极简组合卡，整合主 AI 引擎选择、出站执行设备、到点激活与主动通知及入站 MCP 接入。
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Bell, ChevronRight, Cpu, Plus, RefreshCw, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { BridgeDevicesSection } from "./BridgeDevicesSection";
import { McpConnectSection } from "./McpConnectSection";
import { PrimaryEngineCard } from "./PrimaryEngineCard";
import { listAgentGrants } from "@/lib/agent-access.functions";
import { useBridgeState } from "@/hooks/use-bridge-state";
import { useAuth } from "@/lib/auth-context";
import { saveOwnerNotifyConfigFn, sendTestOwnerNotificationFn } from "@/lib/bridge.functions";
import {
  DEFAULT_PRIMARY_ENGINE,
  type PrimaryEngineConfig,
  type PublicBridgeDevice,
} from "@/lib/device-bridge";
import { PUBLIC_ORIGIN } from "@/lib/hosting";
import {
  DEFAULT_OWNER_NOTIFY_SETTINGS,
  type AutoActivationRun,
  type OwnerNotifyLog,
  type OwnerNotifySettings,
} from "@/lib/settings-shape";
import { useWorkbench } from "@/lib/workbench-store";

type WebhookPlatform = OwnerNotifySettings["channels"]["webhook"]["platform"];

const WEBHOOK_PLATFORMS: readonly { value: WebhookPlatform; label: string }[] = [
  { value: "feishu_webhook", label: "飞书群机器人 Webhook" },
  { value: "dingtalk", label: "钉钉机器人 Webhook" },
  { value: "wecom", label: "企业微信 Webhook" },
  { value: "generic", label: "通用 JSON Webhook" },
];

const RUN_STATUS_META: Record<AutoActivationRun["status"], { label: string; cls: string }> = {
  dispatched: { label: "已派发", cls: "bg-success/15 text-success" },
  skipped_offline: { label: "设备离线", cls: "bg-muted text-muted-foreground" },
  skipped_missed: { label: "过点跳过", cls: "bg-muted text-muted-foreground" },
  skipped_human: { label: "待人审", cls: "bg-attention-soft text-attention-foreground" },
  failed: { label: "受阻", cls: "bg-destructive/15 text-destructive" },
};

const NOTIFY_STATUS_META: Record<OwnerNotifyLog["status"], { label: string; cls: string }> = {
  sent: { label: "已发送", cls: "bg-success/15 text-success" },
  queued: { label: "排队中", cls: "bg-primary-soft text-primary" },
  failed: { label: "失败", cls: "bg-destructive/15 text-destructive" },
  skipped: { label: "已跳过", cls: "bg-muted text-muted-foreground" },
};

const CHANNEL_LABEL: Record<string, string> = {
  feishuBot: "飞书",
  desktop: "桌面",
  webhook: "Webhook",
};

function ownerNotifySummary(cfg: Pick<OwnerNotifySettings, "enabled" | "channels">): string {
  if (!cfg.enabled) return "未开启";
  const parts: string[] = [];
  if (cfg.channels.feishuBot.enabled) parts.push("飞书");
  if (cfg.channels.desktop.enabled) parts.push("桌面");
  if (cfg.channels.webhook.enabled && cfg.channels.webhook.url.trim()) parts.push("Webhook");
  return parts.length > 0 ? `已开启 · ${parts.join("+")}` : "已开启 · 未选通道";
}

function recentTop5<T extends { at?: string }>(items: readonly T[]): T[] {
  return [...items]
    .sort((a, b) => {
      const ta = a.at ? Date.parse(a.at) : 0;
      const tb = b.at ? Date.parse(b.at) : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    })
    .slice(0, 5);
}

function compactAt(iso: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(5, 16).replace("T", " ");
  return new Date(ts).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function OwnerNotifySection({ devices }: { devices: PublicBridgeDevice[] }) {
  const wb = useWorkbench();
  const saveNotifyFn = useServerFn(saveOwnerNotifyConfigFn);
  const testNotifyFn = useServerFn(sendTestOwnerNotificationFn);

  const serverCfg: OwnerNotifySettings = wb.kb?.ownerNotify ?? DEFAULT_OWNER_NOTIFY_SETTINGS;
  const serverCfgSig = JSON.stringify({
    enabled: serverCfg.enabled,
    notifyOnTaskDone: serverCfg.notifyOnTaskDone,
    channels: serverCfg.channels,
    quietHours: serverCfg.quietHours,
  });

  const [open, setOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [enabled, setEnabled] = useState(serverCfg.enabled);
  const [notifyOnTaskDone, setNotifyOnTaskDone] = useState(serverCfg.notifyOnTaskDone);
  const [feishuEnabled, setFeishuEnabled] = useState(serverCfg.channels.feishuBot.enabled);
  const [feishuOpenId, setFeishuOpenId] = useState(serverCfg.channels.feishuBot.targetOpenId);
  const [desktopEnabled, setDesktopEnabled] = useState(serverCfg.channels.desktop.enabled);
  const [webhookEnabled, setWebhookEnabled] = useState(serverCfg.channels.webhook.enabled);
  const [webhookPlatform, setWebhookPlatform] = useState<WebhookPlatform>(serverCfg.channels.webhook.platform);
  const [webhookUrl, setWebhookUrl] = useState(serverCfg.channels.webhook.url);
  const [quietEnabled, setQuietEnabled] = useState(serverCfg.quietHours.enabled);
  const [quietStart, setQuietStart] = useState(serverCfg.quietHours.start || "23:30");
  const [quietEnd, setQuietEnd] = useState(serverCfg.quietHours.end || "07:30");

  useEffect(() => {
    setEnabled(serverCfg.enabled);
    setNotifyOnTaskDone(serverCfg.notifyOnTaskDone);
    setFeishuEnabled(serverCfg.channels.feishuBot.enabled);
    setFeishuOpenId(serverCfg.channels.feishuBot.targetOpenId);
    setDesktopEnabled(serverCfg.channels.desktop.enabled);
    setWebhookEnabled(serverCfg.channels.webhook.enabled);
    setWebhookPlatform(serverCfg.channels.webhook.platform);
    setWebhookUrl(serverCfg.channels.webhook.url);
    setQuietEnabled(serverCfg.quietHours.enabled);
    setQuietStart(serverCfg.quietHours.start || "23:30");
    setQuietEnd(serverCfg.quietHours.end || "07:30");
  }, [serverCfgSig]);

  const draftCfg = {
    enabled,
    channels: {
      feishuBot: { enabled: feishuEnabled, targetOpenId: feishuOpenId },
      desktop: { enabled: desktopEnabled },
      webhook: { enabled: webhookEnabled, platform: webhookPlatform, url: webhookUrl },
    },
  };
  const summaryText = ownerNotifySummary(draftCfg);

  const feishuStates = devices
    .filter((d) => d.online)
    .map((d) => (d as PublicBridgeDevice & { feishuReady?: boolean }).feishuReady)
    .filter((v): v is boolean => typeof v === "boolean");
  const feishuStatusLabel = feishuStates.some(Boolean)
    ? "本机飞书已就绪"
    : feishuStates.length > 0
      ? "本机飞书未就绪"
      : "本机 lark-cli 就绪检测";
  const feishuStatusCls = feishuStates.some(Boolean)
    ? "bg-success/15 text-success"
    : feishuStates.length > 0
      ? "bg-attention-soft text-attention-foreground"
      : "bg-muted text-muted-foreground";

  const recentRuns = useMemo(() => recentTop5(wb.kb?.autoActivation?.runs ?? []), [wb.kb?.autoActivation?.runs]);
  const recentLogs = useMemo(() => recentTop5(serverCfg.logs ?? []), [serverCfg.logs]);
  const taskTitleById = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of wb.tasks ?? []) m.set(t.id, t.title);
    return m;
  }, [wb.tasks]);

  const isDirty =
    enabled !== serverCfg.enabled ||
    notifyOnTaskDone !== serverCfg.notifyOnTaskDone ||
    feishuEnabled !== serverCfg.channels.feishuBot.enabled ||
    feishuOpenId.trim() !== serverCfg.channels.feishuBot.targetOpenId.trim() ||
    desktopEnabled !== serverCfg.channels.desktop.enabled ||
    webhookEnabled !== serverCfg.channels.webhook.enabled ||
    webhookPlatform !== serverCfg.channels.webhook.platform ||
    webhookUrl.trim() !== serverCfg.channels.webhook.url.trim() ||
    quietEnabled !== serverCfg.quietHours.enabled ||
    quietStart !== (serverCfg.quietHours.start || "23:30") ||
    quietEnd !== (serverCfg.quietHours.end || "07:30");

  const handleSave = async () => {
    const cleanStart = /^\d{2}:\d{2}$/.test(quietStart) ? quietStart : "23:30";
    const cleanEnd = /^\d{2}:\d{2}$/.test(quietEnd) ? quietEnd : "07:30";
    setSaving(true);
    try {
      await saveNotifyFn({
        data: {
          enabled,
          notifyOnTaskDone,
          channels: {
            feishuBot: { enabled: feishuEnabled, targetOpenId: feishuOpenId.trim() },
            desktop: { enabled: desktopEnabled },
            webhook: { enabled: webhookEnabled, platform: webhookPlatform, url: webhookUrl.trim() },
          },
          quietHours: {
            enabled: quietEnabled,
            start: cleanStart,
            end: cleanEnd,
          },
        },
      });
      await wb.refresh?.();
      toast.success("已保存到点激活与主动通知设置");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存通知设置失败");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await testNotifyFn();
      await wb.refresh?.();
      if (!res?.ok) {
        toast.error(
          res?.reason === "no_channel_enabled"
            ? "请先勾选至少一个通知通道并保存后再测试"
            : `测试通知未发出：${res?.reason || "请检查通道配置"}`,
        );
      } else if (res.deliveredDirectly) {
        toast.success("测试通知已通过 Webhook 发送成功");
      } else if (res.onlineDeviceCount > 0) {
        toast.success("测试通知已发出，本机正在投递飞书与桌面提醒");
      } else {
        toast.success("测试通知已入队，待本机设备上线后自动投递");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "发送测试通知失败");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="mt-4 border-t border-border/70 pt-3.5" data-testid="owner-notify-section">
      <button
        type="button"
        aria-expanded={open}
        data-testid="owner-notify-toggle-panel"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/45"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`} />
          <Bell className="size-3.5 shrink-0 text-primary" />
          <span className="font-medium text-foreground">到点激活与主动通知</span>
          <span
            data-testid="owner-notify-summary-pill"
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              enabled ? "bg-primary-soft text-primary" : "bg-muted text-muted-foreground"
            }`}
          >
            {summaryText}
          </span>
          <span
            data-testid="owner-notify-feishu-status"
            title="由在线本机设备通过 lark-cli auth status 自动检测飞书机器人就绪状态"
            className={`rounded-full px-2 py-0.5 text-[11px] ${feishuStatusCls}`}
          >
            {feishuStatusLabel}
          </span>
        </div>
        <span className="shrink-0 text-[11px] text-muted-foreground">{open ? "收起" : "展开配置"}</span>
      </button>

      {open && (
        <div className="mt-2.5 space-y-3 rounded-xl border border-border/80 bg-background/60 p-3.5 text-xs">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor="owner-notify-enabled" className="min-w-0">
              <span className="block font-medium text-foreground">任务待验收/受阻时主动通知我</span>
              <span className="block text-[11px] text-muted-foreground">
                同类提醒 60 分钟自动去重，只推标题、摘要与工作台直达链接，不泄露密钥与客户正文。
              </span>
            </label>
            <Switch
              id="owner-notify-enabled"
              data-testid="owner-notify-enabled"
              aria-label="任务待验收/受阻时主动通知我"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </div>

          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <p className="font-medium text-muted-foreground">推送通道</p>
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  data-testid="owner-notify-channel-feishu"
                  checked={feishuEnabled}
                  onChange={(e) => setFeishuEnabled(e.target.checked)}
                  className="size-3.5 accent-primary"
                />
                <span>飞书机器人私聊（复用本机 lark-cli，零密钥上传云端）</span>
              </label>
              {feishuEnabled && (
                <div className="pl-5">
                  <Input
                    aria-label="飞书接收人 open_id"
                    data-testid="owner-notify-feishu-openid"
                    value={feishuOpenId}
                    maxLength={120}
                    onChange={(e) => setFeishuOpenId(e.target.value)}
                    placeholder="可选 open_id（留空自动识别本机登录账号）"
                    className="h-8 text-xs"
                  />
                </div>
              )}

              <label className="flex items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  data-testid="owner-notify-channel-desktop"
                  checked={desktopEnabled}
                  onChange={(e) => setDesktopEnabled(e.target.checked)}
                  className="size-3.5 accent-primary"
                />
                <span>本机桌面提醒（macOS 通知 / Windows 气泡）</span>
              </label>

              <label className="flex items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  data-testid="owner-notify-channel-webhook"
                  checked={webhookEnabled}
                  onChange={(e) => setWebhookEnabled(e.target.checked)}
                  className="size-3.5 accent-primary"
                />
                <span>自定义 Webhook</span>
              </label>
              {webhookEnabled && (
                <div className="flex flex-wrap items-center gap-2 pl-5">
                  <select
                    aria-label="Webhook 平台"
                    data-testid="owner-notify-webhook-platform"
                    value={webhookPlatform}
                    onChange={(e) => setWebhookPlatform(e.target.value as WebhookPlatform)}
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  >
                    {WEBHOOK_PLATFORMS.map((p) => (
                      <option key={p.value} value={p.value}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  <Input
                    aria-label="Webhook URL"
                    data-testid="owner-notify-webhook-url"
                    value={webhookUrl}
                    maxLength={500}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://…"
                    className="h-8 min-w-44 flex-1 text-xs"
                  />
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <label className="flex items-center gap-2 text-foreground">
              <input
                type="checkbox"
                data-testid="owner-notify-task-done"
                checked={notifyOnTaskDone}
                onChange={(e) => setNotifyOnTaskDone(e.target.checked)}
                className="size-3.5 accent-primary"
              />
              <span>整条任务完成也通知（默认关闭）</span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  data-testid="owner-notify-quiet-enabled"
                  checked={quietEnabled}
                  onChange={(e) => setQuietEnabled(e.target.checked)}
                  className="size-3.5 accent-primary"
                />
                <span>免打扰时段（静音桌面弹窗）</span>
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="time"
                  aria-label="免打扰开始时间"
                  value={quietStart}
                  disabled={!quietEnabled}
                  onChange={(e) => setQuietStart(e.target.value)}
                  className="h-7 rounded-md border border-input bg-background px-1.5 text-xs disabled:opacity-50"
                />
                <span className="text-muted-foreground">至</span>
                <input
                  type="time"
                  aria-label="免打扰结束时间"
                  value={quietEnd}
                  disabled={!quietEnabled}
                  onChange={(e) => setQuietEnd(e.target.value)}
                  className="h-7 rounded-md border border-input bg-background px-1.5 text-xs disabled:opacity-50"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="h-7 px-3 text-xs"
                data-testid="owner-notify-save-btn"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? "保存中…" : "保存通知设置"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-3 text-xs"
                data-testid="owner-notify-test-btn"
                disabled={testing}
                onClick={() => void handleTest()}
              >
                <Send className="size-3" />
                {testing ? "发送中…" : "发一条测试通知"}
              </Button>
            </div>
            {isDirty && <span className="text-[11px] text-attention-foreground">有未保存改动</span>}
          </div>

          <div className="border-t border-border/60 pt-2.5">
            <button
              type="button"
              aria-expanded={historyOpen}
              data-testid="owner-notify-history-toggle"
              onClick={() => setHistoryOpen((v) => !v)}
              className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className={`size-3 transition-transform ${historyOpen ? "rotate-90" : ""}`} />
              <span>
                最近记录（到点激活 {recentRuns.length} · 通知推送 {recentLogs.length}）
              </span>
            </button>

            {historyOpen && (
              <div className="mt-2 grid gap-3 sm:grid-cols-2" data-testid="owner-notify-history">
                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-muted-foreground">最近 5 条到点自动激活</p>
                  {recentRuns.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">暂无到点自动激活记录。</p>
                  ) : (
                    <ul className="space-y-1">
                      {recentRuns.map((run) => {
                        const meta = RUN_STATUS_META[run.status] ?? { label: run.status, cls: "bg-muted text-muted-foreground" };
                        const title = taskTitleById.get(run.taskId) || run.taskId.slice(0, 8);
                        return (
                          <li key={`${run.slotKey}-${run.at}`} className="rounded-lg border border-border/60 bg-muted/20 px-2 py-1.5 text-[11px]">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="min-w-0 truncate font-medium text-foreground">{wb.mask(title)}</span>
                              <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${meta.cls}`}>{meta.label}</span>
                            </div>
                            <div className="mt-0.5 flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                              <span className="truncate">{run.reason || run.scheduleAt || "定时触发"}</span>
                              <span className="shrink-0 tabular-nums">{compactAt(run.at)}</span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-muted-foreground">最近 5 条主动推送记录</p>
                  {recentLogs.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">暂无通知推送记录。</p>
                  ) : (
                    <ul className="space-y-1">
                      {recentLogs.map((entry) => {
                        const meta = NOTIFY_STATUS_META[entry.status] ?? { label: entry.status, cls: "bg-muted text-muted-foreground" };
                        const chText = entry.channels.map((c) => CHANNEL_LABEL[c] ?? c).join("+");
                        return (
                          <li key={`${entry.id}-${entry.at}`} className="rounded-lg border border-border/60 bg-muted/20 px-2 py-1.5 text-[11px]">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="min-w-0 truncate font-medium text-foreground">{entry.title || entry.kind}</span>
                              <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${meta.cls}`}>{meta.label}</span>
                            </div>
                            <div className="mt-0.5 flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                              <span className="truncate">{entry.error || chText || entry.kind}</span>
                              <span className="shrink-0 tabular-nums">{compactAt(entry.at)}</span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function AgentConnectCard() {
  const { mode, user } = useAuth();
  const listFn = useServerFn(listAgentGrants);
  const { data: bridgeData, refetch: refetchBridge, isFetching: bridgeFetching } = useBridgeState(true, user?.id ?? null);
  const [addOpen, setAddOpen] = useState(false);

  const [origin, setOrigin] = useState(PUBLIC_ORIGIN || "");
  useEffect(() => {
    if (!PUBLIC_ORIGIN && typeof window !== "undefined") setOrigin(window.location.origin);
  }, []);

  const grantsQ = useQuery({
    queryKey: ["agent-grants"],
    queryFn: () => listFn(),
    enabled: mode === "wechat",
  });

  const baseUrl = origin || (typeof window !== "undefined" ? window.location.origin : "http://localhost:3300");
  const showBridge = bridgeData ? bridgeData.supported : true;
  const devices = bridgeData?.devices ?? [];
  const jobs = bridgeData?.jobs ?? [];
  const primaryEngine: PrimaryEngineConfig = bridgeData?.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;
  const grants = grantsQ.data ?? [];
  const mcpReady = mode !== "wechat" || grants.length > 0;

  return (
    <section
      className="rounded-2xl border border-border bg-card p-5"
      aria-label="外部 Agent 与设备"
      data-testid="agent-connect"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Cpu className="size-5" />
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold">外部 Agent 与设备</h2>
            <p className="text-sm text-muted-foreground">
              连接外部 Agent（MCP）或私人电脑执行任务；确认、发布、花钱仍只由你本人点。
            </p>
          </div>
        </div>
        {showBridge && devices.length > 0 && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setAddOpen((v) => !v)}
            >
              <Plus className="size-3.5" />
              {addOpen ? "收起" : "添加设备"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="刷新设备状态"
              onClick={() => void refetchBridge()}
              disabled={bridgeFetching}
            >
              <RefreshCw className={`size-4 ${bridgeFetching ? "animate-spin" : ""}`} />
            </Button>
          </div>
        )}
      </div>

      <PrimaryEngineCard devices={devices} primaryEngine={primaryEngine} showBridge={showBridge} />

      <BridgeDevicesSection
        devices={devices}
        jobs={jobs}
        baseUrl={baseUrl}
        showBridge={showBridge}
        mcpReady={mcpReady}
        addOpen={addOpen}
        onAddOpenChange={setAddOpen}
        onRefetchBridge={refetchBridge}
      />

      {showBridge && <OwnerNotifySection devices={devices} />}

      <McpConnectSection devices={devices} grants={grants} baseUrl={baseUrl} mode={mode} />
    </section>
  );
}
