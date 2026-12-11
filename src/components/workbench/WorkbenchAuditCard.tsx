// 设置页「工作台四板块自检」卡片 + 各板块轻量可操作横幅：
// 只读诊断 SOP / Skill / 知识库与偏好 / 任务排期健康度，所有清理/转换动作必须由机主本人逐项点击触发（绝不自动执行）。
import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  Unlock,
  Wrench,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  applyTaskTitleFixesFn,
  cleanDuplicateTasksFn,
  cleanEmptyFoldersFn,
  cleanOrphanTaskMetaFn,
  createAuditRepairTaskFn,
  getWorkbenchAuditFn,
  retargetMisroutedTuningsFn,
  supersedeOldKnowledgeDocFn,
} from "@/lib/workbench-audit.functions";
import { cleanupStaleTasksFn, convertAuditSopToSkillFn } from "@/lib/tuning.functions";
import { findActiveGovernanceTask } from "@/lib/session-cascade";
import { projectAuditRepair, type AuditBoard } from "@/lib/workbench-audit";
import { stepSchema } from "@/lib/workbench-engine";
import { stateOf, useWorkbench } from "@/lib/workbench-store";

export function useWorkbenchAudit(enabled = true) {
  const wb = useWorkbench();
  const auditFn = useServerFn(getWorkbenchAuditFn);
  return useQuery({
    queryKey: ["workbench-audit", wb.userId],
    queryFn: () => auditFn(),
    enabled: Boolean(wb.userId && enabled),
    staleTime: 60_000,
  });
}

export function WorkbenchAuditBanner({ board }: { board: AuditBoard }) {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data } = useWorkbenchAudit(true);
  const retargetFn = useServerFn(retargetMisroutedTuningsFn);
  const cleanMetaFn = useServerFn(cleanOrphanTaskMetaFn);
  const cleanEmptyFn = useServerFn(cleanEmptyFoldersFn);
  const convertSopFn = useServerFn(convertAuditSopToSkillFn);
  const cleanupTasksFn = useServerFn(cleanupStaleTasksFn);
  const fixTaskTitlesFn = useServerFn(applyTaskTitleFixesFn);
  const cleanDupTasksFn = useServerFn(cleanDuplicateTasksFn);
  const createRepairTaskFn = useServerFn(createAuditRepairTaskFn);
  const [busyKey, setBusyKey] = useState("");
  const [dupPreviewOpen, setDupPreviewOpen] = useState(false);

  if (!data) return null;
  const count = data.counts[board];
  if (count <= 0) return null;
  const proj = data.repairProjection ?? projectAuditRepair(data);
  const boardProjectedScore = proj.boardProjectedScore[board] ?? proj.projectedScore;
  const boardGain = proj.boardGain[board] ?? 0;
  const activeRepairTask = findActiveGovernanceTask(
    (wb.tasks ?? []).map((t) => ({
      id: t.id,
      title: t.title,
      updated_at: t.updated_at,
      state: stateOf(t),
    })),
    wb.taskMeta ?? wb.kb?.taskMeta ?? {},
    wb.kb?.systemDefaultSops?.audit,
    board,
  );

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyKey(key);
    try {
      const msg = await fn();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["workbench-audit"] }),
        qc.invalidateQueries({ queryKey: ["saved-skills"] }),
        wb.refresh(),
      ]);
      toast.success(msg);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "处置未成功，请稍后重试");
    } finally {
      setBusyKey("");
    }
  };

  const startBoardRepairTask = async (opts?: { forceNew?: boolean }) => {
    const forceNew = Boolean(opts?.forceNew);
    setBusyKey(forceNew ? "repair-sop-new" : "repair-sop");
    try {
      const reqData: { board: AuditBoard; forceNew?: boolean } = forceNew
        ? { board, forceNew: true }
        : { board };
      const r = await createRepairTaskFn({ data: reqData });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["workbench-audit"] }),
        wb.refresh(),
      ]);
      const serverReused = (r as { reused?: boolean }).reused;
      const isReused = serverReused !== undefined ? serverReused : (!forceNew && Boolean(activeRepairTask));
      toast.success(
        isReused
          ? "已接回进行中的修复任务（复用原会话）"
          : `已按《${r.sopTitle}》生成修复任务（预计 ${r.currentScore} → ${r.projectedScore} 分），正在进入任务区`,
      );
      await navigate({ to: "/tasks/$id", params: { id: r.taskId } });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "创建按 SOP 修复任务失败，请稍后重试");
    } finally {
      setBusyKey("");
    }
  };

  const overfragmentedSops = data.sop.overfragmentedSops ?? [];
  const rigidPipelineSkills = data.skill.rigidPipelineSkills ?? [];
  const emptyFolders = data.knowledge.folderAnomalies.emptyFolders ?? [];
  const ambiguousTitles = data.knowledge.ambiguousTitles ?? [];
  const taskNamingIssues = data.tasks.namingIssues ?? [];
  const duplicateTaskGroups = data.tasks.duplicateTasks ?? [];
  const coarseSchedules = data.tasks.coarseSchedules ?? [];
  const scheduleOverlaps = data.tasks.scheduleOverlaps ?? [];
  const scheduleRationalityWarns = (data.tasks.scheduleRationality ?? []).filter((x) => x.severity === "warn");
  const duplicateDropIds = duplicateTaskGroups.flatMap((g) => g.duplicates.map((d) => d.id));
  const duplicateReparentMap = Object.fromEntries(
    duplicateTaskGroups.flatMap((g) => g.duplicates.map((d) => [d.id, g.keep.id] as const)),
  );
  const desc =
    board === "sop"
      ? `发现 ${count} 处 SOP 边界提醒（单步可转 Skill ${data.sop.singleStepSops.length} · 误分调优 ${data.sop.misroutedTunings.length} · 具体命名 ${data.sop.specificNamedSops.length}${overfragmentedSops.length ? ` · 过细伪步骤 ${overfragmentedSops.length}` : ""}${data.sop.duplicateSops.length ? ` · 重名 ${data.sop.duplicateSops.length}` : ""}）`
      : board === "skill"
        ? `发现 ${count} 处 Skill 整理提醒（重名 ${data.skill.duplicateNames.length} 组 · 断链引用 ${data.skill.brokenRefs.length} 处 · 未挂载 ${data.skill.unusedSkills.length} 个${rigidPipelineSkills.length ? ` · 硬编排 ${rigidPipelineSkills.length} 个` : ""}）`
        : board === "knowledge"
          ? `发现 ${count} 处知识库整理提醒（新旧版本演进链 ${data.knowledge.versionChains.length} · 平行目录 ${data.knowledge.folderAnomalies.parallelFolders.length}${emptyFolders.length ? ` · 空目录 ${emptyFolders.length}` : ""}${ambiguousTitles.length ? ` · 缺日期/场次命名 ${ambiguousTitles.length}` : ""} · 未归类 ${data.knowledge.folderAnomalies.rootStrays.length}）`
          : `发现 ${count} 处任务健康提醒（${duplicateTaskGroups.length ? `重复旧任务 ${duplicateTaskGroups.length} 组 · ` : ""}${taskNamingIssues.length ? `标题不规范 ${taskNamingIssues.length} 条 · ` : ""}${coarseSchedules.length ? `排期太泛/缺小时 ${coarseSchedules.length} 条 · ` : ""}${scheduleOverlaps.length ? `小时撞车 ${scheduleOverlaps.length} 处 · ` : ""}${scheduleRationalityWarns.length ? `排期合理性预警 ${scheduleRationalityWarns.length} 处 · ` : ""}超时锁 ${data.tasks.staleWorkingTasks.length} · 长期滞留草稿 ${data.tasks.staleDraftTasks.length} · 残留配置 ${data.tasks.orphanTaskMetaIds.length + data.tasks.danglingParentTaskIds.length}）`;

  const firstSingleSop = board === "sop" ? data.sop.singleStepSops[0] : undefined;
  const staleTaskIds =
    board === "tasks"
      ? [...new Set([...data.tasks.staleWorkingTasks.map((t) => t.id), ...data.tasks.staleDraftTasks.map((t) => t.id)])]
      : [];

  return (
    <div
      data-testid={`audit-banner-${board}`}
      className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-900 dark:text-amber-200"
    >
      <span className="flex min-w-0 items-center gap-2">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span>{desc}</span>
      </span>
      <div className="flex flex-wrap items-center gap-2">
        {board === "sop" && firstSingleSop && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-convert-sop-skill"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction(`convert:${firstSingleSop.id}`, async () => {
                const r = await convertSopFn({ data: { playbookId: firstSingleSop.id, removeSop: false, overwrite: false } });
                return `已将单步 SOP「${firstSingleSop.title}」转为 Skill「${r.skillName}」`;
              })
            }
          >
            <Sparkles className="size-3" />
            一键转 Skill「{firstSingleSop.title.slice(0, 12)}」
          </Button>
        )}
        {board === "sop" && data.sop.misroutedTunings.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-retarget"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction("retarget", async () => {
                const r = await retargetFn({ data: { ids: data.sop.misroutedTunings.map((x) => x.id).slice(0, 50) } });
                return `已将 ${r.updated} 条规则改归「记忆与偏好」`;
              })
            }
          >
            <Wrench className="size-3" />
            改归记忆偏好
          </Button>
        )}
        {board === "tasks" && taskNamingIssues.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-fix-task-titles"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction("fix-task-titles", async () => {
                const r = await fixTaskTitlesFn({
                  data: {
                    items: taskNamingIssues.slice(0, 100).map((it) => ({ id: it.id, title: it.suggestedTitle })),
                  },
                });
                return `已按统一命名规范更正 ${r.updated} 条任务标题`;
              })
            }
          >
            <Sparkles className="size-3" />
            按规范改名（{taskNamingIssues.length}）
          </Button>
        )}
        {board === "tasks" && duplicateDropIds.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-clean-duplicate-tasks"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() => setDupPreviewOpen((v) => !v)}
          >
            <Trash2 className="size-3" />
            清理重复旧任务（留最新 · {duplicateDropIds.length}）
            {dupPreviewOpen ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          </Button>
        )}
        {board === "tasks" && data.tasks.staleWorkingTasks.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-release-locks"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction("release-locks", async () => {
                const r = await cleanupTasksFn({
                  data: { ids: data.tasks.staleWorkingTasks.map((t) => t.id).slice(0, 50), mode: "release_lock" },
                });
                return `已释放 ${r.releasedIds.length} 件任务的超时锁`;
              })
            }
          >
            <Unlock className="size-3" />
            释放超时锁（{data.tasks.staleWorkingTasks.length}）
          </Button>
        )}
        {board === "tasks" && staleTaskIds.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-archive-stale-tasks"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction("archive-stale", async () => {
                const r = await cleanupTasksFn({
                  data: { ids: staleTaskIds.slice(0, 50), mode: "archive" },
                });
                return `已归档 ${r.updated} 件滞留/卡住任务（已置为已取消，可随时在筛选中查看）`;
              })
            }
          >
            <Archive className="size-3" />
            归档滞留/卡住任务（{staleTaskIds.length}）
          </Button>
        )}
        {board === "tasks" && (data.tasks.orphanTaskMetaIds.length > 0 || data.tasks.danglingParentTaskIds.length > 0) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-clean-meta"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction("clean-meta", async () => {
                const r = await cleanMetaFn();
                return `已清理 ${r.cleaned} 条残留任务排期元数据`;
              })
            }
          >
            <Wrench className="size-3" />
            清理残留元数据
          </Button>
        )}
        {board === "knowledge" && emptyFolders.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-banner-clean-empty-folders"
            className="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() =>
              void runAction("clean-empty-folders", async () => {
                const r = await cleanEmptyFn({ data: { paths: emptyFolders.slice(0, 50) } });
                return `已清理 ${r.removed.length} 个零文件空目录`;
              })
            }
          >
            <Trash2 className="size-3" />
            清理空目录（{emptyFolders.length}）
          </Button>
        )}
        {activeRepairTask ? (
          <>
            <Button
              type="button"
              size="sm"
              data-testid="audit-continue-repair-btn"
              className="h-7 px-2.5 text-xs"
              disabled={Boolean(busyKey)}
              onClick={() => void startBoardRepairTask()}
            >
              <Play className="size-3" />
              {busyKey === "repair-sop"
                ? "正在接回修复任务…"
                : `继续上次修复任务（预计 ${data.healthScore} → ${boardProjectedScore} 分）`}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="audit-new-repair-btn"
              className="h-7 border-amber-500/40 bg-background/80 px-2 text-xs"
              disabled={Boolean(busyKey)}
              onClick={() => void startBoardRepairTask({ forceNew: true })}
            >
              {busyKey === "repair-sop-new" ? "新建中…" : "新建一轮"}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            data-testid={`audit-banner-repair-${board}`}
            className="h-7 px-2.5 text-xs"
            disabled={Boolean(busyKey)}
            onClick={() => void startBoardRepairTask()}
          >
            <Play className="size-3" />
            {busyKey === "repair-sop"
              ? "正在生成修复任务…"
              : `一键按 SOP 修复（预计 ${data.healthScore}→${boardProjectedScore} 分${boardGain > 0 ? ` +${boardGain}` : ""}）`}
          </Button>
        )}
        <Link
          to="/settings"
          hash="workbench-audit"
          className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
        >
          去工作台自检查看
          <ArrowRight className="size-3" />
        </Link>
      </div>
      {board === "tasks" && dupPreviewOpen && duplicateTaskGroups.length > 0 && (
        <div
          data-testid="audit-banner-duplicate-preview"
          className="mt-2 w-full space-y-2 rounded-lg border border-amber-500/30 bg-background/90 p-2.5 text-foreground"
        >
          <p className="text-[11px] text-muted-foreground">
            每组仅保留最新/推进最深的一条，清理旧重复卡时保留已归档的知识库资料，绝不影响最新任务：
          </p>
          <ul className="space-y-1 text-[11px]">
            {duplicateTaskGroups.slice(0, 6).map((g) => (
              <li key={g.key} className="leading-relaxed">
                <span className="font-medium text-emerald-700 dark:text-emerald-400">保留</span>「{g.keep.title}」
                <span className="text-muted-foreground">（{g.keep.reason}）</span>
                {" · "}
                <span className="font-medium text-amber-700 dark:text-amber-300">清理</span>
                {g.duplicates.map((d) => `「${d.title}」`).join("、")}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="audit-banner-dup-archive"
              className="h-7 px-2.5 text-xs"
              disabled={Boolean(busyKey)}
              onClick={() =>
                void runAction("dup-archive", async () => {
                  const r = await cleanDupTasksFn({
                    data: { ids: duplicateDropIds.slice(0, 50), mode: "archive", reparentMap: duplicateReparentMap },
                  });
                  setDupPreviewOpen(false);
                  return `已保留最新任务，并将 ${r.cleaned} 条重复旧卡安全归档为已取消`;
                })
              }
            >
              <Archive className="size-3" />
              安全归档旧卡（可恢复）
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="audit-banner-dup-delete"
              className="h-7 border-destructive/40 px-2.5 text-xs text-destructive hover:bg-destructive/10"
              disabled={Boolean(busyKey)}
              onClick={() =>
                void runAction("dup-delete", async () => {
                  const r = await cleanDupTasksFn({
                    data: { ids: duplicateDropIds.slice(0, 50), mode: "delete", reparentMap: duplicateReparentMap },
                  });
                  setDupPreviewOpen(false);
                  return `已保留最新任务，并彻底清理 ${r.cleaned} 条重复旧卡（知识库资料已保留）`;
                })
              }
            >
              <Trash2 className="size-3" />
              彻底删除旧卡（保留知识库）
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkbenchAuditCard() {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data, isFetching, refetch } = useWorkbenchAudit(true);
  const retargetFn = useServerFn(retargetMisroutedTuningsFn);
  const cleanMetaFn = useServerFn(cleanOrphanTaskMetaFn);
  const cleanEmptyFn = useServerFn(cleanEmptyFoldersFn);
  const trashOldFn = useServerFn(supersedeOldKnowledgeDocFn);
  const convertSopFn = useServerFn(convertAuditSopToSkillFn);
  const cleanupTasksFn = useServerFn(cleanupStaleTasksFn);
  const fixTaskTitlesFn = useServerFn(applyTaskTitleFixesFn);
  const cleanDupTasksFn = useServerFn(cleanDuplicateTasksFn);
  const createRepairTaskFn = useServerFn(createAuditRepairTaskFn);
  const [busyKey, setBusyKey] = useState("");

  const refreshAll = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["workbench-audit"] }),
      qc.invalidateQueries({ queryKey: ["saved-skills"] }),
      wb.refresh(),
    ]);
  };

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyKey(key);
    try {
      const msg = await fn();
      await refreshAll();
      toast.success(msg);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "处置未成功，请稍后重试");
    } finally {
      setBusyKey("");
    }
  };

  const activeRepairTask = findActiveGovernanceTask(
    (wb.tasks ?? []).map((t) => ({
      id: t.id,
      title: t.title,
      updated_at: t.updated_at,
      state: stateOf(t),
    })),
    wb.taskMeta ?? wb.kb?.taskMeta ?? {},
    wb.kb?.systemDefaultSops?.audit,
    null,
  );

  const startFullRepairTask = async (opts?: { forceNew?: boolean; reuseExisting?: boolean }) => {
    const forceNew = Boolean(opts?.forceNew);
    setBusyKey(forceNew ? "repair-sop-new" : "repair-sop");
    try {
      const reqData: { board?: AuditBoard | null; forceNew?: boolean } = forceNew
        ? { board: null, forceNew: true }
        : opts?.reuseExisting
          ? { board: null }
          : {};
      const r = await createRepairTaskFn({ data: reqData });
      await refreshAll();
      const serverReused = (r as { reused?: boolean }).reused;
      const isReused = serverReused !== undefined ? serverReused : (!forceNew && Boolean(activeRepairTask));
      toast.success(
        isReused
          ? "已接回进行中的修复任务（复用原会话）"
          : `已按《${r.sopTitle}》生成修复任务（预计 ${r.currentScore} → ${r.projectedScore} 分），正在进入任务区`,
      );
      await navigate({ to: "/tasks/$id", params: { id: r.taskId } });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "创建按 SOP 修复任务失败，请稍后重试");
    } finally {
      setBusyKey("");
    }
  };

  const proj = data ? (data.repairProjection ?? projectAuditRepair(data)) : null;
  const auditSopId = wb.kb.systemDefaultSops?.audit;
  const auditPb = auditSopId ? wb.playbooks.find((p) => p.id === auditSopId) : undefined;
  const liveAuditSteps = (() => {
    if (!auditPb) return proj?.stepsPreview ?? [];
    const ver = wb.versions.find((v) => v.playbook_id === auditPb.id && v.version === auditPb.current_version);
    const parsed = stepSchema.array().safeParse(ver?.steps);
    if (!parsed.success || !parsed.data.length) return proj?.stepsPreview ?? [];
    return parsed.data.map((s, idx) => ({ index: idx + 1, title: s.title, detail: s.detail }));
  })();
  const penaltyByKey = new Map((proj?.items ?? []).map((it) => [it.key, it.penaltyPoints]));
  const groupPenalty = (...keys: string[]) => keys.reduce((sum, k) => sum + (penaltyByKey.get(k as never) ?? 0), 0);

  const staleTaskIds = data
    ? [...new Set([...data.tasks.staleWorkingTasks.map((t) => t.id), ...data.tasks.staleDraftTasks.map((t) => t.id)])]
    : [];
  const overfragmentedSops = data?.sop.overfragmentedSops ?? [];
  const rigidPipelineSkills = data?.skill.rigidPipelineSkills ?? [];

  return (
    <section
      id="workbench-audit"
      aria-label="工作台四板块自检"
      data-testid="workbench-audit-card"
      className="rounded-2xl border border-border bg-card p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <ShieldCheck className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold">工作台健康自检</h2>
              {data && (
                <span
                  data-testid="audit-health-score"
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                    data.healthScore >= 85
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      : data.healthScore >= 65
                        ? "bg-amber-500/15 text-amber-800 dark:text-amber-200"
                        : "bg-destructive/15 text-destructive"
                  }`}
                >
                  健康度 {data.healthScore} / 100
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              只读检查 SOP、Skill、知识库与任务排期的混装、旧稿残留与断链；所有整理动作都由你亲手点才会执行。
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          <RefreshCw className={`size-3.5 ${isFetching ? "animate-spin" : ""}`} />
          重新自检
        </Button>
      </div>

      {!data ? (
        <p className="mt-4 text-xs text-muted-foreground">正在扫描四板块数据…</p>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(
              [
                ["sop", "业务 SOP", "/playbooks"],
                ["skill", "Skill", "/skills"],
                ["knowledge", "知识库与偏好", "/materials"],
                ["tasks", "任务与执行", "/tasks"],
              ] as const
            ).map(([key, label, to]) => {
              const cnt = data.counts[key];
              return (
                <Link
                  key={key}
                  to={to}
                  className="rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs transition-colors hover:border-primary/40"
                >
                  <p className="text-muted-foreground">{label}</p>
                  <p className={`mt-1 font-semibold ${cnt === 0 ? "text-emerald-700 dark:text-emerald-300" : "text-amber-800 dark:text-amber-200"}`}>
                    {cnt === 0 ? "✅ 正常" : `⚠️ ${cnt} 项待看`}
                  </p>
                </Link>
              );
            })}
          </div>

          {data.totalIssues === 0 ? (
            <div className="space-y-2.5 text-xs">
              <p className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                <CheckCircle2 className="size-4 shrink-0" />
                四个板块边界清晰，当前已是 100 / 100 满分状态，没有发现误分调优、演进旧稿或残留脏数据。
              </p>
              {(data.tasks.scheduleRationality?.length ?? 0) > 0 && (
                <div
                  data-testid="audit-schedule-rationality"
                  className="rounded-xl border border-border bg-background/70 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      排期节奏优化建议（{data.tasks.scheduleRationality?.length ?? 0} 条 · 不扣分）
                    </span>
                    <Link
                      to="/tasks"
                      search={{ mode: "gantt" }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      去甘特小时视图调整
                      <ArrowRight className="size-3" />
                    </Link>
                  </div>
                  <ul className="mt-2 space-y-1 text-muted-foreground">
                    {(data.tasks.scheduleRationality ?? []).slice(0, 5).map((sr, idx) => (
                      <li key={`${sr.kind}:${sr.dateKey}:${idx}`} className="leading-relaxed">
                        · {sr.severity === "warn" ? "⚠️" : "💡"} [{sr.dateKey}] {sr.detail} — {sr.suggestion}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2.5 text-xs">
              {proj && (
                <div
                  data-testid="audit-repair-loop"
                  className="rounded-xl border border-primary/30 bg-primary-soft/45 p-3.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                          <TrendingUp className="size-3.5 text-primary" />
                          按 SOP 修复后预计：
                          <span data-testid="audit-projected-score" className="text-primary">
                            {proj.currentScore} → {proj.projectedScore} 分（+{proj.scoreGain} 分）
                          </span>
                        </span>
                        <span className="rounded-full bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
                          SOP：《{auditPb?.title ?? proj.sopTitle}》
                        </span>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        点一键修复后直接进入任务区，按 4 步标准流程给出逐项修复意见、汇总统一执行清单，并在处理完复测健康分形成闭环。
                      </p>
                    </div>
                    {activeRepairTask ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          data-testid="audit-continue-repair-btn"
                          disabled={Boolean(busyKey)}
                          onClick={() => void startFullRepairTask({ reuseExisting: true })}
                        >
                          <Play className="size-3.5" />
                          {busyKey === "repair-sop"
                            ? "正在接回修复任务…"
                            : `继续上次修复任务（预计 ${proj.currentScore} → ${proj.projectedScore} 分）`}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid="audit-new-repair-btn"
                          disabled={Boolean(busyKey)}
                          onClick={() => void startFullRepairTask({ forceNew: true })}
                        >
                          {busyKey === "repair-sop-new" ? "新建中…" : "新建一轮"}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        data-testid="audit-one-click-repair"
                        disabled={Boolean(busyKey)}
                        onClick={() => void startFullRepairTask()}
                      >
                        <Play className="size-3.5" />
                        {busyKey === "repair-sop"
                          ? "正在生成修复任务…"
                          : `一键按 SOP 修复（预计 ${proj.currentScore} → ${proj.projectedScore} 分）`}
                      </Button>
                    )}
                  </div>

                  {/* 直观双段分数条：当前分 + 修完预计涨分 */}
                  <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-background/80" aria-hidden="true">
                    <div className="flex h-full w-full">
                      <div
                        className={
                          proj.currentScore >= 85
                            ? "bg-emerald-500 transition-all"
                            : proj.currentScore >= 65
                              ? "bg-amber-500 transition-all"
                              : "bg-destructive/80 transition-all"
                        }
                        style={{ width: `${proj.currentScore}%` }}
                      />
                      {proj.scoreGain > 0 && (
                        <div
                          className="bg-emerald-400/75 transition-all"
                          style={{ width: `${Math.min(100 - proj.currentScore, proj.scoreGain)}%` }}
                        />
                      )}
                    </div>
                  </div>

                  {/* 前 5 项主要扣分点 */}
                  {proj.items.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5" data-testid="audit-score-breakdown">
                      {proj.items.slice(0, 5).map((item) => (
                        <span
                          key={item.key}
                          className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/85 px-2 py-0.5 text-[11px] text-foreground"
                        >
                          <span>{item.label}</span>
                          <span className="text-muted-foreground">×{item.count}</span>
                          <span className="font-medium text-destructive">-{item.penaltyPoints}分</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {/* 闭环 4 步 SOP 操作链路预览 */}
                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-primary/15 pt-2.5">
                    <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground" aria-label="低分修复 SOP 步骤链路">
                      {liveAuditSteps.slice(0, 4).map((st, idx) => (
                        <li key={`${st.index}-${st.title}`} className="inline-flex items-center gap-1">
                          {idx > 0 && <ArrowRight className="size-3 text-border" aria-hidden="true" />}
                          <span className="inline-flex size-4 items-center justify-center rounded-full bg-primary/15 text-[10px] font-semibold text-primary">
                            {st.index}
                          </span>
                          <span className="font-medium text-foreground/90">{st.title}</span>
                        </li>
                      ))}
                    </ol>
                    <Link
                      to="/playbooks"
                      search={auditPb ? { open: auditPb.id } : {}}
                      className="shrink-0 text-[11px] font-medium text-primary hover:underline"
                    >
                      调整这套 SOP
                    </Link>
                  </div>
                </div>
              )}

              {data.sop.misroutedTunings.length > 0 && (
                <div className="rounded-xl border border-amber-500/35 bg-amber-500/5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      误分到 SOP 的单句习惯/工具规则（{data.sop.misroutedTunings.length} 条 · 扣 -{groupPenalty("misroutedTunings")} 分）
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      disabled={Boolean(busyKey)}
                      onClick={() =>
                        void runAction("retarget", async () => {
                          const r = await retargetFn({ data: { ids: data.sop.misroutedTunings.map((x) => x.id).slice(0, 50) } });
                          return `已将 ${r.updated} 条规则改归「记忆与偏好」`;
                        })
                      }
                    >
                      <Wrench className="size-3" />
                      一键改归「记忆与偏好」
                    </Button>
                  </div>
                  <ul className="mt-2 space-y-1 text-muted-foreground">
                    {data.sop.misroutedTunings.slice(0, 5).map((item) => (
                      <li key={item.id} className="truncate">
                        · {item.rule}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {data.knowledge.versionChains.length > 0 && (
                <div className="rounded-xl border border-border bg-background/70 p-3">
                  <p className="font-medium text-foreground">
                    知识库新旧版本演进链（{data.knowledge.versionChains.length} 组 · 扣 -{groupPenalty("versionChains")} 分）
                  </p>
                  <ul className="mt-2 space-y-2">
                    {data.knowledge.versionChains.slice(0, 4).map((chain) => (
                      <li key={chain.topicKey} className="rounded-lg border border-border/70 bg-card p-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-foreground">
                            保留最新真源：《{chain.canonical.title}》
                            {chain.canonical.category ? `（${chain.canonical.category}）` : ""}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              void runAction(`chain:${chain.topicKey}`, async () => {
                                const r = await trashOldFn({ data: { ids: chain.superseded.map((s) => s.id).slice(0, 50) } });
                                return `已将 ${r.trashed} 份旧稿移入知识库回收站（可随时恢复）`;
                              })
                            }
                          >
                            <Trash2 className="size-3" />
                            旧版移入回收站（{chain.superseded.length}）
                          </Button>
                        </div>
                        <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                          {chain.superseded.slice(0, 3).map((old) => (
                            <li key={old.id}>
                              旧稿：《{old.title}》{old.category ? ` · ${old.category}` : ""} — {old.reason}
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(data.sop.singleStepSops.length > 0 ||
                data.sop.specificNamedSops.length > 0 ||
                data.sop.duplicateSops.length > 0 ||
                overfragmentedSops.length > 0) && (
                <div className="rounded-xl border border-border bg-background/70 p-3" data-testid="audit-sop-structure-card">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      SOP 结构与命名提醒（{data.sop.singleStepSops.length + data.sop.specificNamedSops.length + data.sop.duplicateSops.length + overfragmentedSops.length} 项 · 扣 -{groupPenalty("singleStepSops", "specificNamedSops", "duplicateSops", "overfragmentedSops")} 分）
                    </span>
                    <Link to="/playbooks" className="text-primary hover:underline">
                      去业务 SOP 处理
                    </Link>
                  </div>
                  <ul className="mt-2 space-y-1.5 text-muted-foreground">
                    {data.sop.singleStepSops.slice(0, 4).map((s) => (
                      <li key={s.id} className="flex flex-wrap items-center justify-between gap-2">
                        <span>· 「{s.title}」仅有 1 步，适合转为通用 Skill</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px]"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction(`sop2skill:${s.id}`, async () => {
                              const r = await convertSopFn({ data: { playbookId: s.id, removeSop: false, overwrite: false } });
                              return `已将「${s.title}」转为 Skill「${r.skillName}」（原 SOP 已保留）`;
                            })
                          }
                        >
                          <Sparkles className="size-3" />
                          一键转为 Skill
                        </Button>
                      </li>
                    ))}
                    {data.sop.specificNamedSops.slice(0, 3).map((s) => (
                      <li key={s.id}>· 「{s.title}」含具体日期/场次，建议改为通用名「{s.suggested}」</li>
                    ))}
                    {data.sop.duplicateSops.slice(0, 3).map((g) => (
                      <li key={g.normalized}>· 疑似重名 SOP：{g.items.map((x) => `「${x.title}」`).join(" / ")}</li>
                    ))}
                    {overfragmentedSops.slice(0, 4).map((o) => (
                      <li key={`overfrag:${o.id}`} data-testid="audit-overfragmented-sop-item">
                        · 过细伪步骤 SOP：「{o.title}」— {o.reason}（去 SOP 编辑合并连续 AI 微操步）
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(data.skill.duplicateNames.length > 0 ||
                data.skill.brokenRefs.length > 0 ||
                data.skill.unusedSkills.length > 0 ||
                rigidPipelineSkills.length > 0) && (
                <div className="rounded-xl border border-border bg-background/70 p-3" data-testid="audit-skill-structure-card">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      Skill 重复与引用提醒（重名 {data.skill.duplicateNames.length} 组 · 断链引用 {data.skill.brokenRefs.length} 处 · 未挂载 {data.skill.unusedSkills.length} 个{rigidPipelineSkills.length > 0 ? ` · 硬编排 ${rigidPipelineSkills.length} 个` : ""} · 扣 -{groupPenalty("duplicateNames", "brokenRefs", "unusedSkills", "rigidPipelineSkills")} 分）
                    </span>
                    <Link to="/skills" className="text-primary hover:underline">
                      去 Skill 库处理
                    </Link>
                  </div>
                  <ul className="mt-1.5 space-y-1 text-muted-foreground">
                    {data.skill.duplicateNames.slice(0, 3).map((g) => (
                      <li key={g.normalized}>
                        · 疑似重名：{g.items.map((x) => `「${x.name}」`).join(" / ")}
                      </li>
                    ))}
                    {data.skill.brokenRefs.slice(0, 3).map((b, idx) => (
                      <li key={`${b.playbookId}:${b.skillId}:${idx}`}>
                        · SOP「{b.playbookTitle}」步骤「{b.stepTitle}」引用的 Skill「{b.skillName}」已不存在
                      </li>
                    ))}
                    {data.skill.unusedSkills.slice(0, 3).map((u) => (
                      <li key={u.id}>· 未被任何 SOP 或活跃任务挂载：「{u.name}」</li>
                    ))}
                    {rigidPipelineSkills.slice(0, 4).map((r) => (
                      <li key={`rigid:${r.id}`} data-testid="audit-rigid-skill-item">
                        · 硬编排 Skill：「{r.name}」— {r.reasons[0] ?? "缺少目标与参考路径声明"}（去 Skill 板块补充目标与参考路径声明）
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(data.knowledge.folderAnomalies.parallelFolders.length > 0 ||
                data.knowledge.folderAnomalies.rootStrays.length > 0 ||
                (data.knowledge.folderAnomalies.emptyFolders?.length ?? 0) > 0 ||
                (data.knowledge.ambiguousTitles?.length ?? 0) > 0) && (
                <div className="rounded-xl border border-border bg-background/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      目录与命名提醒（平行目录 {data.knowledge.folderAnomalies.parallelFolders.length} 组 · 空目录 {data.knowledge.folderAnomalies.emptyFolders?.length ?? 0} 个 · 缺日期/场次命名 {data.knowledge.ambiguousTitles?.length ?? 0} 份 · 未归类 {data.knowledge.folderAnomalies.rootStrays.length} 份 · 扣 -{groupPenalty("parallelFolders", "emptyFolders", "ambiguousTitles", "rootStrays")} 分）
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {(data.knowledge.folderAnomalies.emptyFolders?.length ?? 0) > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid="audit-card-clean-empty-folders"
                          className="h-7 px-2.5 text-xs"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction("cleanEmptyFolders", async () => {
                              const r = await cleanEmptyFn({
                                data: { paths: (data.knowledge.folderAnomalies.emptyFolders ?? []).slice(0, 50) },
                              });
                              return `已清理 ${r.removed.length} 个零文件空目录`;
                            })
                          }
                        >
                          <Trash2 className="size-3" />
                          一键清理空目录
                        </Button>
                      )}
                      <Link to="/materials" className="text-primary hover:underline">
                        去知识库整理 / AI 命名
                      </Link>
                    </div>
                  </div>
                  {data.knowledge.folderAnomalies.parallelFolders.slice(0, 3).map((p, i) => (
                    <p key={`pf:${i}`} className="mt-1 text-muted-foreground">
                      · 「{p.duplicate}」与「{p.primary}」疑似重复（{p.reason}）
                    </p>
                  ))}
                  {(data.knowledge.folderAnomalies.emptyFolders?.length ?? 0) > 0 && (
                    <p className="mt-1 text-muted-foreground">
                      · 零文件冗余空目录：{(data.knowledge.folderAnomalies.emptyFolders ?? []).slice(0, 5).map((f) => `「${f}」`).join("、")}
                    </p>
                  )}
                  {(data.knowledge.ambiguousTitles ?? []).slice(0, 3).map((a) => (
                    <p key={`am:${a.id}`} className="mt-1 text-muted-foreground">
                      · 缺日期/场次：《{a.title}》— {a.reason}
                    </p>
                  ))}
                </div>
              )}

              {(data.tasks.duplicateTasks?.length ?? 0) > 0 && (
                <div className="rounded-xl border border-border bg-background/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      同主题重复旧任务（{data.tasks.duplicateTasks?.length ?? 0} 组 · 扣 -{groupPenalty("duplicateTasks")} 分）
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2.5 text-xs"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction("archiveDupTasks", async () => {
                            const groups = data.tasks.duplicateTasks ?? [];
                            const ids = groups.flatMap((g) => g.duplicates.map((d) => d.id)).slice(0, 50);
                            const reparentMap = Object.fromEntries(groups.flatMap((g) => g.duplicates.map((d) => [d.id, g.keep.id] as const)));
                            const r = await cleanDupTasksFn({ data: { ids, mode: "archive", reparentMap } });
                            return `已保留最新任务，并将 ${r.cleaned} 条重复旧卡安全归档`;
                          })
                        }
                      >
                        <Archive className="size-3" />
                        保留最新·归档旧卡
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 border-destructive/40 px-2.5 text-xs text-destructive hover:bg-destructive/10"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction("deleteDupTasks", async () => {
                            const groups = data.tasks.duplicateTasks ?? [];
                            const ids = groups.flatMap((g) => g.duplicates.map((d) => d.id)).slice(0, 50);
                            const reparentMap = Object.fromEntries(groups.flatMap((g) => g.duplicates.map((d) => [d.id, g.keep.id] as const)));
                            const r = await cleanDupTasksFn({ data: { ids, mode: "delete", reparentMap } });
                            return `已保留最新任务，并删除 ${r.cleaned} 条重复旧卡（知识库已保留）`;
                          })
                        }
                      >
                        <Trash2 className="size-3" />
                        删除旧卡
                      </Button>
                    </div>
                  </div>
                  <ul className="mt-2 space-y-1 text-muted-foreground">
                    {(data.tasks.duplicateTasks ?? []).slice(0, 5).map((g) => (
                      <li key={g.key} className="truncate">
                        · [{g.dateLabel}] 保留「{g.keep.title}」← 清理 {g.duplicates.map((d) => `「${d.title}」`).join("、")}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(data.tasks.namingIssues?.length ?? 0) > 0 && (
                <div className="rounded-xl border border-border bg-background/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      任务标题不规范提醒（{data.tasks.namingIssues?.length ?? 0} 条 · 扣 -{groupPenalty("taskNamingIssues")} 分）
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      disabled={Boolean(busyKey)}
                      onClick={() =>
                        void runAction("fixTaskTitles", async () => {
                          const items = (data.tasks.namingIssues ?? []).slice(0, 100).map((it) => ({ id: it.id, title: it.suggestedTitle }));
                          const r = await fixTaskTitlesFn({ data: { items } });
                          return `已按统一命名规范更正 ${r.updated} 条任务标题`;
                        })
                      }
                    >
                      <Sparkles className="size-3" />
                      一键按规范改名（{data.tasks.namingIssues?.length ?? 0}）
                    </Button>
                  </div>
                  <ul className="mt-2 space-y-1 text-muted-foreground">
                    {(data.tasks.namingIssues ?? []).slice(0, 5).map((it) => (
                      <li key={it.id} className="truncate">
                        · 「{it.title}」→「{it.suggestedTitle}」（{it.reasonText}）
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {((data.tasks.coarseSchedules?.length ?? 0) > 0 || (data.tasks.scheduleOverlaps?.length ?? 0) > 0) && (
                <div className="rounded-xl border border-border bg-background/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      小时排期颗粒度提醒（排期太泛/缺小时 {data.tasks.coarseSchedules?.length ?? 0} 条 · 小时撞车 {data.tasks.scheduleOverlaps?.length ?? 0} 处 · 扣 -{groupPenalty("coarseSchedules", "scheduleOverlaps")} 分）
                    </span>
                    <Link
                      to="/tasks"
                      search={{ mode: "gantt" }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      去甘特小时视图细化
                      <ArrowRight className="size-3" />
                    </Link>
                  </div>
                  <ul className="mt-2 space-y-1 text-muted-foreground">
                    {(data.tasks.coarseSchedules ?? []).slice(0, 5).map((it) => (
                      <li key={it.id} className="truncate">
                        · 「{it.title}」（{it.reasonText}）
                      </li>
                    ))}
                    {(data.tasks.scheduleOverlaps ?? []).slice(0, 3).map((ov) => (
                      <li key={ov.key} className="truncate">
                        · [{ov.dateKey} {ov.overlapWindow}] 撞车：「{ov.a.title}」与「{ov.b.title}」
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(data.tasks.scheduleRationality?.length ?? 0) > 0 && (
                <div
                  data-testid="audit-schedule-rationality"
                  className="rounded-xl border border-border bg-background/70 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      排期合理性提醒（{data.tasks.scheduleRationality?.length ?? 0} 条
                      {groupPenalty("scheduleRationality") > 0 ? ` · 扣 -${groupPenalty("scheduleRationality")} 分` : " · 优化建议"}）
                    </span>
                    <Link
                      to="/tasks"
                      search={{ mode: "gantt" }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      去甘特小时视图调整
                      <ArrowRight className="size-3" />
                    </Link>
                  </div>
                  <ul className="mt-2 space-y-1 text-muted-foreground">
                    {(data.tasks.scheduleRationality ?? []).slice(0, 5).map((sr, idx) => (
                      <li key={`${sr.kind}:${sr.dateKey}:${idx}`} className="leading-relaxed">
                        · {sr.severity === "warn" ? "⚠️" : "💡"} [{sr.dateKey}] {sr.detail} — {sr.suggestion}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(data.tasks.orphanTaskMetaIds.length > 0 ||
                data.tasks.danglingParentTaskIds.length > 0 ||
                data.tasks.staleWorkingTasks.length > 0 ||
                data.tasks.staleDraftTasks.length > 0) && (
                <div className="rounded-xl border border-border bg-background/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      任务元数据与执行锁提醒（孤儿配置 {data.tasks.orphanTaskMetaIds.length} · 断链父子 {data.tasks.danglingParentTaskIds.length} · 超时锁 {data.tasks.staleWorkingTasks.length} · 滞留草稿 {data.tasks.staleDraftTasks.length} · 扣 -{groupPenalty("orphanTaskMetaIds", "danglingParentTaskIds", "staleWorkingTasks", "staleDraftTasks")} 分）
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
              {(data.tasks.orphanTaskMetaIds.length > 0 || data.tasks.danglingParentTaskIds.length > 0) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction("cleanMeta", async () => {
                              const r = await cleanMetaFn();
                              return `已清理 ${r.cleaned} 条残留任务排期元数据`;
                            })
                          }
                        >
                          <Wrench className="size-3" />
                          清理残留元数据
                        </Button>
                      )}
                      {data.tasks.staleWorkingTasks.length > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction("releaseLocks", async () => {
                              const r = await cleanupTasksFn({
                                data: { ids: data.tasks.staleWorkingTasks.map((t) => t.id).slice(0, 50), mode: "release_lock" },
                              });
                              return `已释放 ${r.releasedIds.length} 件任务的超时锁`;
                            })
                          }
                        >
                          <Unlock className="size-3" />
                          释放超时锁
                        </Button>
                      )}
                      {staleTaskIds.length > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction("archiveStaleTasks", async () => {
                              const r = await cleanupTasksFn({
                                data: { ids: staleTaskIds.slice(0, 50), mode: "archive" },
                              });
                              return `已归档 ${r.updated} 件滞留/卡住任务`;
                            })
                          }
                        >
                          <Archive className="size-3" />
                          归档滞留/卡住任务
                        </Button>
                      )}
                    </div>
                  </div>
                  {(data.tasks.staleWorkingTasks.length > 0 || data.tasks.staleDraftTasks.length > 0) && (
                    <ul className="mt-2 space-y-1 text-muted-foreground">
                      {data.tasks.staleWorkingTasks.slice(0, 3).map((t) => (
                        <li key={`w:${t.id}`} className="truncate">
                          · 执行锁超时：「{t.title}」（步骤 {t.working}）
                        </li>
                      ))}
                      {data.tasks.staleDraftTasks.slice(0, 3).map((t) => (
                        <li key={`d:${t.id}`} className="truncate">
                          · 滞留 {t.ageDays} 天未推进：「{t.title}」
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// 挂载在「工作台健康治理与提分」SOP 修复任务顶部的实时闭环条：
// 让机主在任务页里对照 AI 修复意见时，可就地展开逐项确认处置并当场复测最新健康分，真正打通「低分 → 意见 → 统一修复 → 复测达标」闭环。
export function AuditRepairLoopStrip() {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const { data, isFetching, refetch } = useWorkbenchAudit(true);
  const retargetFn = useServerFn(retargetMisroutedTuningsFn);
  const cleanMetaFn = useServerFn(cleanOrphanTaskMetaFn);
  const cleanEmptyFn = useServerFn(cleanEmptyFoldersFn);
  const trashOldFn = useServerFn(supersedeOldKnowledgeDocFn);
  const convertSopFn = useServerFn(convertAuditSopToSkillFn);
  const cleanupTasksFn = useServerFn(cleanupStaleTasksFn);
  const fixTaskTitlesFn = useServerFn(applyTaskTitleFixesFn);
  const cleanDupTasksFn = useServerFn(cleanDuplicateTasksFn);
  const [open, setOpen] = useState(false);
  const [busyKey, setBusyKey] = useState("");

  if (!data) return null;
  const proj = data.repairProjection ?? projectAuditRepair(data);
  const staleTaskIds = [
    ...new Set([
      ...data.tasks.staleWorkingTasks.map((t) => t.id),
      ...data.tasks.staleDraftTasks.map((t) => t.id),
    ]),
  ];
  const oldDocIds = [...new Set(data.knowledge.versionChains.flatMap((c) => c.superseded.map((s) => s.id)))];

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyKey(key);
    try {
      const msg = await fn();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["workbench-audit"] }),
        qc.invalidateQueries({ queryKey: ["saved-skills"] }),
        wb.refresh(),
      ]);
      toast.success(msg);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "处置未成功，请稍后重试");
    } finally {
      setBusyKey("");
    }
  };

  return (
    <div
      data-testid="audit-repair-loop-strip"
      className={`mt-3 rounded-2xl border px-3.5 py-2.5 text-xs ${
        data.totalIssues === 0
          ? "border-emerald-500/35 bg-emerald-500/10"
          : "border-primary/30 bg-primary-soft/35"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ShieldCheck className={`size-4 shrink-0 ${data.totalIssues === 0 ? "text-emerald-600" : "text-primary"}`} />
          <span className="font-semibold text-foreground">
            {data.totalIssues === 0
              ? "✅ 实时健康度 100 / 100 · 本次提分闭环已完成"
              : `实时健康度 ${data.healthScore} / 100 → 目标 ${proj.projectedScore} / 100（还剩 ${data.totalIssues} 项待处理）`}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {data.totalIssues > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="audit-loop-actions-toggle"
              className="h-7 bg-background/85 px-2.5 text-xs"
              onClick={() => setOpen((v) => !v)}
            >
              <Wrench className="size-3" />
              统一执行处置
              {open ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="audit-loop-recheck"
            className="h-7 bg-background/85 px-2.5 text-xs"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <RefreshCw className={`size-3 ${isFetching ? "animate-spin" : ""}`} />
            复测健康分
          </Button>
          <Link
            to="/settings"
            hash="workbench-audit"
            className="inline-flex items-center gap-1 px-1.5 font-medium text-primary hover:underline"
          >
            自检详情
            <ArrowRight className="size-3" />
          </Link>
        </div>
      </div>

      {open && data.totalIssues > 0 && (
        <div className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5" data-testid="audit-loop-actions-panel">
          <p className="text-[11px] text-muted-foreground">
            对照下方 SOP 修复意见确认后，可在这里按项点击安全执行（每次点完自动复测实时健康分；目录合并与 Skill 挂载可点右侧直达对应板块）：
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {data.sop.misroutedTunings.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("retarget", async () => {
                    const r = await retargetFn({ data: { ids: data.sop.misroutedTunings.map((x) => x.id).slice(0, 50) } });
                    return `已将 ${r.updated} 条误分规则改归「记忆与偏好」`;
                  })
                }
              >
                <Wrench className="size-3" />
                改归记忆偏好（{data.sop.misroutedTunings.length}）
              </Button>
            )}
            {oldDocIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("trash-old", async () => {
                    const r = await trashOldFn({ data: { ids: oldDocIds.slice(0, 50) } });
                    return `已将 ${r.trashed} 份演进旧稿移入回收站（可随时恢复）`;
                  })
                }
              >
                <Trash2 className="size-3" />
                演进旧稿移入回收站（{oldDocIds.length}）
              </Button>
            )}
            {data.sop.singleStepSops.slice(0, 2).map((s) => (
              <Button
                key={s.id}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction(`convert:${s.id}`, async () => {
                    const r = await convertSopFn({ data: { playbookId: s.id, removeSop: false, overwrite: false } });
                    return `已将单步 SOP「${s.title}」转为 Skill「${r.skillName}」`;
                  })
                }
              >
                <Sparkles className="size-3" />
                转 Skill「{s.title.slice(0, 10)}」
              </Button>
            ))}
            {(data.tasks.orphanTaskMetaIds.length > 0 || data.tasks.danglingParentTaskIds.length > 0) && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("clean-meta", async () => {
                    const r = await cleanMetaFn();
                    return `已清理 ${r.cleaned} 条残留任务排期元数据`;
                  })
                }
              >
                <Wrench className="size-3" />
                清理残留元数据
              </Button>
            )}
            {data.tasks.staleWorkingTasks.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("release-locks", async () => {
                    const r = await cleanupTasksFn({
                      data: { ids: data.tasks.staleWorkingTasks.map((t) => t.id).slice(0, 50), mode: "release_lock" },
                    });
                    return `已释放 ${r.releasedIds.length} 件任务的超时锁`;
                  })
                }
              >
                <Unlock className="size-3" />
                释放超时锁（{data.tasks.staleWorkingTasks.length}）
              </Button>
            )}
            {(data.tasks.namingIssues?.length ?? 0) > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("fix-task-titles", async () => {
                    const items = (data.tasks.namingIssues ?? []).slice(0, 100).map((it) => ({ id: it.id, title: it.suggestedTitle }));
                    const r = await fixTaskTitlesFn({ data: { items } });
                    return `已按统一命名规范更正 ${r.updated} 条任务标题`;
                  })
                }
              >
                <Sparkles className="size-3" />
                任务规范改名（{data.tasks.namingIssues?.length ?? 0}）
              </Button>
            )}
            {(data.tasks.duplicateTasks?.length ?? 0) > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("archive-dup-tasks", async () => {
                    const groups = data.tasks.duplicateTasks ?? [];
                    const ids = groups.flatMap((g) => g.duplicates.map((d) => d.id)).slice(0, 50);
                    const reparentMap = Object.fromEntries(groups.flatMap((g) => g.duplicates.map((d) => [d.id, g.keep.id] as const)));
                    const r = await cleanDupTasksFn({ data: { ids, mode: "archive", reparentMap } });
                    return `已保留最新任务，并将 ${r.cleaned} 条重复旧卡安全归档`;
                  })
                }
              >
                <Archive className="size-3" />
                归档重复旧任务（{data.tasks.duplicateTasks?.reduce((n, g) => n + g.duplicates.length, 0) ?? 0}）
              </Button>
            )}
            {staleTaskIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("archive-stale", async () => {
                    const r = await cleanupTasksFn({ data: { ids: staleTaskIds.slice(0, 50), mode: "archive" } });
                    return `已安全归档 ${r.updated} 件滞留/卡住任务`;
                  })
                }
              >
                <Archive className="size-3" />
                归档滞留任务（{staleTaskIds.length}）
              </Button>
            )}
            {(data.knowledge.folderAnomalies.emptyFolders?.length ?? 0) > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-background px-2.5 text-xs"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction("clean-empty-folders", async () => {
                    const r = await cleanEmptyFn({
                      data: { paths: (data.knowledge.folderAnomalies.emptyFolders ?? []).slice(0, 50) },
                    });
                    return `已清理 ${r.removed.length} 个零文件空目录`;
                  })
                }
              >
                <Trash2 className="size-3" />
                清理空目录（{data.knowledge.folderAnomalies.emptyFolders?.length ?? 0}）
              </Button>
            )}
            {(data.knowledge.folderAnomalies.parallelFolders.length > 0 ||
              data.knowledge.folderAnomalies.rootStrays.length > 0 ||
              (data.knowledge.ambiguousTitles?.length ?? 0) > 0) && (
              <Link
                to="/materials"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-primary hover:border-primary/50"
              >
                去知识库整理 / AI 命名（{data.knowledge.folderAnomalies.parallelFolders.length + data.knowledge.folderAnomalies.rootStrays.length + (data.knowledge.ambiguousTitles?.length ?? 0)}）
                <ArrowRight className="size-3" />
              </Link>
            )}
            {data.counts.skill > 0 && (
              <Link
                to="/skills"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-primary hover:border-primary/50"
              >
                去 Skill 库处理（{data.counts.skill}）
                <ArrowRight className="size-3" />
              </Link>
            )}
            {(data.sop.specificNamedSops.length > 0 ||
              data.sop.duplicateSops.length > 0 ||
              (data.sop.overfragmentedSops?.length ?? 0) > 0) && (
              <Link
                to="/playbooks"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-primary hover:border-primary/50"
              >
                去业务 SOP 改名/合并
                <ArrowRight className="size-3" />
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
