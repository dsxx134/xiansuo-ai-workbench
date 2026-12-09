import { ArrowDown, ArrowUp, Bot, Check, ChevronDown, ChevronRight, FileOutput, GitBranch, Hand, HelpCircle, Inbox, Pencil, ShieldAlert, Trash2, UserCheck, Wrench, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { OUTPUT_KINDS, stepSchema, type StepFanOut, type StepToolBinding, type WorkflowStep } from "@/lib/workbench-engine";
import { STEP_TOOL_CATALOG } from "@/lib/connectors/connector";
import { CategoryPicker } from "./CategoryPicker";
import { useLocalSkills } from "./LocalSkillsCard";
import { useSavedSkills } from "./SkillsBoard";
import { useBridgeState } from "./DeviceBridgeCard";
import { BRIDGE_AGENT_PRESETS, BRIDGE_CWD_MODES, BRIDGE_CWD_MODE_LABEL, BRIDGE_ROLE_LABEL, BRIDGE_RUNTIME_STATUS_LABEL, executorLabel, isDeviceExecutor, runtimeStatusOf, type BridgeAgent, type BridgeCwdMode } from "@/lib/device-bridge";
import { skillRefKey, type SkillRef } from "@/lib/skills";
import { stepSkillsOf } from "@/lib/sop-skill";
import { useWorkbench } from "@/lib/workbench-store";

const RISKY = ["publish", "contact", "spend"];
const KIND_TEXT: Record<WorkflowStep["kind"], string> = { work: "AI 来做", publish: "对外发布（只能你确认）", contact: "联系客户（只能你确认）", spend: "花钱（只能你确认）" };
const RISK_SHORT: Record<string, string> = { publish: "对外发布", contact: "联系客户", spend: "花钱" };
const NEEDS = [["business", "我的业务"], ["client", "客户资料"], ["knowledge", "知识库文件"]] as const;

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
  const risky = RISKY.includes(step.kind);
  const { data: skillData } = useLocalSkills();
  const { data: savedSkills } = useSavedSkills();
  const { data: bridgeData } = useBridgeState(false);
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
  const skillOptions: { key: string; ref: SkillRef; title: string }[] = [
    ...(savedSkills ?? []).map((k) => { const ref = { id: k.id, name: k.name }; return { key: skillRefKey(ref), ref, title: k.name }; }),
    ...(skillData?.dirs ?? []).flatMap((d) => d.skills.map((k) => { const ref = { dir: d.dir, name: k.name }; return { key: skillRefKey(ref), ref, title: `${k.title}（电脑文件夹）` }; })),
  ];
  const boundSkills = stepSkillsOf(step);
  const addStepSkill = (key: string) => {
    const o = skillOptions.find((x) => x.key === key);
    if (!o) return;
    const next = stepSkillsOf({ skills: [...boundSkills, o.ref] }).slice(0, 6);
    onPatch(step.id, { skill: next[0] ?? null, skills: next });
  };
  const removeStepSkill = (key: string) => {
    const next = boundSkills.filter((r) => skillRefKey(r) !== key);
    onPatch(step.id, { skill: next[0] ?? null, skills: next });
  };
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
      <div className="flex-1 p-4 md:p-5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary">{idx + 1}</span>
            {editing ? (
              <Input aria-label={`第 ${idx + 1} 步名称`} value={step.title} maxLength={120} onChange={(e) => onPatch(step.id, { title: e.target.value })} placeholder="输入这一步的名称" className="h-9 min-w-0 flex-1 text-sm font-semibold" />
            ) : (
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-semibold leading-snug text-foreground">{step.title.trim() || "未命名步骤"}</h3>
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
          <div className="mt-4 space-y-2.5" data-testid="step-edit-form">
            <div className="rounded-xl bg-muted/55 p-3 space-y-2.5">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground"><Inbox className="size-3.5 text-primary" />输入 · 用到什么</p>
              <div className="flex flex-wrap gap-1.5">
                {NEEDS.map(([k, label]) => {
                  const on = step.needs.includes(k);
                  return <button key={k} type="button" disabled={risky} aria-pressed={on} onClick={() => toggleNeed(k)} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}>{label}</button>;
                })}
              </div>
              <label className="block text-xs text-muted-foreground">
                开始前要你补充什么（留空 = AI 直接做）
                <Input className="mt-1 h-8 bg-card text-xs text-foreground" aria-label={`第 ${idx + 1} 步开始前要补充`} value={step.ask} maxLength={500} disabled={risky} onChange={(e) => onPatch(step.id, { ask: e.target.value })} placeholder="例如：这次主推哪个产品" />
              </label>
            </div>

            <div className="rounded-xl border border-primary/25 bg-card p-3 space-y-2.5">
              <label className="block text-xs font-medium text-muted-foreground">
                处理 · 这一步具体做什么、交出什么（固定要求）
                <Textarea className="mt-1.5 min-h-28 text-sm leading-relaxed text-foreground" aria-label={`第 ${idx + 1} 步要求`} value={step.detail} maxLength={2000} onChange={(e) => onPatch(step.id, { detail: e.target.value })} placeholder="写得越具体，AI 每次做得越一致。" />
              </label>
              {!risky && (
                <div className="space-y-1.5 text-xs text-muted-foreground" data-testid="sop-step-skills-editor">
                  <span className="block font-medium text-foreground">引用 Skill（可绑定多个，只读其说明）</span>
                  {boundSkills.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {boundSkills.map((ref) => {
                        const k = skillRefKey(ref);
                        const missing = !skillOptions.some((o) => o.key === k);
                        return (
                          <span key={k} className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5 text-xs text-foreground">
                            <span>{ref.name}{missing ? "（现在找不到）" : ""}</span>
                            <button type="button" onClick={() => removeStepSkill(k)} aria-label={`移除 Skill ${ref.name}`} className="text-muted-foreground hover:text-destructive">
                              <X className="size-3" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {boundSkills.length < 6 && (
                    <select
                      aria-label={`第 ${idx + 1} 步引用 Skill`}
                      value=""
                      onChange={(e) => { if (e.target.value) addStepSkill(e.target.value); }}
                      className="block h-8 w-full max-w-sm rounded-md border border-input bg-card px-2 text-xs text-foreground"
                    >
                      <option value="">{boundSkills.length ? "+ 再添加一个 Skill" : "+ 选择要引用的 Skill（可多个）"}</option>
                      {skillOptions.filter((o) => !boundSkills.some((b) => skillRefKey(b) === o.key)).map((o) => (
                        <option key={o.key} value={o.key}>{o.title}</option>
                      ))}
                    </select>
                  )}
                  {!skillOptions.length && <span className="block text-[11px]">还没有 Skill，先到左侧「Skill」板块添加。</span>}
                </div>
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

            <div className="rounded-xl bg-muted/55 p-3 space-y-2.5">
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
                            <select
                              aria-label="添加扇出目标 Skill"
                              value=""
                              onChange={(e) => {
                                const o = skillOptions.find((x) => x.key === e.target.value);
                                if (!o) return;
                                const next = stepSkillsOf({ skills: [...fanOut.targetSkills, o.ref] }).slice(0, 6);
                                patchFanOut({ targetSkills: next });
                              }}
                              className="h-7 min-w-44 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                            >
                              <option value="">+ 选择下游挂载 Skill…</option>
                              {skillOptions.map((o) => <option key={o.key} value={o.key}>{o.title}</option>)}
                            </select>
                          )}
                        </div>
                        {fanOut.targetMode === "skill" && fanOut.targetSkills.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {fanOut.targetSkills.map((sk) => {
                              const key = skillRefKey(sk);
                              return (
                                <span key={key} className="inline-flex items-center gap-1 rounded-full bg-primary-soft px-2 py-0.5 text-[11px] text-primary">
                                  {sk.name}
                                  <button type="button" onClick={() => patchFanOut({ targetSkills: fanOut.targetSkills.filter((x) => skillRefKey(x) !== key) })} aria-label={`移除 ${sk.name}`}><X className="size-3" /></button>
                                </span>
                              );
                            })}
                          </div>
                        )}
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

            <div className="rounded-xl border border-border/80 bg-muted/25">
              <button type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)} className="flex w-full items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground hover:text-foreground">
                {moreOpen ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
                <span className="font-medium text-foreground">更多设置</span>
                <span className="truncate text-[11px]">谁来做（{KIND_TEXT[step.kind]}）</span>
              </button>
              {moreOpen && (
                <div className="border-t border-border/70 px-3 py-2.5 text-xs">
                  <label className="block text-muted-foreground">谁来做
                    <select aria-label={`第 ${idx + 1} 步谁来做`} value={step.kind} onChange={(e) => onPatch(step.id, { kind: stepSchema.shape.kind.parse(e.target.value) })} className="mt-1 block h-8 w-full max-w-xs rounded-md border border-input bg-card px-2 text-xs text-foreground">
                      {Object.entries(KIND_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                  </label>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-1.5" data-testid="step-io">
            <div className="rounded-xl bg-muted/55 px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><Inbox className="size-3.5 text-primary" />输入 · 用到的资料</p>
                <div className="flex flex-wrap gap-1.5">
                  {idx > 0 && <span className="rounded-full border border-border/70 bg-card px-2.5 py-0.5 text-xs text-muted-foreground">前面确认过的成果</span>}
                  {NEEDS.map(([k, label]) => {
                    const on = step.needs.includes(k);
                    return <button key={k} type="button" disabled={risky} aria-pressed={on} onClick={() => toggleNeed(k)} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${on ? "border-primary/40 bg-primary-soft font-medium text-primary" : "border-border/70 bg-card text-muted-foreground hover:text-foreground"}`}>{label}</button>;
                  })}
                </div>
              </div>
              {step.ask.trim() ? (
                <p className="mt-2.5 flex gap-1.5 rounded-lg bg-attention-soft px-3 py-2 text-xs text-attention-foreground"><Hand className="mt-0.5 size-3.5 shrink-0" /><span>开始前你要补充：{step.ask}</span></p>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground/80">{!step.needs.length && idx === 0 ? "只用你交代的话 · AI 直接开工" : "开始前无需额外补充"}</p>
              )}
            </div>

            <div className="flex justify-center text-muted-foreground/60" aria-hidden>
              <ArrowDown className="size-3.5" />
            </div>

            <div className="rounded-xl border border-primary/25 bg-card px-3.5 py-3 shadow-2xs">
              <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-medium text-primary">{risky ? <ShieldAlert className="size-3.5 text-attention" /> : <Bot className="size-3.5" />}处理 · {risky ? "人工决策" : "AI 执行与 Skill"}</p>
                <button type="button" onClick={() => onToggleEdit(true)} className="shrink-0 text-[11px] text-muted-foreground hover:text-primary">改做法</button>
              </div>
              <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-foreground/90">
                {step.detail.trim() || <span className="text-muted-foreground">还没写具体做法，点右上角「微调」补充。</span>}
              </p>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-border/80 pt-2.5 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <Wrench className="size-3 shrink-0 text-primary/70" />
                  <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground/85">
                    {risky ? "人工拍板门控" : execIsDevice ? `远程执行：${executorLabel(step.executor)}` : "工作台内置 AI"}
                  </span>
                  {boundSkills.map((sk) => {
                    const key = skillRefKey(sk);
                    const label = skillOptions.find((o) => o.key === key)?.title ?? sk.name;
                    return (
                      <span key={key} className="inline-flex items-center gap-1 rounded-md bg-primary-soft px-1.5 py-0.5 font-medium text-primary">
                        Skill：{label}
                        {!risky && (
                          <button type="button" onClick={() => removeStepSkill(key)} aria-label={`移除 Skill ${label}`} className="hover:text-destructive">
                            <X className="size-3" />
                          </button>
                        )}
                      </span>
                    );
                  })}
                  {!risky && (step.tools ?? []).length > 0 && (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground/85">已绑工具 {(step.tools ?? []).length} 项</span>
                  )}
                </div>
                {!risky && boundSkills.length < 6 && (
                  <select
                    aria-label="当前步骤添加 Skill"
                    value=""
                    onChange={(e) => { if (e.target.value) addStepSkill(e.target.value); }}
                    className="h-7 max-w-64 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  >
                    <option value="">{boundSkills.length ? "+ 再叠加一个 Skill" : "+ 挂载 Skill（可多选）"}</option>
                    {skillOptions
                      .filter((o) => !boundSkills.some((b) => skillRefKey(b) === o.key))
                      .map((o) => <option key={o.key} value={o.key}>{o.title}</option>)}
                  </select>
                )}
              </div>
            </div>

            <div className="flex justify-center text-muted-foreground/60" aria-hidden>
              <ArrowDown className="size-3.5" />
            </div>

            <div className="rounded-xl bg-muted/55 px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><FileOutput className="size-3.5 text-primary" />输出 · 交出与归档</p>
                {risky ? (
                  <p className="text-xs text-attention-foreground">产出你的确认决定，绝不绕过本人自动执行。</p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                    {step.outputName.trim() ? <span className="leading-snug">{step.outputName}</span> : <button type="button" onClick={() => onToggleEdit(true)} className="text-left text-xs font-normal text-attention-foreground hover:underline">还没起名字，点“微调”填一个</button>}
                    <span className="rounded bg-card px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">{step.output}</span>
                    <CategoryPicker value={step.outputPath} onPick={(path) => onPatch(step.id, { outputPath: path })} />
                  </div>
                )}
              </div>
              {!risky && fanOut && (
                <p className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2 text-xs text-primary">
                  <GitBranch className="size-3.5 shrink-0" />
                  <span>
                    本步确认后可派发 L2 子任务 → {fanOut.targetMode === "skill"
                      ? `直接按 Skill（${fanOut.targetSkills.map((s) => s.name).join(" + ") || "待选"}）`
                      : `下游 SOP「${fanOut.targetPlaybookTitle || wb.playbooks.find((p) => p.id === fanOut.targetPlaybookId)?.title || "自动匹配"}」`}
                  </span>
                </p>
              )}
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border/60 pt-3">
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

      <footer className="mt-auto flex items-center justify-between border-t border-border/70 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground md:px-5">
        <span>第 {idx + 1} / {total} 步</span>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={idx === 0} onClick={() => onSelect(idx - 1)}>上一步</Button>
          <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={idx === total - 1} onClick={() => onSelect(idx + 1)}>下一步</Button>
        </div>
      </footer>
    </div>
  );
}