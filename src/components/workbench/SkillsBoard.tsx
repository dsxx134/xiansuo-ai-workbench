// Skill 板块：账号里保存的 Skill（粘贴或上传说明，各种登录方式都能用）+ 本机版接入的电脑文件夹。Skill 只当作规范资料读，不运行脚本。
import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { AlertTriangle, FileUp, LayoutGrid, Loader2, Pencil, Plus, ScrollText, Search, SlidersHorizontal, Sparkles, Table2, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CascadeGroupBar, FilterSelect, GroupSectionHeader, SaveViewButton, SortControl } from "@/components/workbench/BoardToolbar";
import { useBoardView } from "@/hooks/use-board-view";
import { useAuth } from "@/lib/auth-context";
import {
  BOARD_MODE_LABEL, NO_SKILL_FILTER, SKILL_GROUP_DIMS, SKILL_GROUP_LABEL, SKILL_SORT_KEYS, SKILL_SORT_LABEL,
  filterSkills, flattenBoardGroups, groupSkillsNested, skillBoardViewPref, sortSkills,
  type SkillRowMeta, type SkillSizeFilter,
} from "@/lib/board-filters";
import { analyzeSkillStructure, REFERENCE_PATH_NOTICE, SKILL_GOAL_LOOP_TEMPLATE, type RigidSkillIssue } from "@/lib/goal-loop-contract";
import { SKILL_MAX_CHARS, skillRefKey, skillRefSchema, type SkillRef } from "@/lib/skills";
import { deleteSkillFn, getSavedSkillFn, getSavedSkillsFn, saveSkillFn, type SavedSkill } from "@/lib/skills.functions";
import { useMethodologyStore, useSessionStore, useTuningStore, useUiPanelStore } from "@/lib/workbench-store";
import { ConfirmDelete } from "./ConfirmDelete";
import { LocalSkillsCard } from "./LocalSkillsCard";
import { notifySkillPeers } from "./StepSkillsField";
import { useWorkbenchAudit } from "./WorkbenchAuditCard";

export function useSavedSkills() {
  const { user } = useAuth();
  const fetchSkills = useServerFn(getSavedSkillsFn);
  return useQuery<SavedSkill[]>({ queryKey: ["saved-skills"], queryFn: () => fetchSkills(), enabled: Boolean(user), staleTime: 30_000 });
}

// 每个 Skill 被哪些 SOP 的哪一步引用（只看各 SOP 当前这一版）。
export function useSkillUsage(): { byStep: Map<string, string[]>; bySop: Map<string, string[]> } {
  const { playbooks, versions } = useMethodologyStore();
  return useMemo(() => {
    const byStep = new Map<string, string[]>();
    const bySop = new Map<string, string[]>();
    for (const p of playbooks) {
      const v = versions.find((x) => x.playbook_id === p.id && x.version === p.current_version);
      const steps: unknown[] = Array.isArray(v?.steps) ? v.steps : [];
      steps.forEach((raw, i) => {
        if (typeof raw !== "object" || raw === null) return;
        const obj = raw as { skill?: unknown; skills?: unknown };
        const refs: SkillRef[] = [];
        if (Array.isArray(obj.skills)) {
          for (const item of obj.skills) {
            const parsed = skillRefSchema.safeParse(item);
            if (parsed.success) refs.push(parsed.data);
          }
        }
        const single = skillRefSchema.safeParse(obj.skill ?? null);
        if (single.success) refs.push(single.data);
        const seen = new Set<string>();
        for (const r of refs) {
          const key = skillRefKey(r);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          byStep.set(key, [...(byStep.get(key) ?? []), `${p.title} · 第 ${i + 1} 步`]);
          const prevSops = bySop.get(key) ?? [];
          if (!prevSops.includes(p.title)) bySop.set(key, [...prevSops, p.title]);
        }
      });
    }
    return { byStep, bySop };
  }, [playbooks, versions]);
}

const EMPTY = { id: "", name: "", content: "" };

export function SkillsBoard() {
  const { mode } = useAuth();
  const { mask } = useSessionStore();
  const { memories } = useTuningStore();
  const { viewPrefs, saveViewPref } = useUiPanelStore();
  const qc = useQueryClient();
  const { data: saved, isLoading } = useSavedSkills();
  const { data: audit } = useWorkbenchAudit();
  const { byStep: usage, bySop: sopUsage } = useSkillUsage();
  const rigidSkillById = useMemo(() => {
    const map = new Map<string, RigidSkillIssue>();
    for (const item of audit?.skill?.rigidPipelineSkills ?? []) {
      map.set(item.id, item);
    }
    return map;
  }, [audit?.skill?.rigidPipelineSkills]);
  const save = useServerFn(saveSkillFn);
  const remove = useServerFn(deleteSkillFn);
  const read = useServerFn(getSavedSkillFn);
  const fileRef = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState<typeof EMPTY | null>(null);
  const [confirmTemplateReplace, setConfirmTemplateReplace] = useState(false);
  const [opening, setOpening] = useState("");
  const bv = useBoardView(skillBoardViewPref, {
    savedPref: viewPrefs?.skills,
    onSavePref: (nextPref) => saveViewPref("skills", nextPref),
    onSaved: (m) => toast.success(`已保存 Skill「${BOARD_MODE_LABEL[m]}」规则（不影响其他视图）`),
    onReset: (m) => toast.success(`已清除 Skill「${BOARD_MODE_LABEL[m]}」的保存规则`),
  });
  const {
    mode: view,
    switchMode: switchView,
    groupDims,
    setGroupDims,
    groupDesc,
    setGroupDesc,
    sortKey,
    setSortKey,
    sortDesc,
    setSortDesc,
    filter,
    setFilter,
    resetFilter,
    showFilters,
    setShowFilters,
    filterCount,
    normalizedSaved,
    prefDirty,
    savingPref,
    saveView,
    resetView,
  } = bv;

  const skillMetaList: SkillRowMeta[] = useMemo(() => (saved ?? []).map((s) => {
    const key = skillRefKey({ id: s.id, name: s.name });
    const usedBySteps = usage.get(key) ?? [];
    const usedBySops = sopUsage.get(key) ?? [];
    const pendingTuning = memories.filter((m) => m.status === "pending" && m.target === "skill" && (m.target_ref === s.id || m.target_ref === s.name)).length;
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      chars: s.chars,
      updatedAt: s.updatedAt,
      usedBySteps,
      usedBySops,
      pendingTuning,
    };
  }), [saved, usage, sopUsage, memories]);

  const allSops = useMemo(
    () => [...new Set(skillMetaList.flatMap((s) => s.usedBySops))].sort((a, b) => a.localeCompare(b, "zh")),
    [skillMetaList],
  );
  const savedById = new Map((saved ?? []).map((s) => [s.id, s]));
  const filteredMeta = sortSkills(filterSkills(skillMetaList, filter), sortKey, sortDesc);
  const visibleSkills = filteredMeta.map((m) => savedById.get(m.id)).filter((s): s is SavedSkill => !!s);
  const metaById = new Map(skillMetaList.map((m) => [m.id, m]));
  const groupedSections = groupDims.length > 0
    ? flattenBoardGroups(groupSkillsNested(filteredMeta, groupDims, groupDesc)).map((g) => ({
        key: g.key,
        path: g.path,
        skills: g.items.map((m) => savedById.get(m.id)).filter((s): s is SavedSkill => !!s),
      }))
    : null;
  const saving = useMutation({
    mutationFn: (f: typeof EMPTY) => save({ data: { ...(f.id ? { id: f.id } : {}), name: f.name, content: f.content } }),
    onSuccess: (r) => {
      toast.success(`已保存 Skill「${r.name}」`);
      setForm(null);
      void qc.invalidateQueries({ queryKey: ["saved-skills"] });
      void qc.invalidateQueries({ queryKey: ["workbench-audit"] });
      notifySkillPeers();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "没有保存成功"),
  });
  const handleDeleteSkill = async (id: string) => {
    await remove({ data: { id } });
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["saved-skills"] }),
      qc.invalidateQueries({ queryKey: ["workbench-audit"] }),
    ]);
    notifySkillPeers();
    if (form?.id === id) setForm(null);
    toast.success("已删除");
    return true;
  };
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > SKILL_MAX_CHARS * 4) { toast.error("这个文件太大了，Skill 说明请控制在 25 万字以内"); return; }
    const text = (await file.text()).replace(/\u0000/g, "");
    if (!text.trim()) { toast.error("文件里没有读到文字"); return; }
    setForm((f) => ({ id: f?.id ?? "", name: f?.name ?? "", content: text.slice(0, SKILL_MAX_CHARS) }));
    toast.success("已读入文件内容，看一眼再保存");
  };
  const edit = async (id: string) => {
    setOpening(id);
    try {
      const s = await read({ data: { id } });
      setConfirmTemplateReplace(false);
      setForm({ id: s.id, name: s.name, content: s.content });
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    catch (e) { toast.error(e instanceof Error ? e.message : "没有打开成功"); }
    finally { setOpening(""); }
  };
  const formAnalysis = useMemo(() => analyzeSkillStructure(form?.content ?? ""), [form?.content]);
  const hasReferenceNoticeText = Boolean(form && (form.content.includes(REFERENCE_PATH_NOTICE) || formAnalysis.hasReferencePathNotice));
  const appendReferenceNotice = () => {
    if (!form) return;
    if (form.content.includes(REFERENCE_PATH_NOTICE)) return;
    const trimmedEnd = form.content.trimEnd();
    const next = trimmedEnd ? `${trimmedEnd}\n\n${REFERENCE_PATH_NOTICE}\n` : `${REFERENCE_PATH_NOTICE}\n`;
    setForm({ ...form, content: next.slice(0, SKILL_MAX_CHARS) });
    setConfirmTemplateReplace(false);
    toast.success("已补充「仅供参考路径」声明，确认无误后点保存");
  };
  const applyGoalLoopTemplate = (force = false) => {
    if (!form) return;
    if (!force && form.content.trim() && form.content.trim() !== SKILL_GOAL_LOOP_TEMPLATE.trim()) {
      setConfirmTemplateReplace(true);
      return;
    }
    setForm({ ...form, content: SKILL_GOAL_LOOP_TEMPLATE });
    setConfirmTemplateReplace(false);
    toast.success("已填入目标优先模板，按你的业务改完再保存");
  };
  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-border bg-card p-5" aria-label="添加 Skill">
        {form ? (
          <form onSubmit={(e) => { e.preventDefault(); if (form.content.trim()) saving.mutate(form); }}>
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-semibold">{form.id ? "查看 / 修改 Skill" : "添加 Skill"}</h2>
              <button type="button" aria-label="收起" onClick={() => { setConfirmTemplateReplace(false); setForm(null); }} className="rounded-md p-1 text-muted-foreground hover:bg-muted"><X className="size-4" /></button>
            </div>
            <label className="mt-3 block text-sm">名称<span className="ml-1 text-xs text-muted-foreground">（可不填，会从说明开头取）</span>
              <Input aria-label="Skill 名称" value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：朋友圈口语化写法" className="mt-1" />
            </label>
            <label className="mt-3 block text-sm">Skill 说明
              <Textarea aria-label="Skill 说明" value={form.content} onChange={(e) => { setConfirmTemplateReplace(false); setForm({ ...form, content: e.target.value.slice(0, SKILL_MAX_CHARS) }); }} placeholder="把 SKILL.md 的内容粘贴到这里，或点下面的按钮上传文件…" className="mt-1 min-h-56 font-mono text-xs leading-relaxed" />
            </label>
            {formAnalysis.isRigidPipeline && (
              <div
                data-testid="skill-rigid-pipeline-hint"
                className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <AlertTriangle className="size-3.5 shrink-0" />
                  <span>
                    {!formAnalysis.hasReferencePathNotice
                      ? "检测到多条顺序步骤但缺少「仅供参考路径」声明，AI 遇小报错易误判阻塞"
                      : "已含参考路径声明，建议再补上「目标」与「交付前验收标准」小节，方便 AI 交稿前先自检"}
                  </span>
                </span>
                {!formAnalysis.hasReferencePathNotice && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="skill-append-reference-notice"
                    className="h-7 border-amber-500/40 bg-background/85 px-2.5 text-xs"
                    onClick={appendReferenceNotice}
                  >
                    <Sparkles className="size-3" />
                    一键补充参考路径声明
                  </Button>
                )}
              </div>
            )}
            {confirmTemplateReplace && (
              <div
                data-testid="skill-template-confirm"
                className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
              >
                <span>当前已有内容，套用模板会替换当前草稿（点保存后才正式生效）。</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {!hasReferenceNoticeText && (
                    <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={appendReferenceNotice}>
                      不覆盖，只补参考路径声明
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="secondary" data-testid="skill-template-confirm-replace" className="h-7 px-2.5 text-xs" onClick={() => applyGoalLoopTemplate(true)}>
                    确认替换为模板
                  </Button>
                  <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setConfirmTemplateReplace(false)}>
                    取消
                  </Button>
                </div>
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={!form.content.trim() || saving.isPending}>{saving.isPending ? <Loader2 className="size-4 animate-spin" /> : null}保存</Button>
              <input ref={fileRef} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" aria-label="选择 Skill 说明文件" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ""; void pick(f); }} />
              <Button type="button" variant="outline" onClick={() => fileRef.current?.click()}><FileUp className="size-4" />上传 SKILL.md</Button>
              <Button type="button" variant="outline" data-testid="skill-apply-template" onClick={() => applyGoalLoopTemplate(false)}>
                <Sparkles className="size-4" />
                套用目标优先模板
              </Button>
              {form.content.trim().length > 0 && !form.content.includes(REFERENCE_PATH_NOTICE) && (
                <Button type="button" variant="outline" data-testid="skill-quick-reference-notice" onClick={appendReferenceNotice}>
                  补一句「仅供参考路径」声明
                </Button>
              )}
              <span className="text-xs text-muted-foreground">只保存文字，不保存文件本身；不会运行里面的脚本。</span>
            </div>
          </form>
        ) : (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><ScrollText className="size-5" /></span>
              <p className="min-w-0 text-sm text-muted-foreground">粘贴或上传一份 Skill 说明，存在你的账号下，只有你能看到。之后在业务 SOP 的每一步里可以引用一个。</p>
            </div>
            <Button className="w-full shrink-0 sm:w-auto" onClick={() => { setConfirmTemplateReplace(false); setForm(EMPTY); }}><Plus className="size-4" />添加 Skill</Button>
          </div>
        )}
      </section>

      <section aria-label="已保存的 Skill">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">
            已保存的 Skill
            {saved?.length ? (
              <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                {visibleSkills.length === saved.length ? `${saved.length} 个` : `${visibleSkills.length} / ${saved.length} 个`}
              </span>
            ) : null}
          </h2>
          {!!saved?.length && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <div className="inline-flex rounded-xl border border-border bg-card p-0.5 text-xs" role="tablist" aria-label="视图切换" data-testid="skill-view-switch">
                <button type="button" role="tab" aria-selected={view === "gallery"} onClick={() => switchView("gallery")} className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${view === "gallery" ? "bg-primary-soft text-primary" : "text-muted-foreground hover:text-foreground"}`}><LayoutGrid className="size-3.5" />画册</button>
                <button type="button" role="tab" aria-selected={view === "table"} onClick={() => switchView("table")} className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${view === "table" ? "bg-primary-soft text-primary" : "text-muted-foreground hover:text-foreground"}`}><Table2 className="size-3.5" />表格</button>
              </div>
              <SortControl
                value={sortKey}
                options={SKILL_SORT_KEYS}
                labels={SKILL_SORT_LABEL}
                desc={sortDesc}
                onChangeKey={setSortKey}
                onToggleDesc={() => setSortDesc((v) => !v)}
              />
              <button
                type="button"
                aria-pressed={filter.usage === "used"}
                onClick={() => setFilter((f) => ({ ...f, usage: f.usage === "used" ? "all" : "used" }))}
                className={`h-8 rounded-xl border px-2.5 transition-colors ${filter.usage === "used" ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}
              >
                仅已引用
              </button>
              <button
                type="button"
                aria-expanded={showFilters}
                data-testid="skill-filter-toggle"
                onClick={() => setShowFilters((v) => !v)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-xl border px-2.5 transition-colors ${showFilters || filterCount > 0 ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}
              >
                <SlidersHorizontal className="size-3.5" />
                <span>筛选{filterCount > 0 ? ` · ${filterCount}` : ""}</span>
              </button>
              <SaveViewButton
                hasSaved={!!normalizedSaved}
                dirty={prefDirty}
                saving={savingPref}
                viewLabel={BOARD_MODE_LABEL[view]}
                testId="skills-save-view"
                onSave={() => void saveView()}
                onReset={() => void resetView()}
              />
            </div>
          )}
        </div>

        {!!saved?.length && showFilters && (
          <div aria-label="Skill 筛选条件" data-testid="skill-filter-panel" className="mt-3 space-y-2.5 rounded-2xl border border-border bg-card/80 p-3.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <label className="relative w-full min-w-0 sm:min-w-48 sm:flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
                <input
                  aria-label="搜索 Skill"
                  value={filter.q ?? ""}
                  onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))}
                  placeholder="搜 Skill 名称、简介或引用它的 SOP…"
                  className="h-8 w-full rounded-xl border border-input bg-background pl-8 pr-2.5 text-xs outline-none focus:border-primary"
                />
              </label>
              <button
                type="button"
                aria-pressed={!!filter.onlyTunable}
                onClick={() => setFilter((f) => ({ ...f, onlyTunable: !f.onlyTunable }))}
                className={`h-8 rounded-xl border px-2.5 transition-colors ${filter.onlyTunable ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}
              >
                仅看有待调优
              </button>
              {filterCount > 0 && (
                <button type="button" onClick={resetFilter} className="inline-flex h-8 items-center gap-1 rounded-xl px-2 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-3.5" />清空筛选</button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-1" role="group" aria-label="按引用情况筛选">
                <span className="mr-0.5 text-muted-foreground">引用：</span>
                {([["all", "全部"], ["used", "已被引用"], ["unused", "暂未被引用"]] as const).map(([k, label]) => {
                  const on = (filter.usage ?? "all") === k;
                  return (
                    <button key={k} type="button" aria-pressed={on} onClick={() => setFilter((f) => ({ ...f, usage: k }))} className={`rounded-full border px-2.5 py-1 transition-colors ${on ? "border-primary bg-primary-soft font-medium text-primary" : "border-border bg-background text-muted-foreground hover:text-foreground"}`}>
                      {label}
                    </button>
                  );
                })}
              </div>
              <FilterSelect
                ariaLabel="按关联 SOP 筛选"
                value={filter.sop ?? ""}
                onValueChange={(v) => setFilter((f) => ({ ...f, sop: v }))}
                className="max-w-56"
                options={[
                  { value: "", label: "关联 SOP：全部" },
                  ...allSops.map((s) => ({ value: s, label: s })),
                  { value: NO_SKILL_FILTER, label: "未关联 SOP" },
                ]}
              />
              <FilterSelect
                ariaLabel="按篇幅筛选"
                value={filter.size ?? "all"}
                onValueChange={(v) => setFilter((f) => ({ ...f, size: v as SkillSizeFilter }))}
                options={[
                  { value: "all", label: "篇幅：全部" },
                  { value: "short", label: "精简（<1500 字）" },
                  { value: "medium", label: "中等（1500–8000 字）" },
                  { value: "long", label: "详尽（>8000 字）" },
                ]}
              />
            </div>
          </div>
        )}

        {!!saved?.length && (
          <div className="mt-3">
            <CascadeGroupBar
              dims={groupDims}
              allDims={SKILL_GROUP_DIMS}
              desc={groupDesc}
              labels={SKILL_GROUP_LABEL}
              onChangeDims={setGroupDims}
              onChangeDesc={setGroupDesc}
            />
          </div>
        )}

        {isLoading ? <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取…</p>
          : !saved?.length ? <p className="mt-3 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground">还没有 Skill。点上面的「添加 Skill」，把你常用的做事规范存进来。</p>
          : visibleSkills.length === 0 ? (
            <div className="mt-3 flex flex-col items-center rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              <p>当前筛选条件下没有 Skill。</p>
              {filterCount > 0 && <Button type="button" variant="outline" size="sm" className="mt-3" onClick={resetFilter}>清空筛选看全部</Button>}
            </div>
          ) : groupedSections ? (
            <div className="mt-4 space-y-6">
              {groupedSections.map((sec) => (
                <section key={sec.key} aria-label={sec.path.join(" · ")}>
                  <GroupSectionHeader path={sec.path} count={sec.skills.length} />
                  {view === "gallery" ? (
                    <SkillGalleryGrid skills={sec.skills} metaById={metaById} rigidSkillById={rigidSkillById} mask={mask} opening={opening} onEdit={(id) => void edit(id)} onDelete={handleDeleteSkill} />
                  ) : (
                    <SkillTableView skills={sec.skills} metaById={metaById} rigidSkillById={rigidSkillById} mask={mask} opening={opening} onEdit={(id) => void edit(id)} onDelete={handleDeleteSkill} />
                  )}
                </section>
              ))}
            </div>
          ) : view === "gallery" ? (
            <div className="mt-3">
              <SkillGalleryGrid skills={visibleSkills} metaById={metaById} rigidSkillById={rigidSkillById} mask={mask} opening={opening} onEdit={(id) => void edit(id)} onDelete={handleDeleteSkill} />
            </div>
          ) : (
            <div className="mt-3">
              <SkillTableView skills={visibleSkills} metaById={metaById} rigidSkillById={rigidSkillById} mask={mask} opening={opening} onEdit={(id) => void edit(id)} onDelete={handleDeleteSkill} />
            </div>
          )}
      </section>

      {mode === "local" ? <LocalSkillsCard /> : <p className="text-xs text-muted-foreground">想直接读电脑上的 Skill 文件夹（不用一个个上传），需要用本机版；网页版读不到你的电脑。</p>}
    </div>
  );
}

function SkillGalleryGrid({
  skills,
  metaById,
  rigidSkillById,
  mask,
  opening,
  onEdit,
  onDelete,
}: {
  skills: SavedSkill[];
  metaById: ReadonlyMap<string, SkillRowMeta>;
  rigidSkillById: ReadonlyMap<string, RigidSkillIssue>;
  mask: (text: string) => string;
  opening: string;
  onEdit: (id: string) => void;
  onDelete: (id: string) => Promise<boolean>;
}) {
  return (
    <ul className="grid gap-3 md:grid-cols-2" data-testid="skill-gallery-grid">
      {skills.map((s) => {
        const meta = metaById.get(s.id);
        const used = meta?.usedBySteps ?? [];
        const pendingTuning = meta?.pendingTuning ?? 0;
        const rigidIssue = rigidSkillById.get(s.id);
        return (
          <li key={s.id} className="rounded-2xl border border-border bg-card p-4 transition-colors hover:border-primary/40" data-testid="skill-card">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 truncate font-medium">{mask(s.name)}</p>
                  {rigidIssue && <RigidSkillBadge issue={rigidIssue} />}
                  {pendingTuning > 0 && <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-[11px] font-medium text-attention-foreground">{pendingTuning} 待调优</span>}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">已上传 · {s.chars} 字 · {new Date(s.updatedAt).toLocaleDateString()}</p>
              </div>
              <span className="flex shrink-0 items-center gap-1">
                <button type="button" aria-label={`查看或修改 ${s.name}`} title="查看 / 修改" disabled={opening === s.id} onClick={() => onEdit(s.id)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-primary">{opening === s.id ? <Loader2 className="size-4 animate-spin" /> : <Pencil className="size-4" />}</button>
                <ConfirmDelete title={`删除 Skill「${s.name}」？`} trigger={<button type="button" aria-label={`删除 ${s.name}`} title="删除" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"><Trash2 className="size-4" /></button>}
                  onConfirm={async () => { try { return await onDelete(s.id); } catch { toast.error("没有删除成功"); return false; } }}>
                  <p>会删掉：这份 Skill 说明。删除后不能恢复。</p>
                  <p>会保留：SOP、任务和已有成果都不动。</p>
                  {used.length > 0 && <p className="text-attention-foreground">现在有 {used.length} 处 SOP 步骤在引用它（{used.join("、")}）。删掉后，任务运行到这些步骤会暂停提醒你。</p>}
                </ConfirmDelete>
              </span>
            </div>
            {s.description && <p className="mt-2 line-clamp-3 text-sm text-muted-foreground">{mask(s.description)}</p>}
            <p className="mt-3 text-xs text-muted-foreground">{used.length ? `被引用：${used.join("、")}` : "还没有 SOP 步骤引用"}</p>
          </li>
        );
      })}
    </ul>
  );
}

function RigidSkillBadge({ issue }: { issue: RigidSkillIssue }) {
  const label = issue.missingReferenceNotice ? "建议补参考路径" : "建议补目标与验收";
  return (
    <span
      data-testid="skill-rigid-badge"
      title={issue.reasons.join("；") || label}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-200"
    >
      <AlertTriangle className="size-3 shrink-0" />
      {label}
    </span>
  );
}

function SkillTableView({
  skills,
  metaById,
  rigidSkillById,
  mask,
  opening,
  onEdit,
  onDelete,
}: {
  skills: SavedSkill[];
  metaById: ReadonlyMap<string, SkillRowMeta>;
  rigidSkillById: ReadonlyMap<string, RigidSkillIssue>;
  mask: (text: string) => string;
  opening: string;
  onEdit: (id: string) => void;
  onDelete: (id: string) => Promise<boolean>;
}) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-border bg-card" data-testid="skill-table">
      <table className="w-full min-w-[640px] border-collapse text-left text-sm">
        <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
          <tr>
            <th className="px-4 py-2.5 font-medium">Skill 名称</th>
            <th className="px-3 py-2.5 font-medium">字数</th>
            <th className="px-3 py-2.5 font-medium">引用 SOP</th>
            <th className="px-3 py-2.5 font-medium">更新时间</th>
            <th className="px-4 py-2.5 text-right font-medium">操作</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {skills.map((s) => {
            const meta = metaById.get(s.id);
            const used = meta?.usedBySteps ?? [];
            const pendingTuning = meta?.pendingTuning ?? 0;
            const rigidIssue = rigidSkillById.get(s.id);
            return (
              <tr key={s.id} className="transition-colors hover:bg-muted/40">
                <td className="max-w-72 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 truncate font-medium text-foreground">{mask(s.name)}</span>
                    {rigidIssue && <RigidSkillBadge issue={rigidIssue} />}
                    {pendingTuning > 0 && <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-[11px] font-medium text-attention-foreground">{pendingTuning} 待调优</span>}
                  </div>
                  {s.description && <p className="mt-0.5 truncate text-xs text-muted-foreground">{mask(s.description)}</p>}
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-xs tabular-nums text-muted-foreground">{s.chars} 字</td>
                <td className="max-w-64 truncate px-3 py-3 text-xs text-muted-foreground">{used.length ? used.join("、") : "未引用"}</td>
                <td className="whitespace-nowrap px-3 py-3 text-xs tabular-nums text-muted-foreground">{new Date(s.updatedAt).toLocaleDateString()}</td>
                <td className="px-4 py-3 text-right">
                  <span className="inline-flex items-center gap-1">
                    <button type="button" aria-label={`查看或修改 ${s.name}`} title="查看 / 修改" disabled={opening === s.id} onClick={() => onEdit(s.id)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-primary">{opening === s.id ? <Loader2 className="size-4 animate-spin" /> : <Pencil className="size-4" />}</button>
                    <ConfirmDelete title={`删除 Skill「${s.name}」？`} trigger={<button type="button" aria-label={`删除 ${s.name}`} title="删除" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"><Trash2 className="size-4" /></button>}
                      onConfirm={async () => { try { return await onDelete(s.id); } catch { toast.error("没有删除成功"); return false; } }}>
                      <p>会删掉：这份 Skill 说明。删除后不能恢复。</p>
                      <p>会保留：SOP、任务和已有成果都不动。</p>
                      {used.length > 0 && <p className="text-attention-foreground">现在有 {used.length} 处 SOP 步骤在引用它（{used.join("、")}）。</p>}
                    </ConfirmDelete>
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
