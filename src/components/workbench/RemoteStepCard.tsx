// 任务页「跨设备定向执行」v2：支持 Antigravity 官方 Sidecar 可见会话与原会话续跑、目录串行/Worktree 隔离、离线先排队与排队原因提示。
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Link } from "@tanstack/react-router";
import { Clock3, FolderGit2, Laptop, Loader2, Play, Sparkles, Square, Video } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useBridgeState } from "./DeviceBridgeCard";
import { cancelBridgeJobFn, dispatchTaskStepFn } from "@/lib/bridge.functions";
import {
  BRIDGE_AGENT_PRESETS,
  BRIDGE_CONN_STATUS_LABEL,
  BRIDGE_CWD_MODES,
  BRIDGE_CWD_MODE_LABEL,
  BRIDGE_RECORD_SEC_DEFAULT,
  BRIDGE_ROLE_LABEL,
  BRIDGE_RUNTIME_STATUS_LABEL,
  activeJobForStep,
  isDeviceExecutor,
  isPrimaryDeviceEngine,
  latestConversationForTask,
  latestJobForStep,
  runtimeStatusOf,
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
}

export function RemoteStepCard({ taskId, revision, step, paused, working, hasOutput, forceShow = false, onHide }: Props) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const { data: bridge, refetch } = useBridgeState(true);
  const dispatchFn = useServerFn(dispatchTaskStepFn);
  const cancelFn = useServerFn(cancelBridgeJobFn);

  const devices = bridge?.devices ?? [];
  const jobs = bridge?.jobs ?? [];
  const boundExec = isDeviceExecutor(step.executor);
  const primaryTakeover = isPrimaryDeviceEngine(wb.primaryEngine) && !boundExec;
  const activeJob = activeJobForStep(jobs, taskId, step.id);
  const lastJob = latestJobForStep(jobs, taskId, step.id);

  const [deviceId, setDeviceId] = useState(step.executor?.deviceId || (primaryTakeover ? wb.primaryEngine.deviceId : "") || "");
  const [agentId, setAgentId] = useState(step.executor?.agentId || (primaryTakeover ? wb.primaryEngine.agentId : "") || "");
  const [cwd, setCwd] = useState(step.executor?.cwd || "");
  const [cwdMode, setCwdMode] = useState<BridgeCwdMode>(step.executor?.cwdMode || "direct");
  const [prompt, setPrompt] = useState("");
  const [recordSeconds, setRecordSeconds] = useState(BRIDGE_RECORD_SEC_DEFAULT);
  const [allowOfflineQueue, setAllowOfflineQueue] = useState(primaryTakeover);
  const [resumeConv, setResumeConv] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [forcedBuiltin, setForcedBuiltin] = useState(false);
  const autoStepTriedRef = useRef("");

  // 初始化默认设备与 Agent
  useEffect(() => {
    if (!devices.length) return;
    if (!deviceId || !devices.some((d) => d.id === deviceId)) {
      const preferred =
        (step.executor?.deviceId && devices.find((d) => d.id === step.executor?.deviceId)) ||
        (primaryTakeover && devices.find((d) => d.id === wb.primaryEngine.deviceId)) ||
        devices.find((d) => d.online) ||
        devices[0];
      if (preferred) setDeviceId(preferred.id);
    }
  }, [devices, deviceId, step.executor?.deviceId, primaryTakeover, wb.primaryEngine.deviceId]);

  useEffect(() => {
    if (primaryTakeover && !allowOfflineQueue) setAllowOfflineQueue(true);
  }, [primaryTakeover, allowOfflineQueue]);

  // 主引擎设为 Antigravity 接管时，当前非危险可做步骤自动派发一次给主设备（支持离线排队，随时可改用内置 DeepSeek）
  useEffect(() => {
    if (!primaryTakeover || forcedBuiltin || paused || working !== null || hasOutput || activeJob || lastJob || !wb.primaryEngine.deviceId) return;
    const key = `${taskId}:${step.id}:${revision}`;
    if (autoStepTriedRef.current === key) return;
    autoStepTriedRef.current = key;
    const targetDev = devices.find((d) => d.id === wb.primaryEngine.deviceId);
    if (!targetDev) return;
    const targetAgent = wb.primaryEngine.agentId || "agy-app";
    const matched = targetDev.agents.find((a) => a.id === targetAgent);
    if (matched && !matched.available) return;
    const prevConv = latestConversationForTask(jobs, taskId, targetDev.id);
    void dispatchFn({
      data: {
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
      },
    })
      .then(() => qc.invalidateQueries({ queryKey: ["bridge-state"] }))
      .catch(() => undefined);
  }, [primaryTakeover, forcedBuiltin, paused, working, hasOutput, activeJob?.id, lastJob?.id, taskId, step.id, revision, devices.length, wb.primaryEngine.deviceId, wb.primaryEngine.agentId, wb.primaryEngine.model]);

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

  useEffect(() => {
    if (!agentOptions.length) return;
    if (!agentId || !agentOptions.some((a) => a.id === agentId)) {
      const firstAvail = agentOptions.find((a) => a.available)?.id ?? agentOptions[0]!.id;
      setAgentId(firstAvail);
    }
  }, [selectedDevice?.id, agentId]);

  // 当活跃的跨设备任务刚结束时，自动刷新任务状态以把回传成果拉进任务流
  const prevActiveIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prevId = prevActiveIdRef.current;
    if (prevId && !activeJob) {
      void wb.refresh();
    }
    prevActiveIdRef.current = activeJob?.id ?? null;
  }, [activeJob?.id]);

  if (!boundExec && !activeJob && !forceShow && !(primaryTakeover && !hasOutput)) return null;

  const selectedAgent = agentOptions.find((a) => a.id === agentId);
  const prevConvJob = latestConversationForTask(jobs, taskId, selectedDevice?.id);
  const canResumeConv = !!(selectedAgent?.supportsResume && prevConvJob?.conversationId);
  const agentReady = !selectedAgent || selectedAgent.available || (selectedDevice?.agents.length ?? 0) === 0;
  const canDispatch =
    !paused &&
    working === null &&
    !hasOutput &&
    !activeJob &&
    !!selectedDevice &&
    (selectedDevice.online || allowOfflineQueue) &&
    !!agentId &&
    (selectedDevice.online ? agentReady : true);

  const handleDispatch = async () => {
    if (!selectedDevice || !agentId) return;
    setSubmitting(true);
    try {
      await dispatchFn({
        data: {
          taskId,
          revision,
          deviceId: selectedDevice.id,
          agentId,
          agentLabel: selectedAgent?.label,
          ...(agentId === "agy-app" || agentId === "agy" ? { model: wb.primaryEngine.model } : {}),
          cwd: cwd.trim(),
          cwdMode,
          ...(canResumeConv && resumeConv ? { resumeConversationId: prevConvJob!.conversationId } : {}),
          ...(allowOfflineQueue && !selectedDevice.online ? { allowOfflineQueue: true } : {}),
          prompt: prompt.trim(),
          ...(agentId === "screen-record" ? { recordSeconds } : {}),
        },
      });
      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
      toast.success(selectedDevice.online ? `已唤醒「${selectedDevice.name}」执行这一步` : `已加入「${selectedDevice.name}」排队，上线后自动跑`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "派发远程任务失败");
      await refetch();
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeJob) return;
    try {
      await cancelFn({ data: { id: activeJob.id } });
      await Promise.all([qc.invalidateQueries({ queryKey: ["bridge-state"] }), wb.refresh()]);
      toast.success("已中止远程执行");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "中止失败");
    }
  };

  return (
    <div className="mt-4 rounded-2xl border border-primary/30 bg-card p-4 shadow-2xs" data-testid="remote-step-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex size-8 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Laptop className="size-4" />
          </span>
          <div>
            <p className="text-sm font-semibold text-foreground">跨设备执行 · {step.title}</p>
            <p className="text-xs text-muted-foreground">
              {activeJob
                ? `${activeJob.deviceName} · ${activeJob.agentLabel || activeJob.agentId}`
                : boundExec
                  ? `SOP 已指定由「${step.executor?.deviceName || "外部设备"} · ${step.executor?.agentLabel || step.executor?.agentId}」执行`
                  : "选一台在线设备与指定 Agent 执行这一步，成果会自动交回工作台等你确认"}
            </p>
          </div>
        </div>
        {onHide && !boundExec && !activeJob && (
          <Button type="button" size="sm" variant="ghost" onClick={onHide}>
            收起
          </Button>
        )}
      </div>

      {activeJob ? (
        <div className="mt-3 rounded-xl border border-primary/25 bg-primary-soft/50 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium text-primary">
              {activeJob.status === "queued" ? <Clock3 className="size-3.5" /> : <Loader2 className="size-3.5 animate-spin" />}
              {activeJob.status === "queued"
                ? activeJob.queueReason || "排队中，等待设备领取…"
                : activeJob.progress || "远程设备正在执行…"}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void handleCancel()}>
                <Square className="size-3" /> 中止执行
              </Button>
              {!hasOutput && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2.5 text-xs"
                  disabled={wb.busy}
                  onClick={async () => {
                    setForcedBuiltin(true);
                    await handleCancel();
                    void wb.runStepNow();
                  }}
                >
                  <Sparkles className="size-3" /> 等不及，改用内置 DeepSeek
                </Button>
              )}
            </div>
          </div>
          {activeJob.conversationId && (
            <p className="mt-1.5 text-[11px] text-primary">
              已关联 Antigravity 可见会话 <code className="rounded bg-card px-1 py-0.5">{activeJob.conversationId.slice(0, 8)}</code>
              {activeJob.deliveryMode === "mcp_async" ? "（在 App 中完成并经 MCP 自动交回）" : ""}
            </p>
          )}
          {activeJob.logs.length > 0 && (
            <ol className="mt-2 max-h-32 space-y-1 overflow-y-auto text-[11px] text-muted-foreground">
              {activeJob.logs.slice(-6).map((line, i) => (
                <li key={i} className="truncate">{line}</li>
              ))}
            </ol>
          )}
        </div>
      ) : !devices.length ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border p-3 text-xs text-muted-foreground">
          <span>你还没有接入任何外部设备。</span>
          <div className="flex items-center gap-2">
            <Button asChild size="sm" variant="outline">
              <Link to="/settings">去设置 → 接入设备</Link>
            </Button>
            {!hasOutput && (
              <Button type="button" size="sm" variant="secondary" disabled={wb.busy} onClick={() => void wb.runStepNow()}>
                <Sparkles className="size-3.5" /> 改由工作台内置 AI 执行
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="选择目标设备"
              value={deviceId}
              onChange={(e) => setDeviceId(e.target.value)}
              className="h-8 min-w-40 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}（{BRIDGE_ROLE_LABEL[d.role]} · {BRIDGE_CONN_STATUS_LABEL[d.connectionStatus]}）
                </option>
              ))}
            </select>
            <select
              aria-label="选择目标 Agent"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              className="h-8 min-w-44 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              {agentOptions.map((a) => {
                const st = runtimeStatusOf(a);
                return (
                  <option key={a.id} value={a.id} disabled={selectedDevice ? selectedDevice.agents.length > 0 && !a.available : false}>
                    {a.label}
                    {selectedDevice && selectedDevice.agents.length > 0 && !a.available ? `（${BRIDGE_RUNTIME_STATUS_LABEL[st]}）` : ""}
                  </option>
                );
              })}
            </select>
            {agentId === "screen-record" ? (
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Video className="size-3.5 text-primary" />
                录屏
                <Input
                  type="number"
                  min={5}
                  max={300}
                  value={recordSeconds}
                  onChange={(e) => setRecordSeconds(Number(e.target.value) || 15)}
                  className="h-8 w-16 text-xs"
                />
                秒
              </label>
            ) : (
              agentId !== "agy-app" && (
                <select
                  aria-label="工作目录运行方式"
                  value={cwdMode}
                  onChange={(e) => setCwdMode(e.target.value as BridgeCwdMode)}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                >
                  {BRIDGE_CWD_MODES.map((m) => (
                    <option key={m} value={m}>
                      {BRIDGE_CWD_MODE_LABEL[m]}
                    </option>
                  ))}
                </select>
              )
            )}
          </div>

          {agentId !== "screen-record" && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                <Input
                  aria-label="工作目录 cwd（可选）"
                  value={cwd}
                  maxLength={300}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder="工作目录（可选，留空用设备默认目录）"
                  className="h-8 min-w-40 flex-1 text-xs"
                />
              </div>
              {!!selectedDevice?.recentDirs.length && (
                <div className="flex flex-wrap gap-1.5 pl-5">
                  {selectedDevice.recentDirs.slice(0, 5).map((dir) => (
                    <button
                      key={dir}
                      type="button"
                      onClick={() => setCwd(dir)}
                      className={`max-w-full truncate rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                        cwd === dir ? "border-primary bg-primary-soft text-primary" : "border-border bg-muted/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {dir}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {canResumeConv && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/20 bg-primary-soft/40 px-3 py-2 text-xs">
              <span className="font-medium text-foreground">续跑方式：</span>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="radio" checked={resumeConv} onChange={() => setResumeConv(true)} />
                在原会话继续（{prevConvJob!.conversationId.slice(0, 8)}）
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="radio" checked={!resumeConv} onChange={() => setResumeConv(false)} />
                新开可见会话
              </label>
            </div>
          )}

          <Textarea
            aria-label="附加给设备 Agent 的具体指令（可选）"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={2}
            maxLength={4000}
            placeholder={
              agentId === "screen-record"
                ? "补充说明这次要录制测试机上哪个软件操作（可选）…"
                : "补充告诉开发机/测试机 Agent 的具体执行要求（可选，默认会带入本步 SOP 与知识库资料）…"
            }
            className="text-xs leading-relaxed"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1 text-[11px] text-muted-foreground">
              {selectedDevice && !selectedDevice.online ? (
                <label className="flex items-center gap-1.5 text-attention-foreground cursor-pointer">
                  <input type="checkbox" checked={allowOfflineQueue} onChange={(e) => setAllowOfflineQueue(e.target.checked)} />
                  「{selectedDevice.name}」当前离线：勾选后先排队，对方上线即自动开跑
                </label>
              ) : selectedAgent && !agentReady ? (
                <span className="text-destructive">
                  {selectedAgent.loginHint || selectedAgent.detail || "目标 Agent 当前不可用"}
                </span>
              ) : lastJob?.status === "done" && lastJob.artifacts.length > 0 ? (
                `上次已回传产物：${lastJob.artifacts.map((a) => a.name).join("、")}`
              ) : (
                "执行完成后会按统一校验规则交回工作台，仍由你确认才入库。"
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!hasOutput && (
                <Button type="button" size="sm" variant="outline" disabled={wb.busy || submitting} onClick={() => void wb.runStepNow()}>
                  <Sparkles className="size-3.5" /> 改由内置 AI 做
                </Button>
              )}
              <Button type="button" size="sm" disabled={!canDispatch || submitting} onClick={() => void handleDispatch()} data-testid="bridge-dispatch-btn">
                <Play className="size-3.5" />
                {submitting
                  ? "下发中…"
                  : selectedDevice && !selectedDevice.online && allowOfflineQueue
                    ? `离线排队 → ${selectedDevice.name}`
                    : `唤醒 ${selectedDevice?.name || "设备"} · ${selectedAgent?.label || agentId}`}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
