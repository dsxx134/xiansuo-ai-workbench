// 设置页「跨设备连接与多端执行」：生成设备接入命令、查看开发机/测试机在线状态与可用 Agent/录屏能力、发起测试唤醒或断开设备。
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Check, Copy, Laptop, Play, RefreshCw, Server, Square, Terminal, Video } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDelete } from "./ConfirmDelete";
import {
  cancelBridgeJobFn,
  dispatchProbeFn,
  getBridgeStateFn,
  registerBridgeDeviceFn,
  revokeBridgeDeviceFn,
} from "@/lib/bridge.functions";
import { copyText } from "@/lib/clipboard";
import {
  BRIDGE_DEVICE_ROLES,
  BRIDGE_RECORD_SEC_DEFAULT,
  BRIDGE_ROLE_LABEL,
  type BridgeDeviceRole,
  type PublicBridgeDevice,
} from "@/lib/device-bridge";
import { PUBLIC_ORIGIN } from "@/lib/hosting";
import { useWorkbench } from "@/lib/workbench-store";

export function useBridgeState(fast = false) {
  const wb = useWorkbench();
  const fetchBridge = useServerFn(getBridgeStateFn);
  return useQuery({
    queryKey: ["bridge-state", wb.userId],
    queryFn: () => fetchBridge(),
    enabled: !!wb.userId,
    refetchInterval: (q) => {
      const jobs = q.state.data?.jobs ?? [];
      const active = jobs.some((j) => j.status === "queued" || j.status === "running");
      if (active) return 2500;
      return fast ? 8000 : 20_000;
    },
  });
}

export function DeviceBridgeCard() {
  const qc = useQueryClient();
  const { data, refetch, isFetching } = useBridgeState(true);
  const registerFn = useServerFn(registerBridgeDeviceFn);
  const revokeFn = useServerFn(revokeBridgeDeviceFn);
  const probeFn = useServerFn(dispatchProbeFn);
  const cancelFn = useServerFn(cancelBridgeJobFn);

  const [origin, setOrigin] = useState(PUBLIC_ORIGIN || "");
  useEffect(() => {
    if (!PUBLIC_ORIGIN && typeof window !== "undefined") setOrigin(window.location.origin);
  }, []);

  const [name, setName] = useState("");
  const [role, setRole] = useState<BridgeDeviceRole>("dev");
  const [creating, setCreating] = useState(false);
  const [freshToken, setFreshToken] = useState<{ deviceName: string; token: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [cmdOs, setCmdOs] = useState<"unix" | "win">("unix");

  const [probeOpenId, setProbeOpenId] = useState<string | null>(null);
  const [probeAgent, setProbeAgent] = useState("deepseek");
  const [probePrompt, setProbePrompt] = useState("请汇报本机当前系统、工作目录并确认通道连通");
  const [probeSeconds, setProbeSeconds] = useState(BRIDGE_RECORD_SEC_DEFAULT);
  const [probing, setProbing] = useState(false);

  const copy = async (text: string, key: string) => {
    if (await copyText(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(""), 1600);
    } else {
      toast.error("没复制上，请手动选中复制");
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("请先填设备名称（例如：开发机-Mac 或 测试机-Win）");
      return;
    }
    setCreating(true);
    try {
      const res = await registerFn({ data: { name: trimmed, role, tags: [] } });
      setFreshToken({ deviceName: res.device.name, token: res.token });
      setName("");
      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
      toast.success(`已为「${res.device.name}」生成接入命令`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "生成设备命令失败");
    } finally {
      setCreating(false);
    }
  };

  const openProbeFor = (d: PublicBridgeDevice) => {
    if (probeOpenId === d.id) {
      setProbeOpenId(null);
      return;
    }
    const firstAvail = d.agents.find((a) => a.available)?.id ?? (d.role === "test" ? "screen-record" : "deepseek");
    setProbeAgent(firstAvail);
    setProbePrompt(firstAvail === "screen-record" ? "测试桌面软件操作录屏并回传关键帧预览" : "请汇报本机当前系统与目录，验证跨设备唤醒成功");
    setProbeOpenId(d.id);
  };

  const handleProbe = async (device: PublicBridgeDevice) => {
    setProbing(true);
    try {
      await probeFn({
        data: {
          deviceId: device.id,
          agentId: probeAgent,
          agentLabel: device.agents.find((a) => a.id === probeAgent)?.label,
          prompt: probePrompt,
          ...(probeAgent === "screen-record" ? { recordSeconds: probeSeconds } : {}),
        },
      });
      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
      toast.success(`已向「${device.name}」发出唤醒指令`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "派发测试指令失败");
    } finally {
      setProbing(false);
    }
  };

  if (data && !data.supported) return null;

  const devices = data?.devices ?? [];
  const jobs = data?.jobs ?? [];
  const baseUrl = origin || "https://your-workbench.example.com";
  const unixCmd = freshToken
    ? `node scripts/xiansuo-bridge.mjs start --url "${baseUrl}" --token "${freshToken.token}"`
    : "";
  const winCmd = freshToken
    ? `$env:XIANSUO_BRIDGE_URL="${baseUrl}"; $env:XIANSUO_BRIDGE_TOKEN="${freshToken.token}"; node scripts/xiansuo-bridge.mjs start`
    : "";

  return (
    <section className="rounded-2xl border border-border bg-card p-5" aria-label="跨设备连接与执行" data-testid="device-bridge-card">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Server className="size-5" />
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold">跨设备连接与多端执行</h2>
            <p className="text-sm text-muted-foreground">
              把开发机、测试机经工作台域名连成一张协同网：从手机或任意浏览器直接唤醒指定设备跑 DeepSeek / Codex / Claude 或软件录屏，设备端不开放任何公网端口。
            </p>
          </div>
        </div>
        <Button type="button" size="sm" variant="ghost" aria-label="刷新设备状态" onClick={() => void refetch()} disabled={isFetching}>
          <RefreshCw className={`size-4 ${isFetching ? "animate-spin" : ""}`} />
        </Button>
      </div>

      <form onSubmit={(e) => void handleRegister(e)} className="mt-4 flex flex-wrap items-center gap-2">
        <Input
          aria-label="设备名称"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          placeholder="设备名，如：开发机-Mac 或 测试机-Win"
          className="h-9 min-w-44 flex-1 text-sm"
        />
        <select
          aria-label="设备角色"
          value={role}
          onChange={(e) => setRole(e.target.value as BridgeDeviceRole)}
          className="h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground"
        >
          {BRIDGE_DEVICE_ROLES.map((r) => (
            <option key={r} value={r}>
              {BRIDGE_ROLE_LABEL[r]}
            </option>
          ))}
        </select>
        <Button type="submit" size="sm" disabled={creating} data-testid="bridge-register-btn">
          {creating ? "生成中…" : "生成接入命令"}
        </Button>
      </form>

      {freshToken && (
        <div className="mt-4 rounded-xl border border-attention/50 bg-attention-soft p-4" data-testid="bridge-fresh-token">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-attention-foreground">
              已为「{freshToken.deviceName}」生成一次性接入凭据（关掉本页后不再显示明文，丢失请断开重连）
            </p>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setCmdOs("unix")}
                className={`rounded-full px-2.5 py-0.5 text-xs ${cmdOs === "unix" ? "bg-foreground text-background" : "bg-card text-muted-foreground"}`}
              >
                macOS / Linux
              </button>
              <button
                type="button"
                onClick={() => setCmdOs("win")}
                className={`rounded-full px-2.5 py-0.5 text-xs ${cmdOs === "win" ? "bg-foreground text-background" : "bg-card text-muted-foreground"}`}
              >
                Windows PowerShell
              </button>
            </div>
          </div>
          <div className="relative mt-2.5">
            <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-xl bg-foreground p-3.5 pr-12 text-xs leading-relaxed text-background" data-testid="bridge-connect-cmd">
              {cmdOs === "unix" ? unixCmd : winCmd}
            </pre>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="absolute right-2 top-2"
              aria-label="复制设备接入命令"
              onClick={() => void copy(cmdOs === "unix" ? unixCmd : winCmd, "bridge-cmd")}
            >
              {copiedKey === "bridge-cmd" ? <Check className="size-4" /> : <Copy className="size-4" />}
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            先在该设备上运行 <code className="rounded bg-muted px-1 py-0.5">node scripts/xiansuo-bridge.mjs doctor</code> 自检已安装的 Agent 与 ffmpeg 录屏，再执行上方启动命令。
          </p>
        </div>
      )}

      <div className="mt-4 border-t border-border pt-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium">已登记设备（{devices.length}）</h3>
          <span className="text-xs text-muted-foreground">约 15 秒一次心跳 · 退出登录自动全部失效</span>
        </div>

        {!devices.length ? (
          <p className="mt-2 rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            还没有接入外部执行设备。上面填个名字生成命令，在开发机或测试机跑起来就能点选调度。
          </p>
        ) : (
          <ul className="mt-2.5 space-y-2.5">
            {devices.map((d) => (
              <li key={d.id} className="rounded-xl border border-border/80 bg-background/60 p-3.5" data-testid={`bridge-device-${d.id}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className={`size-2.5 shrink-0 rounded-full ${d.online ? "bg-success" : "bg-border"}`} title={d.online ? "在线" : "离线"} />
                    <Laptop className="size-4 shrink-0 text-primary" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-sm">{d.name}</span>
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{BRIDGE_ROLE_LABEL[d.role]}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[11px] ${d.online ? "bg-success/15 text-success" : "bg-muted text-muted-foreground"}`}>
                          {d.online ? "在线" : "离线"}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {d.hostname ? `${d.hostname} · ${d.platform}` : "等待首次上线汇报"}
                        {d.tokenLast4 ? ` · 尾号 ${d.tokenLast4}` : ""}
                        {d.lastSeenAt ? ` · 最近心跳 ${new Date(d.lastSeenAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : ""}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button type="button" size="sm" variant="outline" disabled={!d.online} onClick={() => openProbeFor(d)}>
                      <Terminal className="size-3.5" />
                      {probeOpenId === d.id ? "收起测试" : "测试唤醒"}
                    </Button>
                    <ConfirmDelete
                      title={`断开设备「${d.name}」？`}
                      action="断开设备"
                      trigger={
                        <Button type="button" size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive">
                          断开
                        </Button>
                      }
                      onConfirm={async () => {
                        await revokeFn({ data: { id: d.id } });
                        await qc.invalidateQueries({ queryKey: ["bridge-state"] });
                        toast.success(`已断开「${d.name}」`);
                        return true;
                      }}
                    >
                      <p>会立刻作废该设备的接入凭据并中止其排队中的远程任务。</p>
                      <p>会保留：你工作台里的任务、SOP、成果与知识库。</p>
                    </ConfirmDelete>
                  </div>
                </div>

                {d.agents.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {d.agents.map((a) => (
                      <span
                        key={a.id}
                        title={a.detail || a.label}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
                          a.available ? "border-primary/30 bg-primary-soft text-primary" : "border-border bg-muted/40 text-muted-foreground/70 line-through"
                        }`}
                      >
                        {a.kind === "recorder" && <Video className="size-3" />}
                        {a.label}
                      </span>
                    ))}
                  </div>
                )}

                {probeOpenId === d.id && (
                  <div className="mt-3 space-y-2 rounded-xl border border-primary/25 bg-card p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="选择测试 Agent"
                        value={probeAgent}
                        onChange={(e) => setProbeAgent(e.target.value)}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                      >
                        {(d.agents.length ? d.agents : [{ id: "deepseek", label: "DeepSeek（自动化）", available: true }]).map((a) => (
                          <option key={a.id} value={a.id} disabled={!a.available}>
                            {a.label}
                            {!a.available ? "（未检测到）" : ""}
                          </option>
                        ))}
                      </select>
                      {probeAgent === "screen-record" && (
                        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          时长
                          <Input
                            type="number"
                            min={5}
                            max={300}
                            value={probeSeconds}
                            onChange={(e) => setProbeSeconds(Number(e.target.value) || 15)}
                            className="h-8 w-20 text-xs"
                          />
                          秒
                        </label>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Input
                        value={probePrompt}
                        onChange={(e) => setProbePrompt(e.target.value)}
                        placeholder={probeAgent === "screen-record" ? "录制说明（可选）" : "给目标 Agent 的指令…"}
                        className="h-8 min-w-48 flex-1 text-xs"
                      />
                      <Button type="button" size="sm" disabled={probing} onClick={() => void handleProbe(d)}>
                        <Play className="size-3.5" />
                        {probing ? "下发中…" : "立即唤醒"}
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {jobs.length > 0 && (
        <div className="mt-4 border-t border-border pt-4">
          <h3 className="text-sm font-medium">最近跨设备执行（最新 {Math.min(5, jobs.length)} 条）</h3>
          <ul className="mt-2 space-y-2">
            {jobs.slice(0, 5).map((j) => (
              <li key={j.id} className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    {j.deviceName} · {j.agentLabel || j.agentId}
                    {j.taskTitle ? ` — ${j.taskTitle}` : ""}
                  </span>
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] ${
                        j.status === "done"
                          ? "bg-success/15 text-success"
                          : j.status === "failed"
                            ? "bg-destructive/15 text-destructive"
                            : j.status === "cancelled"
                              ? "bg-muted text-muted-foreground"
                              : "bg-primary-soft text-primary"
                      }`}
                    >
                      {j.status === "queued" ? "排队中" : j.status === "running" ? "执行中" : j.status === "done" ? "已完成" : j.status === "failed" ? "失败" : "已中止"}
                    </span>
                    {(j.status === "queued" || j.status === "running") && (
                      <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => void cancelFn({ data: { id: j.id } }).then(() => refetch())}>
                        <Square className="size-3" /> 中止
                      </Button>
                    )}
                  </div>
                </div>
                {(j.error || j.resultSummary || j.progress) && (
                  <p className={`mt-1 whitespace-pre-wrap ${j.error ? "text-destructive" : "text-muted-foreground"}`}>{j.error || j.resultSummary || j.progress}</p>
                )}
                {j.artifacts.length > 0 && (
                  <p className="mt-1 text-[11px] text-primary">
                    产物：{j.artifacts.map((a) => `${a.name}${a.localPath ? `（${a.localPath}）` : ""}`).join("、")}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
