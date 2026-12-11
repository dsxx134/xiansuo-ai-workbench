// HiFox 风格输入框内嵌运行环境与模型选择器（单次/当前会话按需切换桌面设备 Agent、模型档位或内置 DeepSeek）。
import { useContext, useMemo, useState } from 'react';
import { Check, ChevronDown, Cpu, Sparkles } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { ChatRuntimeOverride } from '@/hooks/use-chat-transport';
import {
  BRIDGE_CONN_STATUS_LABEL,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  formatEngineModelLabel,
  isForbiddenBridgeModel,
  isPrimaryDeviceEngine,
  toPublicBridgeDevices,
  type BridgeAgent,
  type BridgeModelOption,
  type PrimaryEngineConfig,
  type PublicBridgeDevice,
} from '@/lib/device-bridge';
import { WorkbenchContext } from '@/lib/workbench-store';

export const ALLOWED_NEON_MODELS: readonly BridgeModelOption[] = [
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
] as const;

export function formatCompactModelLabel(model?: string | null): string {
  const m = (model ?? '').trim();
  if (!m) return 'Neon';
  if (/gemini-4-neon-xhigh/i.test(m)) return 'Neon XHigh';
  if (/gemini-4-neon-high/i.test(m)) return 'Neon High';
  if (/gemini-4-neon/i.test(m)) return 'Neon';
  return formatEngineModelLabel(m);
}

export function shortRuntimeAgentName(agentId?: string | null, fallbackLabel?: string | null): string {
  const id = (agentId ?? '').trim();
  if (id === 'agy-app' || id === 'agy') return 'Antigravity';
  if (id === 'claude') return 'Claude Code';
  if (id === 'codex') return 'Codex';
  if (id === 'hermes') return 'Hermes';
  if (id === 'deepseek') return 'DeepSeek CLI';
  return fallbackLabel?.trim() || id || 'Antigravity';
}

/** 汇总当前运行环境可选模型：始终包含 Neon 三档，并合并设备上报的合规模型（严格剔除 hydrogen / flash）。 */
export function collectAllowedRuntimeModels(discovered?: readonly BridgeModelOption[]): BridgeModelOption[] {
  const out: BridgeModelOption[] = [...ALLOWED_NEON_MODELS];
  const seen = new Set(out.map((m) => m.id.toLowerCase()));
  for (const item of discovered ?? []) {
    const id = item.id.trim();
    const label = item.label.trim() || formatEngineModelLabel(id);
    if (!id || isForbiddenBridgeModel(id) || isForbiddenBridgeModel(label)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, label });
  }
  return out;
}

function chatCapableAgentsForDevice(device: Pick<PublicBridgeDevice, 'agents' | 'online'>): BridgeAgent[] {
  const agents = (device.agents ?? []).filter((a) => a.kind === 'agent');
  if (agents.length === 0) {
    return [
      {
        id: 'agy-app',
        label: 'Antigravity App（可见会话）',
        kind: 'agent',
        available: device.online,
        detail: '',
        loginHint: '',
        version: '',
        supportsResume: true,
      },
    ];
  }
  return [...agents].sort((a, b) => {
    if (a.id === 'agy-app') return -1;
    if (b.id === 'agy-app') return 1;
    if (a.available !== b.available) return a.available ? -1 : 1;
    return 0;
  });
}

export interface ChatRuntimePickerProps {
  value?: ChatRuntimeOverride | null | undefined;
  onSelectRuntime?: ((next: ChatRuntimeOverride) => void) | undefined;
  devices?: readonly PublicBridgeDevice[] | undefined;
  primaryEngine?: PrimaryEngineConfig | undefined;
  disabled?: boolean | undefined;
}

export function ChatRuntimePicker({
  value,
  onSelectRuntime,
  devices,
  primaryEngine,
  disabled = false,
}: ChatRuntimePickerProps) {
  const wbCtx = useContext(WorkbenchContext);
  const [open, setOpen] = useState(false);

  const baseEngine: PrimaryEngineConfig =
    primaryEngine ?? wbCtx?.kb?.bridge?.primaryEngine ?? wbCtx?.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;

  const resolvedDevices = useMemo<PublicBridgeDevice[]>(() => {
    if (devices && devices.length > 0) return [...devices];
    const fromWb = wbCtx?.kb?.bridge?.devices;
    if (fromWb && fromWb.length > 0) return toPublicBridgeDevices(fromWb);
    if (isPrimaryDeviceEngine(baseEngine) && baseEngine.deviceId) {
      return [
        {
          id: baseEngine.deviceId,
          name: baseEngine.deviceName || baseEngine.deviceHostname || '桌面设备',
          role: 'dev',
          platform: '',
          hostname: baseEngine.deviceHostname || '',
          tags: [],
          agents: [
            {
              id: baseEngine.agentId || 'agy-app',
              label: shortRuntimeAgentName(baseEngine.agentId),
              kind: 'agent',
              available: true,
              detail: '',
              loginHint: '',
              version: '',
              supportsResume: true,
            },
          ],
          tokenLast4: '',
          installTokenExpiresAt: '',
          maxConcurrency: 1,
          maxLoadAvg: 0,
          minFreeMemMb: 0,
          defaultCwd: '',
          sidecarMode: true,
          recentDirs: [],
          sessionVersion: 1,
          createdAt: '',
          lastSeenAt: '',
          revokedAt: '',
          online: false,
          connectionStatus: 'offline',
        },
      ];
    }
    return [];
  }, [devices, wbCtx?.kb?.bridge?.devices, baseEngine]);

  const safeBaseModel =
    baseEngine.model && !isForbiddenBridgeModel(baseEngine.model)
      ? baseEngine.model
      : DEFAULT_PRIMARY_ENGINE_MODEL;

  const effective = useMemo<ChatRuntimeOverride>(() => {
    if (value) {
      if (value.mode === 'builtin') return { mode: 'builtin' };
      const rawModel = value.model || safeBaseModel;
      return {
        mode: 'device',
        deviceId: value.deviceId || baseEngine.deviceId || resolvedDevices[0]?.id || '',
        agentId: value.agentId || baseEngine.agentId || 'agy-app',
        model: isForbiddenBridgeModel(rawModel) ? DEFAULT_PRIMARY_ENGINE_MODEL : rawModel,
      };
    }
    if (isPrimaryDeviceEngine(baseEngine)) {
      return {
        mode: 'device',
        deviceId: baseEngine.deviceId || resolvedDevices[0]?.id || '',
        agentId: baseEngine.agentId || 'agy-app',
        model: safeBaseModel,
      };
    }
    return { mode: 'builtin' };
  }, [value, baseEngine, resolvedDevices, safeBaseModel]);

  const selectedDevice = useMemo(() => {
    if (effective.mode !== 'device') return null;
    return (
      resolvedDevices.find((d) => effective.deviceId && d.id === effective.deviceId) ??
      resolvedDevices.find(
        (d) => baseEngine.deviceHostname && d.hostname.toLowerCase() === baseEngine.deviceHostname.toLowerCase(),
      ) ??
      resolvedDevices[0] ??
      null
    );
  }, [effective, resolvedDevices, baseEngine.deviceHostname]);

  const selectedAgent = useMemo(() => {
    if (!selectedDevice) return null;
    const agents = chatCapableAgentsForDevice(selectedDevice);
    return agents.find((a) => a.id === effective.agentId) ?? agents[0] ?? null;
  }, [selectedDevice, effective.agentId]);

  const modelOptions = useMemo(
    () => collectAllowedRuntimeModels(selectedAgent?.models),
    [selectedAgent?.models],
  );

  const isDeviceMode = effective.mode === 'device';
  const deviceOnline = Boolean(selectedDevice?.online);
  const compactTriggerLabel = isDeviceMode
    ? `${shortRuntimeAgentName(effective.agentId, selectedAgent?.label)} · ${formatCompactModelLabel(effective.model)}`
    : '内置 DeepSeek';

  const triggerTitle = isDeviceMode
    ? `${shortRuntimeAgentName(effective.agentId, selectedAgent?.label)} · ${formatEngineModelLabel(effective.model)}${selectedDevice ? ` · ${selectedDevice.name}（${BRIDGE_CONN_STATUS_LABEL[selectedDevice.connectionStatus]}）` : ''}`
    : '使用工作台内置 DeepSeek 对话（仅本次）';

  const pickDeviceAgent = (dev: PublicBridgeDevice, agent: BridgeAgent) => {
    const nextModel =
      effective.model && !isForbiddenBridgeModel(effective.model)
        ? effective.model
        : safeBaseModel;
    onSelectRuntime?.({
      mode: 'device',
      deviceId: dev.id,
      agentId: agent.id,
      model: nextModel,
    });
    setOpen(false);
  };

  const pickModel = (modelId: string) => {
    if (isForbiddenBridgeModel(modelId)) return;
    onSelectRuntime?.({
      mode: 'device',
      deviceId: selectedDevice?.id || effective.deviceId || baseEngine.deviceId || '',
      agentId: selectedAgent?.id || effective.agentId || baseEngine.agentId || 'agy-app',
      model: modelId,
    });
    setOpen(false);
  };

  const pickBuiltin = () => {
    onSelectRuntime?.({ mode: 'builtin' });
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label="切换对话引擎与模型"
          title={triggerTitle}
          data-testid="chat-runtime-picker"
          data-runtime-mode={effective.mode}
          className="inline-flex h-7 max-w-[200px] items-center gap-1.5 rounded-lg border border-transparent px-2 text-xs text-muted-foreground transition-colors hover:border-border/80 hover:bg-muted/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        >
          {isDeviceMode ? (
            <span
              aria-hidden
              data-testid="chat-runtime-dot"
              className={`size-1.5 shrink-0 rounded-full ${deviceOnline ? 'bg-emerald-500' : 'bg-amber-500'}`}
            />
          ) : (
            <Sparkles className="size-3 shrink-0 text-primary" />
          )}
          <span className="min-w-0 truncate font-medium text-foreground/85">{compactTriggerLabel}</span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        className="w-72 p-1.5"
        data-testid="chat-runtime-popover"
      >
        <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">运行环境</div>
        <div className="space-y-0.5">
          {resolvedDevices.flatMap((dev) =>
            chatCapableAgentsForDevice(dev).map((agent) => {
              const active =
                isDeviceMode &&
                (selectedDevice?.id === dev.id || effective.deviceId === dev.id) &&
                (effective.agentId || 'agy-app') === agent.id;
              return (
                <button
                  key={`${dev.id}:${agent.id}`}
                  type="button"
                  onClick={() => pickDeviceAgent(dev, agent)}
                  data-testid={`runtime-option-${dev.id}-${agent.id}`}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted ${
                    active ? 'bg-muted/80 font-medium text-foreground' : 'text-foreground/90'
                  }`}
                >
                  <span
                    aria-hidden
                    className={`size-1.5 shrink-0 rounded-full ${dev.online ? 'bg-emerald-500' : 'bg-amber-500'}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{shortRuntimeAgentName(agent.id, agent.label)}</span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {dev.name} · {BRIDGE_CONN_STATUS_LABEL[dev.connectionStatus]}
                    </span>
                  </span>
                  {active && <Check className="size-3.5 shrink-0 text-primary" />}
                </button>
              );
            }),
          )}

          <button
            type="button"
            onClick={pickBuiltin}
            data-testid="runtime-option-builtin"
            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted ${
              !isDeviceMode ? 'bg-muted/80 font-medium text-foreground' : 'text-foreground/90'
            }`}
          >
            <Cpu className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate">内置 DeepSeek（仅本次）</span>
              <span className="block truncate text-[11px] text-muted-foreground">
                不经桌面设备，直接由内置模型回答
              </span>
            </span>
            {!isDeviceMode && <Check className="size-3.5 shrink-0 text-primary" />}
          </button>
        </div>

        {isDeviceMode && (
          <>
            <div className="my-1.5 border-t border-border/70" />
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">模型档位</div>
            <div className="max-h-44 space-y-0.5 overflow-y-auto">
              {modelOptions.map((m) => {
                const active = (effective.model || DEFAULT_PRIMARY_ENGINE_MODEL).toLowerCase() === m.id.toLowerCase();
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => pickModel(m.id)}
                    data-testid={`runtime-model-${m.id}`}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted ${
                      active ? 'bg-muted/80 font-medium text-foreground' : 'text-foreground/90'
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">{m.label}</span>
                    {active && <Check className="size-3.5 shrink-0 text-primary" />}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
