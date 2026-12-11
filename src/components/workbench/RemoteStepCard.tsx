// 任务页步骤执行卡（Antigravity 主引擎接管 / 跨设备定向执行 · R2 + 右侧 Session 映射瘦身版）：
// - mappedToRightSession=true（任务页默认）：运行/排队态瘦身为 1 行紧凑进度条，点击展开/定位右侧任务专属执行 Session；
//   离线或执行失败/中止态展示紧凑异常条及直达兜底操作，按需点「切换设备/录屏」可原地展开完整 3 控件手动派单卡；
// - 独立/手动展开态显露 3 个高频可控项：目标设备 <Select>、执行 Agent <Select>、直接指令输入 + 发送/开始执行按钮；
// - 工程细节（cwd 目录、recentDirs 快捷药丸、cwdMode、conversationId 会话续跑开关、非录屏时的录屏时长）收进默认折叠的「高级设置」；
// - 统一复用 useBridgeTakeover 状态机，绝不静默降级至 DeepSeek 或 hydrogen/flash。
import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  ChevronDown,
  Clock3,
  FolderGit2,
  Laptop,
  Loader2,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Video,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useBridgeTakeover } from "@/hooks/use-bridge-takeover";
import { formatJobSessionBadge } from "@/lib/session-cascade";
import {
  BRIDGE_AGENT_PRESETS,
  BRIDGE_CONN_STATUS_LABEL,
  BRIDGE_CWD_MODES,
  BRIDGE_CWD_MODE_LABEL,
  BRIDGE_RECORD_SEC_DEFAULT,
  BRIDGE_RUNTIME_STATUS_LABEL,
  formatDeviceShortLabel,
  formatEngineModelLabel,
  isDeviceExecutor,
  isPrimaryDeviceEngine,
  isStrictAntigravityLock,
  latestConversationForTask,
  runtimeStatusOf,
  shortenDirLabel,
  type BridgeAgent,
  type BridgeCwdMode,
} from "@/lib/device-bridge";
import type { WorkflowStep } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";

interface Props {
  taskId: string;
  revision: number;
  step: WorkflowStep;
  paused: boolean;
  working: string | null;
  hasOutput: boolean;
  forceShow?: boolean;
  onHide?: () => void;
  mappedToRightSession?: boolean | undefined;
  onFocusRightSession?: (() => void) | undefined;
}

function cleanAgentDisplayName(agentId: string, label: string, primaryModel: string): string {
  if (agentId === "agy-app") {
    return `Antigravity · ${formatEngineModelLabel(primaryModel)}`;
  }
  return label.replace(/（可见会话）$/, "").trim() || agentId;
}

function statusDotClass(status: "online" | "reconnecting" | "offline" | "pending" | "revoked"): string {
  if (status === "online") return "bg-emerald-500";
  if (status === "reconnecting") return "bg-amber-400";
  return "bg-muted-foreground/45";
}

export function RemoteStepCard({
  taskId,
  revision,
  step,
  paused,
  working,
  hasOutput,
  forceShow = false,
  onHide,
  mappedToRightSession = false,
  onFocusRightSession,
}: Props) {
  const wb = useWorkbench();
  const boundExec = isDeviceExecutor(step.executor);
  const primaryTakeover = isPrimaryDeviceEngine(wb.primaryEngine) && !boundExec;

  const [deviceId, setDeviceId] = useState(step.executor?.deviceId || (primaryTakeover ? wb.primaryEngine.deviceId : "") || "");
  const [agentId, setAgentId] = useState(step.executor?.agentId || (primaryTakeover ? wb.primaryEngine.agentId : "") || "");
  const [cwd, setCwd] = useState(step.executor?.cwd || "");
  const [cwdMode, setCwdMode] = useState<BridgeCwdMode>(step.executor?.cwdMode || "direct");
  const [prompt, setPrompt] = useState("");
  const [recordSeconds, setRecordSeconds] = useState(BRIDGE_RECORD_SEC_DEFAULT);
  const [resumeConv, setResumeConv] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(step.executor?.agentId === "screen-record");
  const [manualPanelOpen, setManualPanelOpen] = useState(false);
  const autoStepTriedRef = useRef("");

  useEffect(() => {
    setManualPanelOpen(false);
  }, [taskId, step.id]);

  const takeover = useBridgeTakeover({
    kind: "task_step",
    targetKey: taskId,
    userId: wb.userId,
    stepId: step.id,
    fast: true,
    isTargetStale: !hasOutput,
    deviceId,
    agent: agentId,
    onComplete: () => {
      void wb.refresh();
    },
    onError: () => {
      void wb.refresh();
    },
    onFallbackBuiltin: async (cancelled) => {
      if (cancelled) {
        await wb.refresh();
        await new Promise((r) => setTimeout(r, 0));
      }
      await wb.runStepNow({ allowBuiltinFallback: true });
    },
  });

  const {
    bridge,
    isLoading: bridgeLoading,
    readyForAutoDispatch,
    refetch,
    devices,
    jobs,
    activeJob,
    latestJob: lastJob,
    slowWaiting,
    elapsedSec,
  } = takeover;
  const stepSessionBadge = formatJobSessionBadge(activeJob || lastJob);

  // 初始化默认设备
  useEffect(() => {
    if (!devices.length) return;
    if (!deviceId || !devices.some((d) => d.id === deviceId)) {
      const preferred =
        (step.executor?.deviceId && devices.find((d) => d.id === step.executor?.deviceId)) ||
        (primaryTakeover && devices.find((d) => d.id === wb.primaryEngine.deviceId)) ||
        (primaryTakeover &&
          wb.primaryEngine.deviceHostname &&
          devices.find((d) => d.hostname.toLowerCase() === wb.primaryEngine.deviceHostname.toLowerCase())) ||
        devices.find((d) => d.online) ||
        devices[0];
      if (preferred) setDeviceId(preferred.id);
    }
  }, [devices, deviceId, step.executor?.deviceId, primaryTakeover, wb.primaryEngine.deviceId, wb.primaryEngine.deviceHostname]);

  // 主引擎设为 Antigravity 接管时，等待本次挂载的服务端桥接状态落定后再自动派发一次给主设备（跨卸载/重挂载去重，绝不静默回退 DeepSeek）
  useEffect(() => {
    if (
      !primaryTakeover ||
      !readyForAutoDispatch ||
      takeover.dispatching ||
      takeover.forcedBuiltin ||
      paused ||
      working !== null ||
      hasOutput ||
      activeJob ||
      lastJob
    ) {
      return;
    }
    const key = `${taskId}:${step.id}:${revision}`;
    if (autoStepTriedRef.current === key || takeover.hasAutoDispatched(key)) return;
    const targetDev =
      (wb.primaryEngine.deviceId && devices.find((d) => d.id === wb.primaryEngine.deviceId)) ||
      (wb.primaryEngine.deviceHostname &&
        devices.find((d) => d.hostname.toLowerCase() === wb.primaryEngine.deviceHostname.toLowerCase())) ||
      devices.find((d) => d.online && (d.sidecarMode || d.agents.some((a) => a.id === "agy-app"))) ||
      devices.find((d) => d.sidecarMode || d.agents.some((a) => a.id === "agy-app"));
    if (!targetDev) return;
    const targetAgent = wb.primaryEngine.agentId || "agy-app";
    const matched = targetDev.agents.find((a) => a.id === targetAgent);
    if (targetDev.online && matched && !matched.available) return;
    autoStepTriedRef.current = key;
    takeover.markAutoDispatched(key);
    const prevConv = latestConversationForTask(jobs, taskId, targetDev.id);
    void takeover
      .dispatchStep({
        taskId,
        revision,
        deviceId: targetDev.id,
        agentId: targetAgent,
        agentLabel: matched?.label,
        model: wb.primaryEngine.model,
        cwd: cwd.trim(),
        cwdMode,
        ...(prevConv?.conversationId ? { resumeConversationId: prevConv.conversationId } : {}),
        allowOfflineQueue: true,
        prompt: "",
      })
      .catch(() => undefined);
  }, [
    primaryTakeover,
    readyForAutoDispatch,
    takeover.dispatching,
    takeover.forcedBuiltin,
    takeover.hasAutoDispatched,
    takeover.markAutoDispatched,
    takeover.dispatchStep,
    paused,
    working,
    hasOutput,
    activeJob?.id,
    lastJob?.id,
    taskId,
    step.id,
    revision,
    devices.length,
    wb.primaryEngine.deviceId,
    wb.primaryEngine.deviceHostname,
    wb.primaryEngine.agentId,
    wb.primaryEngine.model,
  ]);

  const selectedDevice = devices.find((d) => d.id === deviceId) ?? null;
  const agentOptions: BridgeAgent[] = (() => {
    const list: BridgeAgent[] = [...(selectedDevice?.agents ?? [])];
    for (const p of BRIDGE_AGENT_PRESETS) {
      if (!list.some((x) => x.id === p.id)) {
        list.push({
          id: p.id,
          label: p.label,
          kind: p.kind,
          available: false,
          status: "missing",
          detail: p.hint,
          loginHint: "",
          version: "",
          supportsResume: p.id === "agy-app" || p.id === "agy",
        });
      }
    }
    return list;
  })();

  const prevDeviceIdRef = useRef<string | null>(null);

  useEffect(() => {
    const curDevId = selectedDevice?.id ?? null;
    const prevDevId = prevDeviceIdRef.current;
    prevDeviceIdRef.current = curDevId;

    if (!agentOptions.length) return;
    const switchedDevice = Boolean(prevDevId && curDevId && prevDevId !== curDevId);
    const currentOpt = agentOptions.find((a) => a.id === agentId);
    const unavailableAfterSwitch = Boolean(
      switchedDevice &&
        selectedDevice?.online &&
        selectedDevice.agents.length > 0 &&
        (!currentOpt || !currentOpt.available),
    );

    if (!agentId || !currentOpt || unavailableAfterSwitch) {
      const preferredId = primaryTakeover ? wb.primaryEngine.agentId || "agy-app" : "";
      const preferredAvail = preferredId ? agentOptions.find((a) => a.id === preferredId && a.available)?.id : undefined;
      const firstAvail = agentOptions.find((a) => a.available)?.id;
      if (unavailableAfterSwitch) {
        const nextId = preferredAvail ?? firstAvail;
        if (nextId && nextId !== agentId) setAgentId(nextId);
        return;
      }
      const strict = isStrictAntigravityLock(wb.primaryEngine);
      const fallbackAvail = strict
        ? preferredId || "agy-app"
        : firstAvail ?? agentOptions[0]!.id;
      setAgentId(preferredAvail ?? fallbackAvail);
    }
  }, [selectedDevice?.id, selectedDevice?.online, selectedDevice?.agents.length, agentId, primaryTakeover, wb.primaryEngine]);

  // 选到录屏时自动展开高级区以便填秒数
  useEffect(() => {
    if (agentId === "screen-record") setAdvancedOpen(true);
  }, [agentId]);

  const compactMapped = Boolean(mappedToRightSession && !forceShow && !manualPanelOpen);

  // 已有产出且无在跑任务、非手动展开时，不打扰用户看成果
  if (hasOutput && !activeJob && !forceShow && !manualPanelOpen) return null;
  if (!boundExec && !activeJob && !forceShow && !manualPanelOpen && !primaryTakeover) return null;

  const selectedAgent = agentOptions.find((a) => a.id === agentId);
  const prevConvJob = latestConversationForTask(jobs, taskId, selectedDevice?.id);
  const canResumeConv = !!(selectedAgent?.supportsResume && prevConvJob?.conversationId);
  const agentReady = !selectedAgent || selectedAgent.available || (selectedDevice?.agents.length ?? 0) === 0;
  const deviceOnline = Boolean(selectedDevice?.online);
  const primaryTargetDevice =
    (wb.primaryEngine.deviceId && devices.find((d) => d.id === wb.primaryEngine.deviceId)) ||
    (wb.primaryEngine.deviceHostname &&
      devices.find((d) => d.hostname.toLowerCase() === wb.primaryEngine.deviceHostname.toLowerCase())) ||
    devices.find((d) => d.online && (d.sidecarMode || d.agents.some((a) => a.id === "agy-app"))) ||
    devices.find((d) => d.sidecarMode || d.agents.some((a) => a.id === "agy-app")) ||
    null;
  const primaryTargetAgent = primaryTargetDevice?.agents.find((a) => a.id === (wb.primaryEngine.agentId || "agy-app"));
  const hasOnlineDevice = Boolean(
    primaryTakeover
      ? primaryTargetDevice?.online &&
        (!primaryTargetAgent || primaryTargetAgent.available || primaryTargetDevice.agents.length === 0)
      : selectedDevice?.online || devices.some((d) => d.online),
  );
  const orphanedStepLock = Boolean(readyForAutoDispatch && !activeJob && !wb.ai?.active && working === step.id);
  const canDispatch =
    !paused &&
    (working === null || orphanedStepLock) &&
    !hasOutput &&
    !activeJob &&
    !!selectedDevice &&
    !!agentId &&
    (deviceOnline ? agentReady : true);

  const handleDispatch = async (opts?: { forceFreshSession?: boolean }) => {
    if (!selectedDevice || !agentId || takeover.dispatching) return;
    const forceFresh = Boolean(opts?.forceFreshSession) || (canResumeConv && !resumeConv);
    autoStepTriedRef.current = `${taskId}:${step.id}:${revision}`;
    try {
      await takeover.retry(() =>
        takeover.dispatchStep({
          taskId,
          revision,
          deviceId: selectedDevice.id,
          agentId,
          agentLabel: selectedAgent?.label,
          ...(agentId === "agy-app" || agentId === "agy" ? { model: wb.primaryEngine.model } : {}),
          cwd: cwd.trim(),
          cwdMode,
          ...(!forceFresh && canResumeConv && resumeConv ? { resumeConversationId: prevConvJob!.conversationId } : {}),
          ...(forceFresh ? { forceFreshSession: true } : {}),
          ...(!selectedDevice.online ? { allowOfflineQueue: true } : {}),
          prompt: prompt.trim(),
          ...(agentId === "screen-record" ? { recordSeconds } : {}),
        }),
      );
      if (manualPanelOpen) setManualPanelOpen(false);
      if (mappedToRightSession && forceShow && onHide) onHide();
      toast.success(
        selectedDevice.online
          ? `已开始由「${formatDeviceShortLabel(selectedDevice)}」执行这一步`
          : `已加入「${formatDeviceShortLabel(selectedDevice)}」队列，上线后自动开始`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "派发执行失败");
      await refetch();
    }
  };

  const handleCancel = async () => {
    const ok = await takeover.cancel({
      onAfterCancel: () => wb.refresh(),
    });
    if (ok) toast.success("已中止执行");
  };

  const handleBuiltinOnce = () => {
    void takeover.fallbackBuiltin();
  };

  // 1. 执行中 / 排队中：右侧 Session 映射态仅渲染 1 行紧凑进度条；独立态保留完整状态卡
  if (activeJob) {
    const isQueued = activeJob.status === "queued";
    if (compactMapped) {
      const activeDev = devices.find((d) => d.id === activeJob.deviceId);
      const activeDeviceLabel = activeDev ? formatDeviceShortLabel(activeDev) : activeJob.deviceName || "主设备";
      const shortConv =
        activeJob.conversationId && activeJob.conversationId !== taskId && activeJob.conversationId !== activeJob.id
          ? activeJob.conversationId.slice(0, 8)
          : "";
      const queueText = activeJob.queueReason || "等待设备接单";
      const compactTitle = isQueued
        ? `排队中 · ${step.title} · ${queueText}`
        : `正在执行 · ${step.title} · 已运行 ${elapsedSec}s · ${activeDeviceLabel}${shortConv ? ` · 会话 ${shortConv}` : ""}`;
      return (
        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary-soft/45 px-3 py-2 shadow-2xs"
          data-testid="remote-step-compact-bar"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {isQueued ? (
              <Clock3 className="size-3.5 shrink-0 text-primary" />
            ) : (
              <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
            )}
            <p className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={compactTitle}>
              {isQueued ? (
                <>
                  排队中 · {step.title} · {queueText}
                  <span data-testid="remote-step-elapsed" className="ml-1.5 font-normal tabular-nums text-muted-foreground">
                    ({elapsedSec}s)
                  </span>
                </>
              ) : (
                <>
                  正在执行 · {step.title} ·{" "}
                  <span data-testid="remote-step-elapsed" className="tabular-nums text-primary">
                    已运行 {elapsedSec}s
                  </span>{" "}
                  · {activeDeviceLabel}
                  {shortConv ? ` · 会话 ${shortConv}` : ""}
                </>
              )}
            </p>
            {stepSessionBadge && (
              <span
                data-testid="step-session-badge"
                title={stepSessionBadge}
                className="inline-flex max-w-[128px] shrink-0 truncate rounded-full border border-border/70 bg-card/85 px-2 py-0.5 text-[10px] text-muted-foreground"
              >
                {stepSessionBadge}
              </span>
            )}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="focus-right-session-btn"
            className="h-7 shrink-0 rounded-lg px-2.5 text-xs font-medium text-primary hover:bg-primary/10 hover:text-primary"
            onClick={() => onFocusRightSession?.()}
          >
            在右侧查看与控制 →
          </Button>
        </div>
      );
    }

    const runningLabel = cleanAgentDisplayName(
      activeJob.agentId,
      activeJob.agentLabel || activeJob.agentId,
      activeJob.model || wb.primaryEngine.model,
    );
    return (
      <div
        className="mt-4 rounded-2xl border border-primary/25 bg-primary-soft/45 px-4 py-3 shadow-2xs"
        data-testid="remote-step-card"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-card text-primary shadow-2xs">
              {isQueued ? <Clock3 className="size-4" /> : <Loader2 className="size-4 animate-spin" />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 truncate text-sm font-medium text-foreground">
                  {isQueued ? `等待排队 · ${step.title}` : `正在执行 · ${step.title}`}
                </p>
                <span
                  data-testid="remote-step-elapsed"
                  className="inline-flex shrink-0 items-center rounded-full border border-primary/20 bg-card/85 px-2 py-0.5 text-[11px] font-medium tabular-nums text-primary"
                >
                  {isQueued ? `已排队 ${elapsedSec}s` : `已运行 ${elapsedSec}s`}
                </span>
                {stepSessionBadge && (
                  <span
                    data-testid="step-session-badge"
                    className="inline-flex shrink-0 items-center rounded-full border border-border/70 bg-card/85 px-2 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {stepSessionBadge}
                  </span>
                )}
              </div>
              <p
                className="mt-0.5 truncate text-xs text-muted-foreground"
                title={
                  isQueued
                    ? activeJob.queueReason || `${activeJob.deviceName} 排队等待领取…`
                    : `${activeJob.deviceName} · ${runningLabel}${activeJob.progress ? ` · ${activeJob.progress}` : ""}`
                }
              >
                {isQueued
                  ? activeJob.queueReason || `${activeJob.deviceName} 排队等待领取…`
                  : `${activeJob.deviceName} · ${runningLabel}${activeJob.progress ? ` · ${activeJob.progress}` : ""}`}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {!hasOutput && slowWaiting && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 px-2.5 text-xs"
                disabled={wb.busy || takeover.cancelling}
                onClick={handleBuiltinOnce}
              >
                <Sparkles className="size-3" /> 仅这次改用内置 DeepSeek
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 bg-card px-2.5 text-xs"
              disabled={takeover.cancelling}
              onClick={() => void handleCancel()}
            >
              <Square className="size-3" /> 中止
            </Button>
          </div>
        </div>

        {(activeJob.logs.length > 0 || activeJob.conversationId || (!hasOutput && !slowWaiting)) && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-primary/15 pt-2 text-[11px] text-muted-foreground">
            {activeJob.logs.length > 0 || activeJob.conversationId ? (
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer select-none hover:text-foreground">
                  查看执行过程
                  {activeJob.conversationId ? `（会话 ${activeJob.conversationId.slice(0, 8)}）` : ""}
                </summary>
                {activeJob.logs.length > 0 && (
                  <ol className="mt-1.5 max-h-28 space-y-0.5 overflow-y-auto pl-1">
                    {activeJob.logs.slice(-6).map((line, i) => (
                      <li key={i} className="truncate">{line}</li>
                    ))}
                  </ol>
                )}
              </details>
            ) : (
              <span />
            )}
            {!hasOutput && !slowWaiting && (
              <button
                type="button"
                disabled={wb.busy || takeover.cancelling}
                onClick={handleBuiltinOnce}
                className="shrink-0 text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-50"
              >
                仅这次改用内置 DeepSeek
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  // 2. 任务已暂停：直给「继续并执行」动作
  if (paused) {
    return (
      <div
        className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3 shadow-2xs"
        data-testid="remote-step-card"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <Play className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">任务已暂停 · {step.title}</p>
            <p className="truncate text-xs text-muted-foreground">恢复后将自动继续执行这一步。</p>
          </div>
        </div>
        <Button type="button" size="sm" className="shrink-0" disabled={wb.busy} onClick={() => void wb.act({ type: "resume" })}>
          <Play className="size-3.5" /> 继续并执行
        </Button>
      </div>
    );
  }

  // 3. 已在执行（内置或外部认领）
  if (working !== null) {
    return (
      <div
        className="mt-4 flex items-center gap-2.5 rounded-2xl border border-primary/25 bg-primary-soft/40 px-4 py-3 text-sm text-foreground"
        data-testid="remote-step-card"
      >
        <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
        <span className="truncate">正在处理「{step.title}」…</span>
      </div>
    );
  }

  // 3.5 首次拉取设备与任务队列前避免闪出误报
  if (!bridge && bridgeLoading) {
    return (
      <div
        className="mt-4 flex items-center gap-2.5 rounded-2xl border border-border/70 bg-card/60 px-4 py-3 text-xs text-muted-foreground"
        data-testid="remote-step-card"
      >
        <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
        <span>正在同步执行设备状态…</span>
      </div>
    );
  }

  // 3.8 紧凑映射模式 · 失败/已中止：紧凑 1 行告警条 + 全部可见直达兜底动作（绝不藏进折叠区）
  if (compactMapped && lastJob && (lastJob.status === "failed" || lastJob.status === "cancelled")) {
    const isCancelled = lastJob.status === "cancelled";
    const errSummary = lastJob.error?.trim() || "本次执行已中止";
    const alertTitle = `${isCancelled ? "已中止" : "执行失败"} · ${step.title}：${errSummary}`;
    return (
      <div
        className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-attention/40 bg-attention-soft/60 px-3 py-2 shadow-2xs"
        data-testid="remote-step-alert-bar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AlertCircle className="size-3.5 shrink-0 text-attention-foreground" />
          <p className="min-w-0 flex-1 truncate text-xs font-medium text-attention-foreground" title={alertTitle}>
            {isCancelled ? "已中止" : "执行失败"} · {step.title}：{errSummary}
          </p>
          {stepSessionBadge && (
            <span
              data-testid="step-session-badge"
              title={stepSessionBadge}
              className="inline-flex max-w-[120px] shrink-0 truncate rounded-full border border-attention/30 bg-card/85 px-2 py-0.5 text-[10px] text-muted-foreground"
            >
              {stepSessionBadge}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="step-compact-retry"
            className="h-7 bg-card px-2.5 text-xs"
            disabled={!canDispatch || takeover.dispatching}
            onClick={() => void handleDispatch()}
          >
            {takeover.dispatching ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
            重试
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="step-fresh-session-retry"
            className="h-7 px-2 text-xs text-attention-foreground hover:bg-attention/15"
            disabled={!canDispatch || takeover.dispatching}
            onClick={() => void handleDispatch({ forceFreshSession: true })}
          >
            新开会话重跑
          </Button>
          {!hasOutput && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="step-compact-fallback"
              className="h-7 px-2.5 text-xs"
              disabled={wb.busy || takeover.dispatching}
              onClick={handleBuiltinOnce}
            >
              <Sparkles className="size-3" /> 仅这次改用内置 DeepSeek
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="focus-right-session-btn"
            className="h-7 px-2 text-xs font-medium text-primary hover:bg-primary/10 hover:text-primary"
            onClick={() => onFocusRightSession?.()}
          >
            在右侧查看 →
          </Button>
        </div>
      </div>
    );
  }

  // 3.9 紧凑映射模式 · 主设备离线或未配置：紧凑 1 行告警条 + 直达查看设备/单次内置兜底/切换设备入口
  if (compactMapped && primaryTakeover && !bridgeLoading && !activeJob && !hasOnlineDevice) {
    return (
      <div
        className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-attention/40 bg-attention-soft/55 px-3 py-2 shadow-2xs"
        data-testid="remote-step-alert-bar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AlertCircle className="size-3.5 shrink-0 text-attention-foreground" />
          <p
            className="min-w-0 flex-1 truncate text-xs font-medium text-attention-foreground"
            title="主执行设备当前离线或未配置，任务暂不静默回退"
          >
            主执行设备当前离线或未配置，任务暂不静默回退
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button asChild size="sm" variant="outline" className="h-7 bg-card px-2.5 text-xs">
            <Link to="/settings">查看设备</Link>
          </Button>
          {!hasOutput && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="step-compact-fallback"
              className="h-7 px-2.5 text-xs"
              disabled={wb.busy || takeover.dispatching}
              onClick={handleBuiltinOnce}
            >
              <Sparkles className="size-3" /> 仅这次改用内置 DeepSeek
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="step-open-manual-panel"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setManualPanelOpen(true)}
          >
            切换设备/录屏
          </Button>
        </div>
      </div>
    );
  }

  // 4. 尚未接入任何设备
  if (!devices.length) {
    return (
      <div
        className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-dashed border-border bg-card px-4 py-3 text-xs text-muted-foreground"
        data-testid="remote-step-card"
      >
        <span>尚未接入执行设备，暂时无法唤醒桌面 Antigravity。</span>
        <div className="flex items-center gap-2">
          <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs">
            <Link to="/settings">去设置接入</Link>
          </Button>
          {!hasOutput && (
            <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-xs" disabled={wb.busy} onClick={handleBuiltinOnce}>
              <Sparkles className="size-3" /> 仅这次改用内置 DeepSeek
            </Button>
          )}
        </div>
      </div>
    );
  }

  const deviceLabel = selectedDevice ? formatDeviceShortLabel(selectedDevice) : "未选设备";
  const agentLabel = cleanAgentDisplayName(agentId, selectedAgent?.label || agentId, wb.primaryEngine.model);
  const customBadges: string[] = [];
  if (cwd.trim()) customBadges.push(`目录 ${shortenDirLabel(cwd)}`);
  if (canResumeConv && !resumeConv) customBadges.push("新开会话");
  if (agentId === "screen-record") customBadges.push(`录屏 ${recordSeconds}s`);
  const showUnavailableHint = Boolean(selectedDevice && deviceOnline && selectedAgent && !agentReady);
  const isRetry = lastJob?.status === "failed" || lastJob?.status === "cancelled";

  // 4.5 紧凑映射模式 · 主设备在线待唤醒（即将自动派发）：极薄 1 行准备条，避免大块蓝卡闪现
  if (compactMapped && primaryTakeover && !boundExec && !activeJob && !lastJob && hasOnlineDevice) {
    return (
      <div
        className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/20 bg-primary-soft/35 px-3 py-2 shadow-2xs"
        data-testid="remote-step-compact-bar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
          <p className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            正在唤醒主设备… · {step.title}
            {deviceLabel && deviceLabel !== "未选设备" ? ` · ${deviceLabel}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="step-open-manual-panel"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setManualPanelOpen(true)}
          >
            切换设备/录屏
          </Button>
          {onFocusRightSession && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="focus-right-session-btn"
              className="h-7 px-2 text-xs font-medium text-primary hover:bg-primary/10 hover:text-primary"
              onClick={() => onFocusRightSession()}
            >
              在右侧查看 →
            </Button>
          )}
        </div>
      </div>
    );
  }

  // 5. 默认就绪态（R2）：Header + 设备/Agent 双选条 + 直接指令输入框 & 主操作按钮 + 默认折叠的「高级设置」
  return (
    <div className="mt-4 space-y-3 rounded-2xl border border-border bg-card px-4 py-3.5 shadow-2xs" data-testid="remote-step-card">
      {/* Header Row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Laptop className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-foreground">
              {boundExec ? "指定设备执行" : "远程设备执行"} · {step.title}
            </p>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-muted/40 px-2 py-0.5 font-medium text-foreground">
                <span className={`size-1.5 rounded-full ${selectedDevice ? statusDotClass(selectedDevice.connectionStatus) : "bg-muted-foreground/40"}`} />
                {deviceLabel}
                {!deviceOnline && selectedDevice ? " · 离线排队" : ""}
              </span>
              {stepSessionBadge && (
                <span
                  data-testid="step-session-badge"
                  className="inline-flex items-center rounded-full border border-border/80 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
                >
                  {stepSessionBadge}
                </span>
              )}
              {canResumeConv && resumeConv && !stepSessionBadge && (
                <span title={`延续桌面会话 ${prevConvJob!.conversationId}`}>延续任务会话</span>
              )}
            </div>
          </div>
        </div>
        {((onHide && !boundExec && forceShow) || (mappedToRightSession && manualPanelOpen)) && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={() => {
              if (manualPanelOpen) setManualPanelOpen(false);
              if (forceShow && onHide) onHide();
            }}
          >
            收起
          </Button>
        )}
      </div>

      {/* Prominent Primary Controls Row: Device Selector + Agent Selector */}
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <span className="text-[11px] font-medium text-muted-foreground">目标设备</span>
          <Select value={deviceId} onValueChange={setDeviceId}>
            <SelectTrigger aria-label="选择目标设备" data-testid="remote-device-select" className="h-9 rounded-xl bg-background text-xs">
              <SelectValue placeholder="选择设备" />
            </SelectTrigger>
            <SelectContent>
              {devices.map((d) => (
                <SelectItem key={d.id} value={d.id} className="text-xs">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={`size-2 shrink-0 rounded-full ${statusDotClass(d.connectionStatus)}`} />
                    <span>{formatDeviceShortLabel(d)}</span>
                    <span className="text-muted-foreground">· {BRIDGE_CONN_STATUS_LABEL[d.connectionStatus]}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <span className="text-[11px] font-medium text-muted-foreground">执行 Agent</span>
          <Select value={agentId} onValueChange={setAgentId}>
            <SelectTrigger aria-label="选择目标 Agent" data-testid="remote-agent-select" className="h-9 rounded-xl bg-background text-xs">
              <SelectValue placeholder="选择 Agent" />
            </SelectTrigger>
            <SelectContent>
              {agentOptions.map((a) => {
                const st = runtimeStatusOf(a);
                const disabled = Boolean(selectedDevice && deviceOnline && selectedDevice.agents.length > 0 && !a.available);
                return (
                  <SelectItem key={a.id} value={a.id} disabled={disabled} className="text-xs">
                    {cleanAgentDisplayName(a.id, a.label, wb.primaryEngine.model)}
                    {disabled ? `（${BRIDGE_RUNTIME_STATUS_LABEL[st]}）` : ""}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Direct Prompt Input + Primary Action Button */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Textarea
          aria-label="补充本次交给本机 Agent 的直接指令"
          data-testid="remote-prompt-input"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              if (canDispatch && !takeover.dispatching) void handleDispatch();
            }
          }}
          rows={2}
          maxLength={4000}
          placeholder={
            agentId === "screen-record"
              ? "可选：补充要录制测试机上的具体操作…"
              : "可选：补充本次交给本机 Agent 的直接指令（留空默认带入本步 SOP 与资料，Cmd/Ctrl + Enter 发送）…"
          }
          className="min-h-14 flex-1 rounded-xl bg-background text-xs leading-relaxed"
        />
        <Button
          type="button"
          size="sm"
          className="h-9 shrink-0 rounded-xl px-3.5"
          disabled={!canDispatch || takeover.dispatching}
          onClick={() => void handleDispatch()}
          data-testid="bridge-dispatch-btn"
        >
          {takeover.dispatching ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : isRetry ? (
            <RotateCcw className="size-3.5" />
          ) : !deviceOnline ? (
            <Clock3 className="size-3.5" />
          ) : (
            <Play className="size-3.5" />
          )}
          {takeover.dispatching
            ? "开始中…"
            : !deviceOnline
              ? "离线排队"
              : isRetry
                ? "重新执行"
                : "开始执行"}
        </Button>
      </div>

      {/* 明确解释不可用/上次失败原因，绝不留无解释灰按钮 */}
      {showUnavailableHint && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <span className="flex items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" />
            {selectedAgent?.loginHint || selectedAgent?.detail || `${agentLabel} 当前未就绪`}
          </span>
          <Link to="/settings" className="shrink-0 font-medium underline underline-offset-4">
            去设置检查
          </Link>
        </div>
      )}

      {!showUnavailableHint && isRetry && lastJob && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-attention/30 bg-attention-soft/50 px-3 py-1.5 text-xs text-attention-foreground">
          <span className="min-w-0 flex-1">
            {lastJob.status === "cancelled"
              ? `上次已中止${lastJob.error ? `：${lastJob.error}` : "（默认续用原会话重跑，免重读资料）"}`
              : `上次未完成：${lastJob.error || "执行中断"}`}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="step-fresh-session-retry"
            className="h-6 shrink-0 px-2 text-[11px] text-attention-foreground hover:bg-attention/15"
            disabled={!canDispatch || takeover.dispatching}
            onClick={() => void handleDispatch({ forceFreshSession: true })}
          >
            新开会话重跑
          </Button>
        </div>
      )}

      {/* 精简底条：左侧「高级设置」折叠入口，右侧显式单次兜底链接 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs">
        <button
          type="button"
          data-testid="remote-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          <SlidersHorizontal className="size-3" />
          <span>高级设置</span>
          {customBadges.length > 0 && (
            <span className="rounded-full bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary">
              {customBadges.join(" · ")}
            </span>
          )}
          <ChevronDown className={`size-3 transition-transform ${advancedOpen ? "rotate-180" : ""}`} />
        </button>

        {!hasOutput && (
          <button
            type="button"
            disabled={wb.busy || takeover.dispatching}
            onClick={handleBuiltinOnce}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline disabled:opacity-50"
          >
            <Sparkles className="size-3" />
            仅这次改用内置 DeepSeek
          </button>
        )}
      </div>

      {/* 高级工程参数（默认折叠：conversationId / cwd / recentDirs / cwdMode / recordSeconds） */}
      {advancedOpen && (
        <div
          className="space-y-2.5 rounded-xl border border-border/80 bg-muted/25 p-3"
          data-testid="remote-advanced-panel"
        >
          {canResumeConv && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[11px] font-medium text-muted-foreground">
                桌面会话（<code className="rounded bg-card px-1 py-0.5 font-mono">{prevConvJob!.conversationId.slice(0, 8)}</code>）
              </span>
              <div className="inline-flex rounded-lg border border-border bg-card p-0.5 text-[11px]">
                <button
                  type="button"
                  title={`延续会话 ${prevConvJob!.conversationId}`}
                  onClick={() => setResumeConv(true)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    resumeConv ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  延续本次任务会话
                </button>
                <button
                  type="button"
                  onClick={() => setResumeConv(false)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    !resumeConv ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  新开独立会话
                </button>
              </div>
            </div>
          )}

          {agentId === "screen-record" ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Video className="size-3.5 text-primary" />
              <span>录屏时长</span>
              <Input
                type="number"
                min={5}
                max={300}
                value={recordSeconds}
                onChange={(e) => setRecordSeconds(Number(e.target.value) || 15)}
                className="h-8 w-20 bg-card text-xs"
              />
              <span>秒</span>
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    aria-label="工作目录 cwd（可选）"
                    value={cwd}
                    maxLength={300}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder="工作目录（可选，业务任务留空即可）"
                    className="h-8 flex-1 rounded-lg bg-card text-xs"
                  />
                </div>
                {agentId !== "agy-app" && (
                  <Select value={cwdMode} onValueChange={(v) => setCwdMode(v as BridgeCwdMode)}>
                    <SelectTrigger aria-label="工作目录运行方式" className="h-8 w-44 rounded-lg bg-card text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {BRIDGE_CWD_MODES.map((m) => (
                        <SelectItem key={m} value={m} className="text-xs">
                          {BRIDGE_CWD_MODE_LABEL[m]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
              {!!selectedDevice?.recentDirs.length && (
                <div className="flex flex-wrap gap-1.5 pl-5">
                  {selectedDevice.recentDirs.slice(0, 4).map((dir) => (
                    <button
                      key={dir}
                      type="button"
                      title={dir}
                      onClick={() => setCwd(cwd === dir ? "" : dir)}
                      className={`max-w-52 truncate rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                        cwd === dir
                          ? "border-primary bg-primary-soft text-primary"
                          : "border-border bg-card text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {shortenDirLabel(dir)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
