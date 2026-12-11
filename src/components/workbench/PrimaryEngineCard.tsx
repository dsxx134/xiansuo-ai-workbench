// 设置页「主 AI 引擎」选择条：支持内置 DeepSeek 与 Antigravity App 接管切换、设备/模型预选及防静默回退开关。
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { updatePrimaryEngineFn } from "@/lib/bridge.functions";
import {
  BRIDGE_CONN_STATUS_LABEL,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  type BridgeModelOption,
  type PrimaryEngineConfig,
  type PublicBridgeDevice,
} from "@/lib/device-bridge";
import { useWorkbench } from "@/lib/workbench-store";

const FALLBACK_AGY_MODELS: readonly BridgeModelOption[] = [
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { id: "pro", label: "Pro（深度）" },
];

export function PrimaryEngineCard({
  devices,
  primaryEngine,
  showBridge,
}: {
  devices: PublicBridgeDevice[];
  primaryEngine: PrimaryEngineConfig;
  showBridge: boolean;
}) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const saveEngineFn = useServerFn(updatePrimaryEngineFn);
  const [savingEngine, setSavingEngine] = useState(false);

  if (!showBridge || devices.length === 0) return null;

  const selectedEngineDevice =
    devices.find((d) => d.id === primaryEngine.deviceId) ??
    devices.find((d) => d.online && d.sidecarMode) ??
    devices.find((d) => d.online) ??
    devices[0] ??
    null;

  // 严格遵守 Antigravity 策略：过滤掉 hydrogen / flash 降级档位
  const reportedModels: BridgeModelOption[] = (
    selectedEngineDevice?.agents.find((a) => a.id === "agy-app")?.models ??
    selectedEngineDevice?.agents.find((a) => a.id === "agy")?.models ??
    []
  ).filter((m) => !/hydrogen|flash/i.test(m.id));

  const modelOptions: BridgeModelOption[] = (() => {
    const merged = [...reportedModels];
    for (const fb of FALLBACK_AGY_MODELS) {
      if (!merged.some((m) => m.id === fb.id)) merged.push(fb);
    }
    return merged;
  })();

  const agyCapableDevice =
    devices.find((d) => d.online && (d.sidecarMode || d.agents.some((a) => a.id === "agy-app"))) ??
    devices.find((d) => d.sidecarMode || d.agents.some((a) => a.id === "agy-app")) ??
    null;

  const applyPrimaryEngine = async (patch: Partial<PrimaryEngineConfig>) => {
    const nextMode = patch.mode ?? primaryEngine.mode;
    const nextDev = patch.deviceId ?? primaryEngine.deviceId ?? selectedEngineDevice?.id ?? "";
    const nextAgent = patch.agentId ?? primaryEngine.agentId ?? "agy-app";
    const nextModel = patch.model !== undefined ? patch.model : (primaryEngine.model || DEFAULT_PRIMARY_ENGINE_MODEL);
    const nextStrict = patch.strictNoFallback !== undefined ? patch.strictNoFallback : (primaryEngine.strictNoFallback ?? true);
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
          strictNoFallback: nextStrict,
        },
      });
      await Promise.all([qc.invalidateQueries({ queryKey: ["bridge-state"] }), wb.refresh()]);
      toast.success(
        nextMode === "device"
          ? `主 AI 引擎已切换为 Antigravity 接管（${nextModel || "Gemini 4 Neon XHigh"}${nextStrict ? " · 已锁防回退" : ""}）`
          : "已切回工作台内置 DeepSeek",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存主 AI 引擎失败");
    } finally {
      setSavingEngine(false);
    }
  };

  return (
    <>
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
            <label
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-primary/25 bg-primary-soft/60 px-2 py-1 text-[11px] font-medium text-primary"
              title="开启后，后端硬拦一切内置 DeepSeek 静默调用，桌面离线时只显式排队，绝不偷偷降级"
            >
              <input
                type="checkbox"
                data-testid="strict-no-fallback-toggle"
                disabled={savingEngine}
                checked={primaryEngine.strictNoFallback ?? true}
                onChange={(e) => void applyPrimaryEngine({ strictNoFallback: e.target.checked })}
                className="size-3.5 accent-primary"
              />
              禁止静默回退 DeepSeek
            </label>
          </div>
        )}
      </div>

      {primaryEngine.mode === "builtin" && agyCapableDevice && (
        <div
          data-testid="lock-antigravity-banner"
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/35 bg-primary-soft/70 px-3 py-2 text-xs"
        >
          <span className="text-foreground">
            检测到已接入 Antigravity 设备「<strong>{agyCapableDevice.name}</strong>」（{agyCapableDevice.online ? "在线" : "离线可排队"}），当前仍在使用内置 DeepSeek。
          </span>
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={savingEngine}
            onClick={() =>
              void applyPrimaryEngine({
                mode: "device",
                deviceId: agyCapableDevice.id,
                agentId: "agy-app",
                model: DEFAULT_PRIMARY_ENGINE_MODEL,
                strictNoFallback: true,
              })
            }
          >
            <ShieldCheck className="size-3.5" />
            一键锁定全站走 Antigravity · Gemini 4 Neon
          </Button>
        </div>
      )}
    </>
  );
}
