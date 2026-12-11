import { ArrowDown, ArrowUp, Bot, Check, ChevronDown, ChevronRight, FileOutput, GitBranch, Hand, HelpCircle, Inbox, ListChecks, Pencil, ShieldAlert, Target, Trash2, UserCheck, Wrench } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { OUTPUT_KINDS, stepSchema, type StepFanOut, type StepToolBinding, type WorkflowStep } from "@/lib/workbench-engine";
import { STEP_TOOL_CATALOG } from "@/lib/connectors/connector";
import { CategoryPicker } from "./CategoryPicker";
import { StepSkillsField } from "./StepSkillsField";
import { useBridgeState } from "@/hooks/use-bridge-state";
import { BRIDGE_AGENT_PRESETS, BRIDGE_CWD_MODES, BRIDGE_CWD_MODE_LABEL, BRIDGE_ROLE_LABEL, BRIDGE_RUNTIME_STATUS_LABEL, executorLabel, isDeviceExecutor, runtimeStatusOf, type BridgeAgent, type BridgeCwdMode } from "@/lib/device-bridge";
import { skillRefKey } from "@/lib/skills";
import { stepSkillsOf } from "@/lib/sop-skill";
import { useWorkbench } from "@/lib/workbench-store";

const RISKY = ["publish", "contact", "spend"];
const KIND_TEXT: Record<WorkflowStep["kind"], string> = { work: "AI 来做", publish: "对外发布（只能你确认）", contact: "联系客户（只能你确认）", spend: "花钱（只能你确认）" };
const RISK_SHORT: Record<string, string> = { publish: "对外发布", contact: "联系客户", spend: "花钱" };
const NEEDS = [["business", "我的业务"], ["client", "客户资料"], ["knowledge", "知识库文件"]] as const;

function parseAcceptanceLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 8);
}

interface Props {
  step: WorkflowStep;
  idx: number;
  total: number;
  editing: boolean;
  onToggleEdit: (open: boolean) => void;
  onPatch: (id: string, change: Partial<WorkflowStep>) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
  onSelect: (next: number) => void;
}

export function SopStepStage({ step, idx, total, editing, onToggleEdit, onPatch, onMove, onRemove, onSelect }: Props) {
  const wb = useWorkbench();
  const [moreOpen, setMoreOpen] = useState(false);
  const [toolChoice, setToolChoice] = useState(`${STEP_TOOL_CATALOG[0]?.connectorId ?? "dedao"}:${STEP_TOOL_CATALOG[0]?.actionId ?? "sprout_archive"}`);
  const [toolTiming, setToolTiming] = useState<"before_step" | "on_demand">("before_step");
  const [toolHint, setToolHint] = useState("");
  const propAcceptanceKey = (step.acceptance ?? []).join("\n");
  const [prevAcceptanceSync, setPrevAcceptanceSync] = useState({ id: step.id, propKey: propAcceptanceKey });
  const [acceptanceDraft, setAcceptanceDraft] = useState(propAcceptanceKey);
  if (prevAcceptanceSync.id !== step.id || prevAcceptanceSync.propKey !== propAcceptanceKey) {
    setPrevAcceptanceSync({ id: step.id, propKey: propAcceptanceKey });
    if (prevAcceptanceSync.id !== step.id || parseAcceptanceLines(acceptanceDraft).join("\n") !== propAcceptanceKey) {
      setAcceptanceDraft(propAcceptanceKey);
    }
  }
  const risky = RISKY.includes(step.kind);
  const executionStyle = step.executionStyle === "strict_checklist" ? "strict_checklist" : "goal_loop";
  const { data: bridgeData } = useBridgeState(false, wb.userId);
  const bridgeDevices = bridgeData?.devices ?? [];
  const execIsDevice = !risky && isDeviceExecutor(step.executor);
  const pickedDevice = execIsDevice ? bridgeDevices.find((d) => d.id === step.executor?.deviceId) : bridgeDevices[0];
  const agentOptionsFor = (deviceId: string): BridgeAgent[] => {
    const dev = bridgeDevices.find((d) => d.id === deviceId);
    const merged: BridgeAgent[] = [...(dev?.agents ?? [])];
    for (const p of BRIDGE_AGENT_PRESETS) {
      if (!merged.some((x) => x.id === p.id)) {
        merged.push({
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
    return merged;
  };
  const setDeviceExec = (deviceId: string, agentId?: string, cwd?: string, cwdMode?: BridgeCwdMode) => {
    if (!deviceId) {
      onPatch(step.id, { executor: null });
      return;
    }
    const dev = bridgeDevices.find((d) => d.id === deviceId);
    const opts = agentOptionsFor(deviceId);
    const chosenId = agentId || step.executor?.agentId || opts.find((a) => a.available)?.id || opts[0]?.id || "deepseek";
    const chosen = opts.find((a) => a.id === chosenId);
    onPatch(step.id, {
      executor: {
        mode: "device",
        deviceId,
        deviceName: dev?.name || step.executor?.deviceName || "指定设备",
        agentId: chosenId,
        agentLabel: chosen?.label || step.executor?.agentLabel || chosenId,
        cwd: (cwd ?? step.executor?.cwd ?? "").slice(0, 300),
        cwdMode: cwdMode ?? step.executor?.cwdMode ?? "direct",
      },
    });
  };
  const boundSkills = stepSkillsOf(step);
  const fanOut: StepFanOut | null = step.fanOut?.enabled ? step.fanOut : null;
  const patchFanOut = (patch: Partial<StepFanOut> | null) => {
    if (!patch) { onPatch(step.id, { fanOut: null }); return; }
    const base: StepFanOut = fanOut ?? {
      enabled: true,
      targetMode: "sop",
      targetPlaybookId: wb.playbooks[0]?.id ?? null,
      targetPlaybookTitle: wb.playbooks[0]?.title ?? "",
      targetSkills: [],
      inheritProject: true,
      inheritPriority: true,
      extractSchedule: true,
    };
    onPatch(step.id, { fanOut: { ...base, ...patch } });
  };

  const toggleNeed = (key: (typeof NEEDS)[number][0]) => {
    const on = step.needs.includes(key);
    onPatch(step.id, { needs: on ? step.needs.filter((x) => x !== key) : [...step.needs, key] });
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col @container/step">
      <div className="flex-1 px-5 py-5 md:px-8 md:py-6">
        <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-4">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary">{idx + 1}</span>
            {editing ? (
              <Input aria-label={`第 ${idx + 1} 步名称`} value={step.title} maxLength={120} onChange={(e) => onPatch(step.id, { title: e.target.value })} placeholder="输入这一步的名称" className="h-9 min-w-0 flex-1 text-sm font-semibold" />
            ) : (
              <div className="min-w-0 flex-1">
                <h3 className="text-lg font-semibold leading-snug text-foreground">{step.title.trim() || "未命名步骤"}</h3>
                {risky && <p className="mt-0.5 flex items-center gap-1 text-xs text-attention-foreground"><ShieldAlert className="size-3.5 shrink-0" />{RISK_SHORT[step.kind] ?? step.kind}，只能你本人确认</p>}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button type="button" size="sm" variant={editing ? "secondary" : "ghost"} className="h-7 gap-1 px-2 text-xs" onClick={() => onToggleEdit(!editing)}>
              {editing ? <><Check className="size-3.5" />完成编辑</> : <><Pencil className="size-3.5" />微调</>}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="size-6 p-0 text-muted-foreground" disabled={idx === 0} onClick={() => onMove(-1)} aria-label="上移" title="上移一步"><ArrowUp className="size-3.5" /></Button>
            <Button type="button" size="sm" variant="ghost" className="size-6 p-0 text-muted-foreground" disabled={idx === total - 1} onClick={() => onMove(1)} aria-label="下移" title="下移一步"><ArrowDown className="size-3.5" /></Button>
            <Button type="button" size="sm" variant="ghost" className="size-6 p-0 text-muted-foreground hover:text-destructive" disabled={total <= 1} onClick={onRemove} aria-label="移除" title="移除这一步"><Trash2 className="size-3.5" /></Button>
          </div>
        </div>

        {editing ? (
          <div className="divide-y divide-border/70" data-testid="step-edit-form">
            <div className="space-y-2.5 py-4">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground"><Inbox className="size-3.5 text-primary" />输入 · 用到什么</p>
              <div className="flex flex-wrap gap-1.5">
                {NEEDS.map(([k, label]) => {
                  const on = step.needs.includes(k);
                  return <button key={k} type="button" disabled={risky} aria-pressed={on} onClick={() => toggleNeed(k)} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}>{label}</button>;
                })}
              </div>
              <label className="block text-xs text-muted-foreground">
                开始前要你补充什么（留空 = AI 直接做）
                <Input className="mt-1 h-8 bg-background text-xs text-foreground" aria-label={`第 ${idx + 1} 步开始前要补充`} value={step.ask} maxLength={500} disabled={risky} onChange={(e) => onPatch(step.id, { ask: e.target.value })} placeholder="例如：这次主推哪个产品" />
              </label>
            </div>

            <div className="space-y-3 py-4">
              {!risky && (
                <label className="block text-xs font-medium text-muted-foreground">
                  这一步的终态目标（可选）
                  <Input
                    className="mt-1 h-8 bg-background text-xs text-foreground"
                    aria-label={`第 ${idx + 1} 步终态目标`}
                    data-testid="sop-step-goal-input"
                    value={step.goal ?? ""}
                    maxLength={400}
                    onChange={(e) => onPatch(step.id, { goal: e.target.value ? e.target.value : undefined })}
                    placeholder="用 1 句话写清这一步要交付什么可用结果，留空则按步骤说明理解"
                  />
                </label>
              )}
              <label className="block text-xs font-medium text-muted-foreground">
                {risky ? "处理 · 这一步具体做什么、交出什么（人工确认要求）" : "处理 · 具体做法与参考路径（可选）"}
                <Textarea className="mt-1.5 min-h-32 bg-background text-sm leading-relaxed text-foreground" aria-label={`第 ${idx + 1} 步要求`} value={step.detail} maxLength={2000} onChange={(e) => onPatch(step.id, { detail: e.target.value })} placeholder="写得越具体，AI 每次做得越一致。" />
              </label>
              {!risky && (
                <label className="block text-xs font-medium text-muted-foreground">
                  交付前验收标准（每行 1 条，AI 交稿前先自检）
                  <Textarea
                    className="mt-1.5 min-h-20 bg-background text-xs leading-relaxed text-foreground"
                    aria-label={`第 ${idx + 1} 步交付前验收标准`}
                    data-testid="sop-step-acceptance-input"
                    value={acceptanceDraft}
                    maxLength={1800}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setAcceptanceDraft(raw);
                      const parsed = parseAcceptanceLines(raw);
                      onPatch(step.id, { acceptance: parsed.length ? parsed : undefined });
                    }}
                    placeholder={"例如：\n首行直出可用成稿，不堆砌开场套话\n涉及价格与时间必须有知识库依据"}
                  />
                </label>
              )}
              {!risky && (
                <div className="space-y-1.5 text-xs text-muted-foreground" data-testid="sop-step-execution-style">
                  <span className="block font-medium text-muted-foreground">执行方式</span>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2" role="group" aria-label={`第 ${idx + 1} 步执行方式`}>
                    <button
                      type="button"
                      aria-pressed={executionStyle === "goal_loop"}
                      data-testid="execution-style-goal-loop"
                      onClick={() => onPatch(step.id, { executionStyle: "goal_loop" })}
                      className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        executionStyle === "goal_loop"
                          ? "border-primary bg-primary-soft/60 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <span className="block text-xs font-medium">目标自主循环（推荐）</span>
                      <span className="mt-0.5 block text-[11px] text-muted-foreground">步骤仅供参考，遇阻可绕路</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={executionStyle === "strict_checklist"}
                      data-testid="execution-style-strict-checklist"
                      onClick={() => onPatch(step.id, { executionStyle: "strict_checklist" })}
                      className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        executionStyle === "strict_checklist"
                          ? "border-primary bg-primary-soft/60 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <span className="block text-xs font-medium">严格清单核对</span>
                      <span className="mt-0.5 block text-[11px] text-muted-foreground">仅财务/合规逐条核验</span>
                    </button>
                  </div>
                </div>
              )}
              {!risky && (
                <StepSkillsField
                  testId="sop-step-skills-editor"
                  label="引用 Skill（可绑定多个，只读其说明）"
                  ariaLabel={`第 ${idx + 1} 步引用 Skill`}
                  value={boundSkills.map(skillRefKey)}
                  selectedRefs={boundSkills}
                  onChange={() => undefined}
                  onRefsChange={(refs) => onPatch(step.id, { skill: refs[0] ?? null, skills: refs })}
                />
              )}
              {!risky && (bridgeDevices.length > 0 || execIsDevice) && (
                <div className="space-y-2 border-t border-dashed border-border/80 pt-2.5 text-xs text-muted-foreground">
                  <span className="block font-medium text-foreground">执行设备与 Agent</span>
                  <div className="flex flex-wrap gap-2">
                    <select
                      aria-label={`第 ${idx + 1} 步执行设备`}
                      value={execIsDevice ? (step.executor?.deviceId ?? "") : ""}
                      onChange={(e) => setDeviceExec(e.target.value)}
                      className="h-8 min-w-40 rounded-md border border-input bg-card px-2 text-xs text-foreground"
                    >
                      <option value="">工作台内置 AI（默认）</option>
                      {execIsDevice && !pickedDevice && (
                        <option value={step.executor!.deviceId}>{step.executor!.deviceName || "已解绑设备"}（未找到）</option>
                      )}
                      {bridgeDevices.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}（{BRIDGE_ROLE_LABEL[d.role]} · {d.online ? "在线" : "离线"}）
                        </option>
                      ))}
                    </select>
                    {execIsDevice && (
                      <select
                        aria-label={`第 ${idx + 1} 步目标 Agent`}
                        value={step.executor?.agentId ?? ""}
                        onChange={(e) => setDeviceExec(step.executor!.deviceId, e.target.value)}
                        className="h-8 min-w-44 rounded-md border border-input bg-card px-2 text-xs text-foreground"
                      >
                        {agentOptionsFor(step.executor!.deviceId).map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.label}{a.available ? "" : `（${BRIDGE_RUNTIME_STATUS_LABEL[runtimeStatusOf(a)]}）`}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {execIsDevice && (
                    <div className="flex flex-wrap gap-2">
                      <Input
                        aria-label={`第 ${idx + 1} 步工作目录`}
                        value={step.executor?.cwd ?? ""}
                        maxLength={300}
                        onChange={(e) => setDeviceExec(step.executor!.deviceId, step.executor!.agentId, e.target.value)}
                        placeholder="设备工作目录 cwd（可选，留空用设备默认目录）"
                        className="h-8 min-w-44 flex-1 bg-card text-xs text-foreground"
                      />
                      <select
                        aria-label={`第 ${idx + 1} 步目录模式`}
                        value={step.executor?.cwdMode ?? "direct"}
                        onChange={(e) => setDeviceExec(step.executor!.deviceId, step.executor!.agentId, step.executor?.cwd, e.target.value as BridgeCwdMode)}
                        className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground"
                      >
                        {BRIDGE_CWD_MODES.map((m) => (
                          <option key={m} value={m}>{BRIDGE_CWD_MODE_LABEL[m]}</option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
              {!risky && (
                <div className="space-y-2 border-t border-dashed border-border/80 pt-2.5 text-xs text-muted-foreground" data-testid="sop-step-tools">
                  <span className="block font-medium text-foreground">产前外部工具（只读检索）</span>
                  {(step.tools ?? []).length > 0 && (
                    <ul className="space-y-1">
                      {(step.tools ?? []).map((tb, ti) => {
                        const meta = STEP_TOOL_CATALOG.find((c) => c.connectorId === tb.connectorId && c.actionId === tb.actionId);
                        return (
                          <li key={`${tb.connectorId}:${tb.actionId}:${ti}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-card px-2 py-1 text-foreground">
                            <span className="min-w-0 flex-1 truncate">
                              {meta?.title ?? `${tb.connectorId}:${tb.actionId}`}
                              <span className="ml-1.5 text-[11px] text-muted-foreground">
                                · {tb.timing === "on_demand" ? "外部 Agent 按需调用" : "步骤前自动读取"}
                                {tb.inputHint ? ` · ${tb.inputHint}` : ""}
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={() => onPatch(step.id, { tools: (step.tools ?? []).filter((_, j) => j !== ti) })}
                              className="text-[11px] text-muted-foreground hover:text-destructive"
                            >
                              移除
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {(step.tools ?? []).length < 6 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        aria-label={`第 ${idx + 1} 步添加外部工具`}
                        value={toolChoice}
                        onChange={(e) => setToolChoice(e.target.value)}
                        className="h-8 max-w-56 rounded-md border border-input bg-card px-2 text-xs text-foreground"
                      >
                        {STEP_TOOL_CATALOG.map((o) => (
                          <option key={`${o.connectorId}:${o.actionId}`} value={`${o.connectorId}:${o.actionId}`}>{o.title}</option>
                        ))}
                      </select>
                      <select
                        aria-label={`第 ${idx + 1} 步工具触发时机`}
                        value={toolTiming}
                        onChange={(e) => setToolTiming(e.target.value === "on_demand" ? "on_demand" : "before_step")}
                        className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground"
                      >
                        <option value="before_step">步骤前自动读取</option>
                        <option value="on_demand">外部 Agent 按需调用</option>
                      </select>
                      <Input
                        aria-label={`第 ${idx + 1} 步工具检索意图`}
                        value={toolHint}
                        maxLength={300}
                        onChange={(e) => setToolHint(e.target.value)}
                        placeholder="检索关键词或意图提示（可选）"
                        className="h-8 min-w-40 flex-1 bg-card text-xs text-foreground"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 px-2.5 text-xs"
                        onClick={() => {
                          const [connectorId, actionId] = toolChoice.split(":");
                          if (!connectorId || !actionId) return;
                          const nextTool: StepToolBinding = { connectorId, actionId, timing: toolTiming, inputHint: toolHint.trim() };
                          onPatch(step.id, { tools: [...(step.tools ?? []), nextTool].slice(0, 6) });
                          setToolHint("");
                        }}
                      >
                        添加工具
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-2.5 py-4">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground"><FileOutput className="size-3.5 text-primary" />输出 · 交出什么、存到哪</p>
              {risky ? (
                <p className="text-xs text-attention-foreground">这类步骤产出的是你的确认决定，不会自动对外执行。</p>
              ) : (
                <>
                  <div className="flex gap-1.5">
                    <Input aria-label={`第 ${idx + 1} 步产出物名称`} value={step.outputName} maxLength={120} onChange={(e) => onPatch(step.id, { outputName: e.target.value })} placeholder="产出物叫什么，如：获客卡点分析" className="h-8 min-w-0 flex-1 bg-card text-xs" />
                    <select aria-label={`第 ${idx + 1} 步成果类型`} value={step.output} onChange={(e) => onPatch(step.id, { output: stepSchema.shape.output.parse(e.target.value) })} className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground">
                      {OUTPUT_KINDS.map((k) => <option key={k}>{k}</option>)}
                    </select>
                  </div>
                  <CategoryPicker value={step.outputPath} onPick={(path) => onPatch(step.id, { outputPath: path })} />
                  <div className="border-t border-dashed border-border/80 pt-2.5 space-y-2" data-testid="sop-step-fanout-editor">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                      <input
                        type="checkbox"
                        checked={!!fanOut}
                        onChange={(e) => patchFanOut(e.target.checked ? { enabled: true } : null)}
                        className="size-3.5 accent-primary"
                      />
                      <GitBranch className="size-3.5 text-primary" />本步确认后按产出卡片派发为子任务（L1 → L2）
                    </label>
                    {fanOut && (
                      <div className="space-y-2 rounded-lg border border-primary/20 bg-card p-2.5 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-muted-foreground">下游执行方式</span>
                          <select
                            aria-label="扇出下游方式"
                            value={fanOut.targetMode}
                            onChange={(e) => patchFanOut({ targetMode: e.target.value === "skill" ? "skill" : "sop" })}
                            className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                          >
                            <option value="sop">走下游业务 SOP（多步闭环）</option>
                            <option value="skill">直接按 Skill 执行（单点交付）</option>
                          </select>
                          {fanOut.targetMode === "sop" ? (
                            <select
                              aria-label="扇出下游业务 SOP"
                              value={fanOut.targetPlaybookId ?? ""}
                              onChange={(e) => {
                                const hit = wb.playbooks.find((p) => p.id === e.target.value);
                                patchFanOut({ targetPlaybookId: hit?.id ?? null, targetPlaybookTitle: hit?.title ?? "" });
                              }}
                              className="h-7 min-w-44 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                            >
                              <option value="">不预指定（派发后由 AI 匹配）</option>
                              {wb.playbooks.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                            </select>
                          ) : (
                            <div className="min-w-44 flex-1">
                              <StepSkillsField
                                compact
                                ariaLabel="添加扇出目标 Skill"
                                selectPlaceholder="+ 选择下游挂载 Skill…"
                                value={fanOut.targetSkills.map(skillRefKey)}
                                selectedRefs={fanOut.targetSkills}
                                onChange={() => undefined}
                                onRefsChange={(refs) => patchFanOut({ targetSkills: refs })}
                              />
                            </div>
                          )}
                        </div>
                        <label className="flex cursor-pointer items-center gap-2 text-[11px] text-muted-foreground">
                          <input type="checkbox" checked={fanOut.extractSchedule} onChange={(e) => patchFanOut({ extractSchedule: e.target.checked })} className="size-3 accent-primary" />
                          自动从卡片标题或「建议发布日期」字段提取 L2 排期
                        </label>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="py-3">
              <button type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)} className="flex w-full items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground">
                {moreOpen ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
                <span className="font-medium text-foreground">更多设置</span>
                <span className="truncate text-[11px]">谁来做（{KIND_TEXT[step.kind]}）</span>
              </button>
              {moreOpen && (
                <div className="pt-2.5 text-xs">
                  <label className="block text-muted-foreground">谁来做
                    <select aria-label={`第 ${idx + 1} 步谁来做`} value={step.kind} onChange={(e) => onPatch(step.id, { kind: stepSchema.shape.kind.parse(e.target.value) })} className="mt-1 block h-8 w-full max-w-xs rounded-md border border-input bg-background px-2 text-xs text-foreground">
                      {Object.entries(KIND_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                  </label>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-border/70" data-testid="step-io">
            <section className="py-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"><Inbox className="size-3.5 text-primary" />输入 · 用到的资料</p>
                <div className="flex flex-wrap gap-1.5">
                  {idx > 0 && <span className="rounded-full bg-muted/70 px-2.5 py-0.5 text-xs text-muted-foreground">前面确认过的成果</span>}
                  {NEEDS.map(([k, label]) => {
                    const on = step.needs.includes(k);
                    return <button key={k} type="button" disabled={risky} aria-pressed={on} onClick={() => toggleNeed(k)} className={`rounded-full px-2.5 py-0.5 text-xs transition-colors ${on ? "bg-primary-soft font-medium text-primary" : "bg-muted/55 text-muted-foreground hover:bg-muted hover:text-foreground"}`}>{label}</button>;
                  })}
                </div>
              </div>
              {step.ask.trim() ? (
                <p className="mt-3 flex gap-2 border-l-2 border-attention bg-attention-soft/55 px-3 py-2 text-xs leading-relaxed text-attention-foreground"><Hand className="mt-0.5 size-3.5 shrink-0" /><span>开始前你要补充：{step.ask}</span></p>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground/80">{!step.needs.length && idx === 0 ? "只用你交代的话 · AI 直接开工" : "开始前无需额外补充"}</p>
              )}
            </section>

            <section className="py-5">
              <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-primary">{risky ? <ShieldAlert className="size-3.5 text-attention" /> : <Bot className="size-3.5" />}处理 · {risky ? "人工决策" : "AI 执行与 Skill"}</p>
                <button type="button" onClick={() => onToggleEdit(true)} className="shrink-0 text-xs text-muted-foreground hover:text-primary">改做法</button>
              </div>
              {!risky && step.goal?.trim() && (
                <p className="mt-2.5 flex items-start gap-1.5 text-xs leading-relaxed text-foreground" data-testid="step-view-goal">
                  <Target className="mt-0.5 size-3.5 shrink-0 text-primary" />
                  <span><span className="font-medium text-muted-foreground">目标：</span>{step.goal.trim()}</span>
                </p>
              )}
              <p className="mt-2.5 whitespace-pre-line text-sm leading-7 text-foreground/95">
                {step.detail.trim() || <span className="text-muted-foreground">还没写具体做法，点右上角「微调」补充。</span>}
              </p>
              {!risky && (step.acceptance?.length ?? 0) > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5" data-testid="step-view-acceptance">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                    <ListChecks className="size-3 shrink-0 text-primary/70" />
                    验收标准：
                  </span>
                  {step.acceptance!.map((item, ai) => (
                    <span key={`${ai}-${item}`} className="rounded-full bg-muted/70 px-2.5 py-0.5 text-[11px] text-foreground/90">
                      · {item}
                    </span>
                  ))}
                </div>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/70 px-2 py-1 text-[11px] font-medium text-foreground/85">
                  <Wrench className="size-3 shrink-0 text-primary/70" />
                  {risky ? "人工拍板门控" : execIsDevice ? `远程执行：${executorLabel(step.executor)}` : "工作台内置 AI"}
                </span>
                {!risky && step.executionStyle === "strict_checklist" && (
                  <span data-testid="step-view-strict-badge" className="inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-200">
                    严格清单核对
                  </span>
                )}
                {!risky && (step.tools ?? []).length > 0 && (
                  <span className="rounded-md bg-muted/70 px-2 py-1 text-[11px] font-medium text-foreground/85">已绑工具 {(step.tools ?? []).length} 项</span>
                )}
              </div>
              {!risky && (
                <div className="mt-3">
                  <StepSkillsField
                    compact
                    readOnly={risky}
                    ariaLabel="当前步骤添加 Skill"
                    value={boundSkills.map(skillRefKey)}
                    selectedRefs={boundSkills}
                    onChange={() => undefined}
                    onRefsChange={(refs) => onPatch(step.id, { skill: refs[0] ?? null, skills: refs })}
                  />
                </div>
              )}
            </section>

            <section className="py-4">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"><FileOutput className="size-3.5 text-primary" />输出 · 交出与归档</p>
                {risky ? (
                  <p className="text-xs text-attention-foreground">产出你的确认决定，绝不绕过本人自动执行。</p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                    {step.outputName.trim() ? <span className="leading-snug">{step.outputName}</span> : <button type="button" onClick={() => onToggleEdit(true)} className="text-left text-xs font-normal text-attention-foreground hover:underline">还没起名字，点“微调”填一个</button>}
                    <span className="rounded bg-muted/70 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">{step.output}</span>
                    <CategoryPicker value={step.outputPath} onPick={(path) => onPatch(step.id, { outputPath: path })} />
                  </div>
                )}
              </div>
              {!risky && fanOut && (
                <p className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs text-primary">
                  <GitBranch className="size-3.5 shrink-0" />
                  <span>
                    本步确认后可派发 L2 子任务 → {fanOut.targetMode === "skill"
                      ? `直接按 Skill（${fanOut.targetSkills.map((s) => s.name).join(" + ") || "待选"}）`
                      : `下游 SOP「${fanOut.targetPlaybookTitle || wb.playbooks.find((p) => p.id === fanOut.targetPlaybookId)?.title || "自动匹配"}」`}
                  </span>
                </p>
              )}
            </section>
          </div>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border/70 pt-4">
          {risky ? (
            <p className="flex items-center gap-1.5 text-xs text-attention-foreground"><ShieldAlert className="size-3.5" />涉及{RISK_SHORT[step.kind] ?? step.kind}，做完必须停下来等你本人确认</p>
          ) : (
            <>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
                <input type="checkbox" aria-label={`第 ${idx + 1} 步做完停下确认`} checked={step.requiresConfirmation} onChange={(e) => onPatch(step.id, { requiresConfirmation: e.target.checked })} className="size-3.5 accent-primary" />
                <UserCheck className="size-3.5" />做完停下来，等我确认或微调后再往下
              </label>
              {!step.requiresConfirmation && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
                  <input type="checkbox" aria-label={`第 ${idx + 1} 步有疑问必须当场停`} checked={step.pauseOnQuestion} onChange={(e) => onPatch(step.id, { pauseOnQuestion: e.target.checked })} className="size-3.5 accent-primary" />
                  <HelpCircle className="size-3.5" />这一步有疑问必须当场停
                </label>
              )}
            </>
          )}
        </div>
      </div>

      <footer className="mt-auto flex items-center justify-between border-t border-border/70 bg-muted/20 px-4 py-2.5 pr-44 text-xs text-muted-foreground md:px-5 md:pr-48">
        <span>第 {idx + 1} / {total} 步</span>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={idx === 0} onClick={() => onSelect(idx - 1)}>上一步</Button>
          <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={idx === total - 1} onClick={() => onSelect(idx + 1)}>下一步</Button>
        </div>
      </footer>
    </div>
  );
}