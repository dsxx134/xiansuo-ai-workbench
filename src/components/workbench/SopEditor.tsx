import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft, Bot, Brain, ChevronDown, ChevronRight, GitCompare, Hand, Lock, Play, Plus, RotateCcw, ShieldAlert, Sparkles } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { convertPlaybookToSkill } from "@/lib/workbench.functions";
import { detectSpecificSopNameWarning, generalizeSopName } from "@/lib/sop-skill";
import { stepSchema, type WorkflowStep } from "@/lib/workbench-engine";
import { useWorkbench } from "@/lib/workbench-store";
import { useSavedSkills } from "./SkillsBoard";
import type { PlaybookItem } from "./SopGallery";
import { SopStepStage } from "./SopStepStage";

const RISKY = ["publish", "contact", "spend"];

type VersionItem = ReturnType<typeof useWorkbench>["versions"][number];


const stepBadge = (s: WorkflowStep): { label: string; attention: boolean } => {
  if (RISKY.includes(s.kind)) return { label: "必确认", attention: true };
  if (s.requiresConfirmation) return { label: "停下确认", attention: true };
  if (s.pauseOnQuestion) return { label: "有疑问停", attention: true };
  return { label: "自动继续", attention: false };
};

interface Props {
  isNew: boolean;
  activePlaybook: PlaybookItem | null;
  activeRuns: number;
  versions: VersionItem[];
  title: string;
  purpose: string;
  steps: WorkflowStep[];
  note: string;
  saving: boolean;
  onTitle: (v: string) => void;
  onPurpose: (v: string) => void;
  onNote: (v: string) => void;
  onPatch: (id: string, change: Partial<WorkflowStep>) => void;
  onMove: (index: number, delta: number) => void;
  onRemove: (id: string) => void;
  onAdd: () => void;
  onSave: () => Promise<boolean>;
  onFix: (id: string) => void;
  onRollback: (version: number, steps: WorkflowStep[]) => Promise<void>;
  onClose: () => void;
  systemInfo?: { boardLabel: string; onRestore: () => Promise<void>; restoring: boolean } | undefined;
}

export function SopEditor({
  isNew, activePlaybook, activeRuns, versions, title, purpose, steps, note, saving,
  onTitle, onPurpose, onNote, onPatch, onMove, onRemove, onAdd, onSave, onFix, onRollback, onClose, systemInfo,
}: Props) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const { data: savedSkills } = useSavedSkills();
  const convertToSkill = useServerFn(convertPlaybookToSkill);
  const [selected, setSelected] = useState(0);
  const [editingStep, setEditingStep] = useState(false);
  const [purposeOpen, setPurposeOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [convertName, setConvertName] = useState("");
  const [convertRemoveSop, setConvertRemoveSop] = useState(false);
  const [convertOverwrite, setConvertOverwrite] = useState(false);
  const [converting, setConverting] = useState(false);

  const idx = Math.min(selected, Math.max(0, steps.length - 1));
  const step = steps[idx];
  if (!step) return null;

  const canSave = Boolean(title.trim() && steps.length && !steps.some((x) => !x.title.trim()));
  const fixed = activePlaybook?.status === "fixed";

  const selectStep = (next: number) => {
    const clamped = Math.max(0, Math.min(next, steps.length - 1));
    setSelected(clamped);
    setEditingStep(false);
  };

  const handleAdd = () => {
    onAdd();
    setSelected(steps.length);
    setEditingStep(true);
  };

  const handleMove = (delta: number) => {
    const next = idx + delta;
    if (next < 0 || next >= steps.length) return;
    onMove(idx, delta);
    setSelected(next);
  };

  const handleRemove = () => {
    if (steps.length <= 1) return;
    const next = Math.max(0, Math.min(idx, steps.length - 2));
    onRemove(step.id);
    setSelected(next);
    setEditingStep(false);
  };

  const confirmSaveVersion = async () => {
    const ok = await onSave();
    if (ok) setNoteDialogOpen(false);
  };

  const openConvertDialog = () => {
    if (!activePlaybook) return;
    setConvertName(generalizeSopName(activePlaybook.title).suggested.replace(/\s*SOP$/i, "").trim() || activePlaybook.title);
    setConvertRemoveSop(false);
    setConvertOverwrite(false);
    setConvertOpen(true);
  };

  const existingSameNameSkill = (savedSkills ?? []).find(
    (s) => s.name.trim().toLowerCase() === convertName.trim().toLowerCase(),
  );
  const titleWarning = isNew ? detectSpecificSopNameWarning(title) : null;

  const confirmConvertToSkill = async () => {
    if (!activePlaybook || converting) return;
    setConverting(true);
    try {
      const r = await convertToSkill({
        data: {
          playbookId: activePlaybook.id,
          skillName: convertName.trim(),
          removeSop: convertRemoveSop,
          overwrite: convertOverwrite,
        },
      });
      await wb.refresh();
      void qc.invalidateQueries({ queryKey: ["saved-skills"] });
      setConvertOpen(false);
      toast.success(r.removedSop ? `已转为 Skill「${r.skillName}」并移除原 SOP` : `已保存为通用 Skill「${r.skillName}」（原 SOP 已保留）`);
      if (r.removedSop) onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "转为 Skill 失败");
    } finally {
      setConverting(false);
    }
  };

  return (
    <section className="flex flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-xs" data-testid="sop-editor-panel">
      <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-t-2xl border-b border-border bg-card/95 px-3 py-2.5 backdrop-blur-xs md:px-4">
        <div className="flex min-w-[180px] flex-1 items-center gap-2">
          <Button type="button" size="sm" variant="ghost" className="h-8 shrink-0 px-2 text-muted-foreground" onClick={onClose}>
            <ArrowLeft className="size-4" /><span className="hidden sm:inline">返回</span>
          </Button>
          <span className="h-4 w-px shrink-0 bg-border" aria-hidden />
          {isNew ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <Input aria-label="SOP 名称" value={title} maxLength={120} onChange={(e) => onTitle(e.target.value)} placeholder="输入通用 SOP 名称（不带日期人名），如：朋友圈日更" className="h-8 max-w-64 text-sm font-semibold" />
              {titleWarning && generalizeSopName(title).changed && (
                <button type="button" onClick={() => onTitle(generalizeSopName(title).suggested)} className="shrink-0 text-[11px] font-medium text-attention-foreground hover:text-primary hover:underline">
                  ⚠️ 含具体日期/场次，一键改为「{generalizeSopName(title).suggested}」
                </button>
              )}
            </div>
          ) : (
            <h2 className="min-w-0 truncate text-base font-semibold text-foreground">{title}</h2>
          )}
          {activePlaybook ? (
            <span className="hidden shrink-0 items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex">
              <span className={`rounded-full px-2 py-0.5 text-[11px] ${fixed ? "bg-success-soft text-success" : "bg-attention-soft text-attention-foreground"}`}>{fixed ? "已固化" : "试跑中"}</span>
              <span className="hidden xl:inline">第 {activePlaybook.current_version} 版 · 已跑 {activeRuns} 件</span>
              <span className="xl:hidden">v{activePlaybook.current_version}</span>
            </span>
          ) : (
            <span className="hidden shrink-0 text-xs text-muted-foreground xl:inline">逐步审定草稿 · 共 {steps.length} 步</span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {activePlaybook && (
            <>
              <Button variant="ghost" size="sm" className="h-8 px-2 text-xs text-muted-foreground" title="记忆与台账建议" asChild>
                <Link to="/materials" search={{ tab: "memory", sop: activePlaybook.id }} aria-label="记忆与台账建议"><Brain className="size-3.5 text-primary" /></Link>
              </Button>
              <Button variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={() => { wb.setComposer(`用「${activePlaybook.title}」这套 SOP：`); toast.info("回到首页，说一件具体的事来试跑"); }} asChild>
                <Link to="/"><Play className="size-3.5" />{fixed ? "跑一件" : "去试跑"}</Link>
              </Button>
              {!systemInfo && (
                <Button type="button" variant="outline" size="sm" className="h-8 px-2.5 text-xs" data-testid="sop-convert-to-skill" onClick={openConvertDialog} title="单点任务规范建议沉淀为可跨流程复用的 Skill">
                  <Sparkles className="size-3.5 text-primary" />转为 Skill
                </Button>
              )}
              {!fixed && (
                <Button variant="outline" size="sm" className="h-8 px-2.5 text-xs" disabled={!activeRuns || saving} onClick={() => onFix(activePlaybook.id)} title={activeRuns ? "固化这一版" : "这一版先完整试跑 1 件事再固化"}>
                  <Lock className="size-3.5" />固化
                </Button>
              )}
            </>
          )}
          {isNew ? (
            <Button size="sm" className="h-8 px-3 text-xs" disabled={!canSave || saving} onClick={() => void onSave()}>
              {saving ? "保存中…" : "审定完了，保存并开始试跑"}
            </Button>
          ) : (
            <Button size="sm" className="h-8 px-3 text-xs" disabled={!canSave || saving} onClick={() => setNoteDialogOpen(true)}>
              {saving ? "保存中…" : "存为新的一版"}
            </Button>
          )}
        </div>
      </header>
      {systemInfo && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/20 bg-primary-soft/35 px-4 py-2 text-xs">
          <span className="text-foreground">
            <span className="font-semibold">工作台默认 SOP（{systemInfo.boardLabel}）</span> · 调整并存为新版本后，对应板块右侧对话栏会立刻按新版规矩配合你。
          </span>
          <Button type="button" size="sm" variant="outline" className="h-7 bg-card text-xs" disabled={systemInfo.restoring || saving} onClick={() => void systemInfo.onRestore()}>
            <RotateCcw className="size-3" />
            {systemInfo.restoring ? "恢复中…" : "恢复默认步骤（留存新版）"}
          </Button>
        </div>
      )}

      <div className="grid flex-1 grid-cols-1 lg:grid-cols-[216px_minmax(0,1fr)] xl:grid-cols-[228px_minmax(0,1fr)]">
        <aside className="flex flex-col border-b border-border bg-muted/25 lg:border-b-0 lg:border-r">
          <div className="hidden items-center justify-between px-3.5 pt-3 pb-1 text-xs text-muted-foreground lg:flex">
            <span className="font-medium">步骤目录（{steps.length} 步）</span>
            {activePlaybook && <span className="text-[11px]">第 {activePlaybook.current_version} 版 · 已跑 {activeRuns} 件</span>}
          </div>
          <nav aria-label="步骤目录" className="flex gap-1.5 overflow-x-auto px-3 py-2.5 lg:flex-1 lg:flex-col lg:gap-1 lg:overflow-x-visible lg:px-2.5 lg:py-1">
            {steps.map((s, i) => {
              const active = i === idx;
              const badge = stepBadge(s);
              const isRisky = RISKY.includes(s.kind);
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-current={active ? "step" : undefined}
                  onClick={() => selectStep(i)}
                  className={`group flex shrink-0 items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors lg:w-full ${active ? "border-primary bg-primary-soft/50 text-foreground shadow-2xs" : "border-transparent text-muted-foreground hover:bg-card/70 hover:text-foreground"}`}
                >
                  <span className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block max-w-36 truncate text-xs font-medium text-foreground lg:max-w-none lg:text-sm">{s.title.trim() || "未命名步骤"}</span>
                    <span className="mt-0.5 hidden items-center gap-1 text-[11px] lg:flex">
                      {isRisky ? <ShieldAlert className="size-3 text-attention" /> : <Bot className="size-3 text-primary/80" />}
                      <span className={badge.attention ? "text-attention-foreground" : "text-muted-foreground"}>{badge.label}</span>
                      {s.ask.trim() && <span className="inline-flex items-center gap-0.5 text-attention-foreground"><Hand className="size-2.5" />先补充</span>}
                    </span>
                  </span>
                </button>
              );
            })}
            <button type="button" disabled={steps.length >= 20} onClick={handleAdd} className="inline-flex shrink-0 items-center justify-center gap-1 rounded-xl border border-dashed border-border px-2.5 py-2 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-primary disabled:opacity-40 lg:mt-1 lg:w-full">
              <Plus className="size-3.5" />增加一步
            </button>
          </nav>

          <div className="mt-auto space-y-1 border-t border-border/70 px-3 py-2.5 text-xs">
            <button type="button" aria-expanded={purposeOpen} onClick={() => setPurposeOpen((v) => !v)} className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1.5 text-left text-muted-foreground hover:bg-card/70 hover:text-foreground">
              <span className="flex min-w-0 items-center gap-1.5">
                {purposeOpen ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
                <span className="shrink-0 font-medium text-foreground">适用情况</span>
                {!purposeOpen && <span className="truncate text-[11px] text-muted-foreground">{purpose.trim() || "未填写"}</span>}
              </span>
            </button>
            {purposeOpen && (
              <Textarea aria-label="适用情况" rows={3} className="min-h-16 bg-card text-xs" value={purpose} maxLength={500} onChange={(e) => onPurpose(e.target.value)} placeholder="什么情况下用这套 SOP？AI 靠这句话判断是否匹配。" />
            )}

            {activePlaybook && (
              <>
                <button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)} className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1.5 text-left text-muted-foreground hover:bg-card/70 hover:text-foreground">
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    {historyOpen ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
                    历史版本（{versions.length}）
                  </span>
                </button>
                {historyOpen && (
                  <div className="max-h-44 space-y-1.5 overflow-y-auto pt-1">
                    {versions.length > 1 && (
                      <Link to="/playbooks/$id/versions" params={{ id: activePlaybook.id }} className="flex items-center justify-center gap-1.5 rounded-lg border border-primary/40 bg-primary-soft/50 px-2 py-1.5 text-[11px] font-medium text-primary hover:border-primary">
                        <GitCompare className="size-3.5" />对比各版本的差别
                      </Link>
                    )}
                    {versions.map((v) => {
                      const parsed = stepSchema.array().safeParse(v.steps);
                      const isCurrent = v.version === activePlaybook.current_version;
                      return (
                        <div key={v.id} className="rounded-lg border border-border/70 bg-card p-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">第 {v.version} 版{isCurrent ? " · 当前" : ""}</span>
                            {!isCurrent && parsed.success && (
                              <button type="button" disabled={saving} onClick={() => void onRollback(v.version, parsed.data)} className="text-[11px] text-primary hover:underline disabled:opacity-40">改用这一版</button>
                            )}
                          </div>
                          {v.change_note && <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{v.change_note}</p>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </aside>

        <SopStepStage
          step={step}
          idx={idx}
          total={steps.length}
          editing={editingStep}
          onToggleEdit={setEditingStep}
          onPatch={onPatch}
          onMove={handleMove}
          onRemove={handleRemove}
          onSelect={selectStep}
        />
      </div>

      <Dialog open={noteDialogOpen} onOpenChange={setNoteDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>存为第 {(activePlaybook?.current_version ?? 0) + 1} 版</DialogTitle>
            <DialogDescription>保存后状态回到“试跑中”，仅对之后的新任务生效。</DialogDescription>
          </DialogHeader>
          <label className="block text-sm">
            这次改了什么（可选）
            <Textarea className="mt-2" rows={3} aria-label="改动说明" value={note} maxLength={2000} onChange={(e) => onNote(e.target.value)} placeholder="例如：把第 1 步改成有疑问必须当场停" />
          </label>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setNoteDialogOpen(false)}>取消</Button>
            <Button type="button" disabled={!canSave || saving} onClick={() => void confirmSaveVersion()}>{saving ? "正在保存…" : "确认存为新的一版"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={convertOpen} onOpenChange={setConvertOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>转为可复用的通用 Skill</DialogTitle>
            <DialogDescription>单点任务规范更适合放进 Skill 库，方便被多个业务 SOP 或单点任务随时调用。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <label className="block">
              Skill 名称
              <Input className="mt-1.5" aria-label="转换后的 Skill 名称" value={convertName} maxLength={120} onChange={(e) => { setConvertName(e.target.value); setConvertOverwrite(false); }} />
            </label>
            {existingSameNameSkill && (
              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-attention/50 bg-attention-soft p-2.5 text-xs text-attention-foreground">
                <input type="checkbox" checked={convertOverwrite} onChange={(e) => setConvertOverwrite(e.target.checked)} className="mt-0.5 size-3.5 accent-primary" />
                <span>已存在同名 Skill「{existingSameNameSkill.name}」，勾选后才会覆盖其内容（否则请修改上方名称）</span>
              </label>
            )}
            <label className="flex cursor-pointer items-start gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={convertRemoveSop} onChange={(e) => setConvertRemoveSop(e.target.checked)} className="mt-0.5 size-3.5 accent-primary" />
              <span>保存为 Skill 后，同时移除这条原 SOP（不勾选则保留原 SOP 不动）</span>
            </label>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConvertOpen(false)}>取消</Button>
            <Button type="button" disabled={!convertName.trim() || converting || (!!existingSameNameSkill && !convertOverwrite)} onClick={() => void confirmConvertToSkill()}>
              {converting ? "转换中…" : "确认转为 Skill"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}