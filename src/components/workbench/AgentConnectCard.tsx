// 设置页「外部 Agent 与设备」：极简单列整合入站 MCP 与出站执行设备（/Sidecar），
// 默认只保留核心状态、设备标记、端内可用 Agent 与 MCP 一键接入，高级调控与历史记录按需展开。
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Bot,
  Check,
  Copy,
  Cpu,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  Video,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDelete } from "./ConfirmDelete";
import { useBridgeState } from "./DeviceBridgeCard";
import { listAgentGrants, revokeAgentGrant } from "@/lib/agent-access.functions";
import { useAuth } from "@/lib/auth-context";
import {
  cancelBridgeJobFn,
  clearBridgeJobsFn,
  dispatchProbeFn,
  registerBridgeDeviceFn,
  revokeBridgeDeviceFn,
  updateBridgeDeviceFn,
  updatePrimaryEngineFn,
} from "@/lib/bridge.functions";
import { copyText } from "@/lib/clipboard";
import {
  BRIDGE_CONN_STATUS_LABEL,
  BRIDGE_DEVICE_ROLES,
  BRIDGE_RECORD_SEC_DEFAULT,
  BRIDGE_ROLE_LABEL,
  BRIDGE_RUNTIME_STATUS_LABEL,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  runtimeStatusOf,
  type BridgeAgent,
  type BridgeDeviceRole,
  type BridgeModelOption,
  type BridgeRuntimeStatus,
  type PrimaryEngineConfig,
  type PublicBridgeDevice,
} from "@/lib/device-bridge";
import { MCP_PATH, PUBLIC_ORIGIN } from "@/lib/hosting";
import { useWorkbench } from "@/lib/workbench-store";

const COLLAB_PROMPT = `每次连接本工作台干活时，必须严格走完以下三步闭环：
1. 动手前先读：查 list_skills、list_sops、list_tuning_notes 和 search_knowledge，按我已有的资料、Skill 规矩和偏好来做，不瞎猜。
2. 出了定稿立刻存：任务步骤用 submit_step_output 交回；独立产出（文案、公告、方案、链接汇总等）立刻用 create_knowledge_file / update_knowledge_file 存进知识库对应目录。
3. 每步有产出或收到我改稿/纠偏后，强制反问一次 WHY（“我为什么要这么写 / 为什么机主这么改？”）：先用 list_skills 和 list_tuning_notes 查重，再调用 propose_tuning_note 把可复用的规矩、写法或避坑点提议成待确认记录（target 选 skill / preference / sop / knowledge，rationale 写清 WHY，said 保留我的原话），留给我自己在工作台一键采纳固化；绝不未经确认直接覆盖我已有的 Skill 或代点确认。`;

interface McpToolGuide {
  id: string;
  label: string;
  command: (url: string) => string;
  note: string;
}

const TOOLS: readonly McpToolGuide[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: (url) => `claude mcp add --transport http workbench ${url}`,
    note: "然后在 Claude Code 里输入 /mcp 完成登录。",
  },
  {
    id: "codex",
    label: "Codex",
    command: (url) => `codex mcp add workbench --url ${url}\ncodex mcp login workbench`,
    note: "执行两行完成授权；本机单人模式仅需第一行。",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    command: (url) => `agy mcp add workbench --url ${url}`,
    note: "配合 Sidecar 接入后，工作台可直接拉起 Antigravity App 可见会话。",
  },
  {
    id: "other",
    label: "其它工具",
    command: (url) => JSON.stringify({ mcpServers: { workbench: { url } } }, null, 2),
    note: "把这段配置粘进 Cursor 等客户端的 MCP 配置。",
  },
];

const UNREADY_BADGE_STYLE: Record<BridgeRuntimeStatus, string> = {
  available: "border-primary/30 bg-primary-soft text-primary",
  unauthenticated: "border-attention/50 bg-attention-soft text-attention-foreground",
  error: "border-destructive/40 bg-destructive/10 text-destructive",
  offline: "border-border bg-muted text-muted-foreground",
  missing: "border-border bg-muted/40 text-muted-foreground/70",
};

const BIDIRECTIONAL_AGENT_IDS = new Set(["agy-app", "claude", "codex", "hermes", "agy", "deepseek"]);

function grantMatchesAgent(grantName: string, agent: BridgeAgent): boolean {
  const g = grantName.toLowerCase();
  if (agent.id === "agy-app" || agent.id === "agy") return g.includes("antigravity") || g.includes("agy");
  if (agent.id === "claude") return g.includes("claude");
  if (agent.id === "codex") return g.includes("codex");
  if (agent.id === "hermes") return g.includes("hermes");
  if (agent.id === "deepseek") return g.includes("deepseek");
  return g.includes(agent.id.toLowerCase());
}

const FALLBACK_AGY_MODELS: readonly BridgeModelOption[] = [
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "pro", label: "Pro（深度）" },
  { id: "flash", label: "Flash（快速）" },
];

export function AgentConnectCard() {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const { mode } = useAuth();
  const listFn = useServerFn(listAgentGrants);
  const revokeGrantFn = useServerFn(revokeAgentGrant);

  const { data: bridgeData, refetch: refetchBridge, isFetching: bridgeFetching } = useBridgeState(true);
  const registerFn = useServerFn(registerBridgeDeviceFn);
  const updateDevFn = useServerFn(updateBridgeDeviceFn);
  const revokeDeviceFn = useServerFn(revokeBridgeDeviceFn);
  const probeFn = useServerFn(dispatchProbeFn);
  const cancelJobFn = useServerFn(cancelBridgeJobFn);
  const clearJobsFn = useServerFn(clearBridgeJobsFn);
  const saveEngineFn = useServerFn(updatePrimaryEngineFn);
  const [savingEngine, setSavingEngine] = useState(false);

  const [origin, setOrigin] = useState(PUBLIC_ORIGIN || "");
  useEffect(() => {
    if (!PUBLIC_ORIGIN && typeof window !== "undefined") setOrigin(window.location.origin);
  }, []);

  const grantsQ = useQuery({
    queryKey: ["agent-grants"],
    queryFn: () => listFn(),
    enabled: mode === "wechat",
  });

  const [toolId, setToolId] = useState("claude");
  const [promptOpen, setPromptOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");

  // 添加设备抽屉
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [role, setRole] = useState<BridgeDeviceRole>("dev");
  const [creating, setCreating] = useState(false);
  const [freshToken, setFreshToken] = useState<{
    deviceName: string;
    installToken: string;
    installTokenExpiresAt: string;
  } | null>(null);
  const [cmdOs, setCmdOs] = useState<"unix" | "win" | "sidecar">("unix");

  // 设备交互状态（行内展开，避免常驻干扰）
  const [tagOpenId, setTagOpenId] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState("");
  const [savingTag, setSavingTag] = useState(false);
  const [showUnreadyId, setShowUnreadyId] = useState<string | null>(null);
  const [manageOpenId, setManageOpenId] = useState<string | null>(null);
  const [probeOpenId, setProbeOpenId] = useState<string | null>(null);
  const [probeAgent, setProbeAgent] = useState("deepseek");
  const [probePrompt, setProbePrompt] = useState("请汇报本机当前系统与目录，验证跨设备唤醒成功");
  const [probeSeconds, setProbeSeconds] = useState(BRIDGE_RECORD_SEC_DEFAULT);
  const [probing, setProbing] = useState(false);

  // 已结束执行记录默认收起
  const [finishedOpen, setFinishedOpen] = useState(false);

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
      setFreshToken({
        deviceName: res.device.name,
        installToken: res.installToken,
        installTokenExpiresAt: res.installTokenExpiresAt,
      });
      setName("");
      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
      toast.success(`已为「${res.device.name}」生成 15 分钟一次性接入码`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "生成设备接入码失败");
    } finally {
      setCreating(false);
    }
  };

  const saveDeviceTags = async (device: PublicBridgeDevice, nextTags: string[], okMsg: string) => {
    setSavingTag(true);
    try {
      await updateDevFn({ data: { id: device.id, tags: nextTags } });
      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
      toast.success(okMsg);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新设备标记失败");
    } finally {
      setSavingTag(false);
    }
  };

  const handleAddTag = async (e: React.FormEvent, device: PublicBridgeDevice) => {
    e.preventDefault();
    const next = tagDraft.trim().slice(0, 40);
    if (!next) return;
    if (device.tags.includes(next)) {
      setTagDraft("");
      setTagOpenId(null);
      return;
    }
    await saveDeviceTags(device, [...device.tags, next], `已添加标记 #${next}`);
    setTagDraft("");
    setTagOpenId(null);
  };

  const handleConcurrency = async (deviceId: string, maxConcurrency: number) => {
    try {
      await updateDevFn({ data: { id: deviceId, maxConcurrency } });
      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
      toast.success(`并发上限已调为 ${maxConcurrency}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "调整并发失败");
    }
  };

  const openProbeFor = (d: PublicBridgeDevice) => {
    if (probeOpenId === d.id) {
      setProbeOpenId(null);
      return;
    }
    const firstAvail = d.agents.find((a) => a.available)?.id ?? (d.role === "test" ? "screen-record" : "deepseek");
    setProbeAgent(firstAvail);
    setProbePrompt(
      firstAvail === "screen-record"
        ? "测试桌面软件操作录屏并回传关键帧预览"
        : firstAvail === "agy-app"
          ? "这是线索 AI 工作台通过官方 Sidecar 发起的连通测试，请用一句话回复确认收到。"
          : "请汇报本机当前系统与目录，验证跨设备唤醒成功",
    );
    setProbeOpenId(d.id);
    setManageOpenId(null);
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
      toast.success(`已向「${device.name}」发出测试唤醒`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "派发测试指令失败");
    } finally {
      setProbing(false);
    }
  };

  const baseUrl = origin || (typeof window !== "undefined" ? window.location.origin : "http://localhost:3300");
  const mcpUrl = `${baseUrl}${MCP_PATH}`;
  const activeTool = TOOLS.find((t) => t.id === toolId) ?? TOOLS[0]!;
  const mcpCommand = activeTool.command(mcpUrl);

  const showBridge = bridgeData ? bridgeData.supported : true;
  const devices = bridgeData?.devices ?? [];
  const jobs = bridgeData?.jobs ?? [];
  const primaryEngine: PrimaryEngineConfig = bridgeData?.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;
  const grants = grantsQ.data ?? [];
  const mcpReady = mode !== "wechat" || grants.length > 0;

  const selectedEngineDevice =
    devices.find((d) => d.id === primaryEngine.deviceId) ??
    devices.find((d) => d.online && d.sidecarMode) ??
    devices.find((d) => d.online) ??
    devices[0] ??
    null;
  const reportedModels: BridgeModelOption[] =
    selectedEngineDevice?.agents.find((a) => a.id === "agy-app")?.models ??
    selectedEngineDevice?.agents.find((a) => a.id === "agy")?.models ??
    [];
  const modelOptions: BridgeModelOption[] = (() => {
    const merged = [...reportedModels];
    for (const fb of FALLBACK_AGY_MODELS) {
      if (!merged.some((m) => m.id === fb.id)) merged.push(fb);
    }
    return merged;
  })();

  const applyPrimaryEngine = async (patch: Partial<PrimaryEngineConfig>) => {
    const nextMode = patch.mode ?? primaryEngine.mode;
    const nextDev = patch.deviceId ?? primaryEngine.deviceId ?? selectedEngineDevice?.id ?? "";
    const nextAgent = patch.agentId ?? primaryEngine.agentId ?? "agy-app";
    const nextModel = patch.model !== undefined ? patch.model : (primaryEngine.model || DEFAULT_PRIMARY_ENGINE_MODEL);
    if (nextMode === "device" && !nextDev) {
      toast.error("请先接入至少一台设备再切换主 AI 引擎");
      return;
    }
    setSavingEngine(true);
    try {
      await saveEngineFn({
        data: {
          mode: nextMode,
          ...(nextDev ? { deviceId: nextDev } : {}),
          agentId: nextAgent,
          model: nextModel,
        },
      });
      await Promise.all([qc.invalidateQueries({ queryKey: ["bridge-state"] }), wb.refresh()]);
      toast.success(nextMode === "device" ? `主 AI 引擎已切换为 Antigravity 接管（${nextModel || "App 默认"}）` : "已切回工作台内置 DeepSeek");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存主 AI 引擎失败");
    } finally {
      setSavingEngine(false);
    }
  };

  const activeJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const finishedJobs = jobs.filter((j) => j.status !== "queued" && j.status !== "running");

  const unixCmd = freshToken
    ? `node scripts/xiansuo-bridge.mjs register --url "${baseUrl}" --install-token "${freshToken.installToken}" && node scripts/xiansuo-bridge.mjs start`
    : "";
  const winCmd = freshToken
    ? `node scripts/xiansuo-bridge.mjs register --url "${baseUrl}" --install-token "${freshToken.installToken}"; if ($?) { node scripts/xiansuo-bridge.mjs start }`
    : "";
  const sidecarCmd = freshToken
    ? `node scripts/xiansuo-bridge.mjs register --url "${baseUrl}" --install-token "${freshToken.installToken}" && node scripts/xiansuo-bridge.mjs setup-sidecar --enable`
    : "";
  const activeBridgeCmd = cmdOs === "unix" ? unixCmd : cmdOs === "win" ? winCmd : sidecarCmd;

  return (
    <section
      className="rounded-2xl border border-border bg-card p-5"
      aria-label="外部 Agent 与设备"
      data-testid="agent-connect"
    >
      {/* 1. 极简顶栏 */}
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
        {showBridge && (
          <div className="flex shrink-0 items-center gap-1">
            {devices.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setAddOpen((v) => !v)}
              >
                <Plus className="size-3.5" />
                {addOpen ? "收起" : "添加设备"}
              </Button>
            )}
            {devices.length > 0 && (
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
            )}
          </div>
        )}
      </div>

      {/* 1.5 主 AI 引擎切换（极简单行：内置 DeepSeek vs Antigravity App 接管 + 模型预选） */}
      {showBridge && devices.length > 0 && (
        <div
          className="mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
          data-testid="primary-engine-bar"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-foreground">主 AI 引擎</span>
            <div className="inline-flex rounded-lg border border-border bg-background p-0.5">
              <button
                type="button"
                disabled={savingEngine}
                onClick={() => void applyPrimaryEngine({ mode: "builtin" })}
                className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                  primaryEngine.mode === "builtin"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                内置 DeepSeek
              </button>
              <button
                type="button"
                disabled={savingEngine}
                onClick={() =>
                  void applyPrimaryEngine({
                    mode: "device",
                    deviceId: selectedEngineDevice?.id ?? "",
                    agentId: "agy-app",
                  })
                }
                className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                  primaryEngine.mode === "device"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Antigravity App 接管
              </button>
            </div>
          </div>

          {primaryEngine.mode === "device" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <select
                aria-label="主 AI 接管设备"
                disabled={savingEngine}
                value={selectedEngineDevice?.id ?? ""}
                onChange={(e) => void applyPrimaryEngine({ mode: "device", deviceId: e.target.value })}
                className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {d.online ? "" : `（${BRIDGE_CONN_STATUS_LABEL[d.connectionStatus]}）`}
                  </option>
                ))}
              </select>
              <select
                aria-label="Antigravity 接管模型"
                disabled={savingEngine}
                value={primaryEngine.model}
                onChange={(e) => void applyPrimaryEngine({ mode: "device", model: e.target.value })}
                className="h-7 max-w-48 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                <option value="">跟随 App 当前默认</option>
              </select>
            </div>
          )}
        </div>
      )}

      {/* 2. 添加设备抽屉（无设备时默认展开一行表单；有设备后默认收起） */}
      {showBridge && (addOpen || !!freshToken || devices.length === 0) && (
        <div className="mt-4 space-y-2.5 border-t border-border/70 pt-3.5">
          <form onSubmit={(e) => void handleRegister(e)} className="flex flex-wrap items-center gap-2">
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
              {creating ? "生成中…" : "生成接入码"}
            </Button>
          </form>

          {freshToken && (
            <div className="rounded-xl border border-attention/50 bg-attention-soft p-3.5" data-testid="bridge-fresh-token">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-attention-foreground">
                  「{freshToken.deviceName}」一次性接入码（15 分钟内有效）
                </p>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setCmdOs("unix")}
                    className={`rounded-full px-2 py-0.5 text-[11px] ${cmdOs === "unix" ? "bg-foreground text-background" : "bg-card text-muted-foreground"}`}
                  >
                    macOS / Linux
                  </button>
                  <button
                    type="button"
                    onClick={() => setCmdOs("win")}
                    className={`rounded-full px-2 py-0.5 text-[11px] ${cmdOs === "win" ? "bg-foreground text-background" : "bg-card text-muted-foreground"}`}
                  >
                    Windows
                  </button>
                  <button
                    type="button"
                    onClick={() => setCmdOs("sidecar")}
                    className={`rounded-full px-2 py-0.5 text-[11px] ${cmdOs === "sidecar" ? "bg-foreground text-background" : "bg-card text-muted-foreground"}`}
                  >
                    Antigravity Sidecar
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFreshToken(null);
                      setAddOpen(false);
                    }}
                    className="ml-1 rounded-full px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    完成
                  </button>
                </div>
              </div>
              <div className="relative mt-2">
                <pre
                  className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-foreground p-3 pr-11 text-[11px] leading-relaxed text-background"
                  data-testid="bridge-connect-cmd"
                >
                  {activeBridgeCmd}
                </pre>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="absolute right-1.5 top-1.5 h-7 w-7 p-0"
                  aria-label="复制设备接入命令"
                  onClick={() => void copy(activeBridgeCmd, "bridge-cmd")}
                >
                  {copiedKey === "bridge-cmd" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                </Button>
              </div>
              <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <ShieldCheck className="size-3.5 shrink-0 text-primary" />
                <span>
                  {cmdOs === "sidecar"
                    ? "走 Antigravity 官方 Sidecar 合规通道，不抽取凭据或反代。"
                    : "运行后自动换取本机 0600 长期凭据，零公网端口。"}
                </span>
              </p>
            </div>
          )}
        </div>
      )}

      {/* 3. 已接入设备与可用 Agent +（wechat 模式）入站 MCP 列表 */}
      {showBridge && devices.length > 0 && (
        <div className="mt-4 space-y-2.5 border-t border-border/70 pt-3.5" data-testid="device-bridge-card">
          <ul className="space-y-2">
            {devices.map((d) => {
              const statusDot =
                d.connectionStatus === "online"
                  ? "bg-success"
                  : d.connectionStatus === "reconnecting"
                    ? "bg-attention"
                    : "bg-border";
              const statusPill = d.online
                ? d.sidecarMode
                  ? "bg-primary-soft text-primary"
                  : "bg-success/15 text-success"
                : d.connectionStatus === "reconnecting"
                  ? "bg-attention-soft text-attention-foreground"
                  : "bg-muted text-muted-foreground";
              const statusText = d.online
                ? d.sidecarMode
                  ? "在线 · Sidecar"
                  : "在线"
                : BRIDGE_CONN_STATUS_LABEL[d.connectionStatus];

              const availAgents = d.agents.filter((a) => a.available);
              const unreadyAgents = d.agents.filter((a) => !a.available && runtimeStatusOf(a) !== "missing");
              const deviceMetaTitle = [
                d.hostname && d.platform ? `${d.hostname} (${d.platform})` : "待首次上线",
                d.tokenLast4 ? `尾号 ${d.tokenLast4}` : "",
                d.freeMemMb !== undefined ? `可用内存 ${d.freeMemMb}MB` : "",
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <li
                  key={d.id}
                  className="rounded-xl border border-border/80 bg-background/60 px-3.5 py-3"
                  data-testid={`bridge-device-${d.id}`}
                >
                  {/* 行 1：设备名 + 角色 + 状态 + 测试 / 管理 */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5" title={deviceMetaTitle}>
                      <span className={`size-2 shrink-0 rounded-full ${statusDot}`} />
                      <span className="text-sm font-medium">{d.name}</span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                        {BRIDGE_ROLE_LABEL[d.role]}
                      </span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] ${statusPill}`}>{statusText}</span>
                      {!d.online && (
                        <span className="text-[11px] text-muted-foreground">{d.platform || "待首次上线"}</span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2.5 text-xs"
                        disabled={!d.online}
                        onClick={() => openProbeFor(d)}
                      >
                        {probeOpenId === d.id ? "收起" : "测试"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        onClick={() => {
                          setManageOpenId((prev) => (prev === d.id ? null : d.id));
                          setProbeOpenId(null);
                        }}
                      >
                        {manageOpenId === d.id ? "收起" : "管理"}
                      </Button>
                    </div>
                  </div>

                  {/* 行 2：自定义设备标记 + 端内可用 Agent（隐藏未检测到的工具，未就绪折成 1 个小角标） */}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                    {d.tags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-foreground"
                      >
                        #{tag}
                        <button
                          type="button"
                          aria-label={`移除标记 ${tag}`}
                          disabled={savingTag}
                          onClick={() =>
                            void saveDeviceTags(
                              d,
                              d.tags.filter((t) => t !== tag),
                              `已移除标记 #${tag}`,
                            )
                          }
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}

                    {tagOpenId === d.id ? (
                      <form onSubmit={(e) => void handleAddTag(e, d)} className="inline-flex items-center gap-1">
                        <Input
                          aria-label={`${d.name} 新设备标记`}
                          value={tagDraft}
                          maxLength={40}
                          autoFocus
                          onChange={(e) => setTagDraft(e.target.value)}
                          placeholder="如：主力开发"
                          className="h-6 w-28 px-2 text-[11px]"
                        />
                        <Button type="submit" size="sm" variant="secondary" className="h-6 px-2 text-[11px]" disabled={savingTag}>
                          保存
                        </Button>
                        <button
                          type="button"
                          onClick={() => {
                            setTagOpenId(null);
                            setTagDraft("");
                          }}
                          className="px-1 text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          取消
                        </button>
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setTagOpenId(d.id);
                          setTagDraft("");
                        }}
                        className="inline-flex items-center gap-0.5 rounded-full border border-dashed border-border px-2 py-0.5 text-muted-foreground hover:border-primary/50 hover:text-foreground"
                      >
                        <Plus className="size-3" />
                        标记
                      </button>
                    )}

                    {availAgents.map((a) => {
                      const isBidir = (d.sidecarMode || mcpReady) && BIDIRECTIONAL_AGENT_IDS.has(a.id);
                      const tip = [a.detail, isBidir ? "双向协同可用" : ""].filter(Boolean).join(" · ");
                      return (
                        <span
                          key={a.id}
                          title={tip || a.label}
                          className="inline-flex items-center gap-1 rounded-md border border-primary/25 bg-primary-soft px-2 py-0.5 text-primary"
                        >
                          {a.kind === "recorder" ? <Video className="size-3" /> : <Bot className="size-3" />}
                          {a.label}
                        </span>
                      );
                    })}

                    {d.agents.length === 0 && (
                      <span className="text-muted-foreground">等待设备上报本机 Agent</span>
                    )}

                    {unreadyAgents.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowUnreadyId((prev) => (prev === d.id ? null : d.id))}
                        className="rounded-md border border-border px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                      >
                        {showUnreadyId === d.id ? "收起未就绪" : `+${unreadyAgents.length} 未就绪`}
                      </button>
                    )}
                  </div>

                  {showUnreadyId === d.id && unreadyAgents.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                      {unreadyAgents.map((a) => {
                        const st = runtimeStatusOf(a);
                        return (
                          <span
                            key={a.id}
                            title={[a.detail, a.loginHint].filter(Boolean).join(" · ") || a.label}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 ${UNREADY_BADGE_STYLE[st]}`}
                          >
                            {a.label}（{BRIDGE_RUNTIME_STATUS_LABEL[st]}）
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {/* 按需展开：管理（并发上限 + 设备信息 + 解绑设备） */}
                  {manageOpenId === d.id && (
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs">
                      <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                        <label className="flex items-center gap-1.5">
                          并发上限
                          <select
                            aria-label={`${d.name} 并发上限`}
                            value={d.maxConcurrency}
                            onChange={(e) => void handleConcurrency(d.id, Number(e.target.value))}
                            className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                          >
                            {[1, 2, 3, 4].map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </select>
                        </label>
                        <span>
                          {d.hostname || "未上报主机"}
                          {d.platform ? ` · ${d.platform}` : ""}
                          {d.tokenLast4 ? ` · 尾号 ${d.tokenLast4}` : ""}
                        </span>
                      </div>
                      <ConfirmDelete
                        title={`解绑设备「${d.name}」？`}
                        action="解绑设备"
                        trigger={
                          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive">
                            解绑设备
                          </Button>
                        }
                        onConfirm={async () => {
                          await revokeDeviceFn({ data: { id: d.id } });
                          await qc.invalidateQueries({ queryKey: ["bridge-state"] });
                          toast.success(`已解绑「${d.name}」`);
                          return true;
                        }}
                      >
                        <p>会立刻作废该设备的接入凭据并中止其排队中的远程任务，任务与知识库保留。</p>
                      </ConfirmDelete>
                    </div>
                  )}

                  {/* 按需展开：测试唤醒 */}
                  {probeOpenId === d.id && (
                    <div className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label="选择测试 Agent"
                          value={probeAgent}
                          onChange={(e) => setProbeAgent(e.target.value)}
                          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                        >
                          {(d.agents.length
                            ? d.agents
                            : [{ id: "deepseek", label: "DeepSeek（自动化）", available: true, status: "available" as const, loginHint: "" }]
                          ).map((a) => (
                            <option key={a.id} value={a.id} disabled={!a.available}>
                              {a.label}
                              {!a.available ? `（${BRIDGE_RUNTIME_STATUS_LABEL[runtimeStatusOf(a)]}）` : ""}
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
                          className="h-8 min-w-44 flex-1 text-xs"
                        />
                        <Button type="button" size="sm" disabled={probing} onClick={() => void handleProbe(d)}>
                          <Play className="size-3.5" />
                          {probing ? "下发中…" : "立即唤醒"}
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* showBridge 为 true 但还没有设备时仍保留 device-bridge-card 锚点 */}
      {showBridge && devices.length === 0 && (
        <div className="sr-only" data-testid="device-bridge-card" />
      )}

      {/* 入站 MCP 已授权工具（仅 wechat 模式展示；local 模式免登录不占版面） */}
      {mode === "wechat" && (
        <div className="mt-4 border-t border-border/70 pt-3.5">
          <p className="text-xs font-medium text-muted-foreground">已授权的 MCP 工具</p>
          {!grants.length ? (
            <p className="mt-1.5 text-xs text-muted-foreground">还没有已授权的 MCP 工具。</p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {grants.map((g) => {
                const matchedDev = devices.find((d) =>
                  d.agents.some((a) => a.available && grantMatchesAgent(g.name, a)),
                );
                return (
                  <li
                    key={g.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-background/60 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{g.name}</span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">MCP</span>
                      {matchedDev && (
                        <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] text-success">
                          双向（{matchedDev.name}）
                        </span>
                      )}
                    </div>
                    <ConfirmDelete
                      title={`断开「${g.name}」？`}
                      action="断开"
                      trigger={
                        <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs">
                          断开
                        </Button>
                      }
                      onConfirm={async () => {
                        await revokeGrantFn({ data: { id: g.id } });
                        await qc.invalidateQueries({ queryKey: ["agent-grants"] });
                        toast.success(`已断开「${g.name}」`);
                        return true;
                      }}
                    >
                      <p>断开后该工具会立刻失去读写工作台的权限，之后可随时重新连回。</p>
                    </ConfirmDelete>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* 4. 连接 MCP 工具（全宽单列，保留所有 E2E 选择器） */}
      <div className="mt-4 space-y-2.5 border-t border-border/70 pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">连接 MCP 工具</span>
          <div className="flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs">
            <code className="min-w-0 truncate font-mono" data-testid="agent-url">
              {mcpUrl}
            </code>
            <button
              type="button"
              aria-label="复制 MCP 地址"
              onClick={() => void copy(mcpUrl, "mcp-url")}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              {copiedKey === "mcp-url" ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="选择连接工具">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === activeTool.id}
              onClick={() => setToolId(t.id)}
              className={`rounded-full px-3 py-1 text-xs transition-colors ${
                t.id === activeTool.id
                  ? "bg-primary text-primary-foreground"
                  : "border border-border bg-background text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="relative">
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-all rounded-xl bg-foreground p-3 pr-11 text-xs leading-relaxed text-background"
            data-testid="agent-command"
          >
            {mcpCommand}
          </pre>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="absolute right-1.5 top-1.5 h-7 w-7 p-0"
            aria-label="复制接入命令"
            onClick={() => void copy(mcpCommand, "mcp-cmd")}
          >
            {copiedKey === "mcp-cmd" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {activeTool.note}
            {mode !== "wechat" ? " 本机单人模式免登录直连。" : ""}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-[11px]"
              onClick={() => void copy(COLLAB_PROMPT, "collab-prompt")}
            >
              {copiedKey === "collab-prompt" ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copiedKey === "collab-prompt" ? "已复制" : "复制协作提示词"}
            </Button>
            <button
              type="button"
              onClick={() => setPromptOpen((v) => !v)}
              className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {promptOpen ? "收起" : "查看"}
            </button>
          </div>
        </div>

        {promptOpen && (
          <pre
            className="overflow-x-auto whitespace-pre-wrap rounded-xl bg-muted p-3 text-xs leading-relaxed text-foreground"
            data-testid="agent-collab-prompt"
          >
            {COLLAB_PROMPT}
          </pre>
        )}
      </div>

      {/* 5. 跨设备执行记录（进行中实时显示；已结束折叠为底栏 + 一键清空） */}
      {showBridge && (activeJobs.length > 0 || finishedJobs.length > 0) && (
        <div className="mt-4 space-y-2 border-t border-border/70 pt-3.5">
          {activeJobs.length > 0 && (
            <ul className="space-y-1.5">
              {activeJobs.map((j) => (
                <li key={j.id} className="rounded-xl border border-primary/25 bg-primary-soft/30 px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {j.deviceName} · {j.agentLabel || j.agentId}
                      {j.taskTitle ? ` — ${j.taskTitle}` : ""}
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] text-primary">
                        {j.status === "queued"
                          ? "排队中"
                          : j.deliveryMode === "mcp_async"
                            ? "可见会话执行中"
                            : "执行中"}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => void cancelJobFn({ data: { id: j.id } }).then(() => refetchBridge())}
                      >
                        <Square className="size-3" /> 中止
                      </Button>
                    </div>
                  </div>
                  {(j.queueReason || j.progress) && (
                    <p className="mt-1 text-muted-foreground">
                      {j.status === "queued" ? j.queueReason || j.progress : j.progress}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}

          {finishedJobs.length > 0 && (
            <div>
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <button
                  type="button"
                  onClick={() => setFinishedOpen((v) => !v)}
                  className="hover:text-foreground"
                >
                  {finishedOpen ? `收起最近执行记录（${finishedJobs.length}）` : `最近执行记录（${finishedJobs.length}）`}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void clearJobsFn().then(async (res) => {
                      await qc.invalidateQueries({ queryKey: ["bridge-state"] });
                      toast.success(res.removed > 0 ? `已清空 ${res.removed} 条历史记录` : "暂无可清空记录");
                    })
                  }
                  className="inline-flex items-center gap-1 hover:text-destructive"
                >
                  <Trash2 className="size-3" />
                  清空
                </button>
              </div>
              {finishedOpen && (
                <ul className="mt-2 space-y-1.5">
                  {finishedJobs.slice(0, 10).map((j) => (
                    <li key={j.id} className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          {j.deviceName} · {j.agentLabel || j.agentId}
                          {j.taskTitle ? ` — ${j.taskTitle}` : ""}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] ${
                            j.status === "done"
                              ? "bg-success/15 text-success"
                              : j.status === "failed"
                                ? "bg-destructive/15 text-destructive"
                                : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {j.status === "done" ? "已完成" : j.status === "failed" ? "失败" : "已中止"}
                        </span>
                      </div>
                      {(j.error || j.resultSummary) && (
                        <p className={`mt-1 whitespace-pre-wrap ${j.error ? "text-destructive" : "text-muted-foreground"}`}>
                          {j.error || j.resultSummary}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
