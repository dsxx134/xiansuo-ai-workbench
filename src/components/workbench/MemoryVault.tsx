import { useEffect, useMemo, useState } from "react";
import { Brain, FileDiff, Inbox, Loader2, Plus, RotateCcw, Search, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ActiveMemoryCard, DismissedRow, PendingSuggestionCard } from "./MemoryCard";
import { PairLearner } from "./PairLearner";
import { aiStream } from "@/lib/ai-stream";
import { primaryEngineBadgeLabel } from "@/lib/device-bridge";
import { MEMORY_CATEGORIES, type MemoryCategory } from "@/lib/memory-preferences";
import { memoriesForVault, tuneTarget } from "@/lib/tuning";
import { PREVIEW_EXTRA_SUGGESTION, PREVIEW_MEMORIES, PREVIEW_SOPS, PREVIEW_WEEKLY_SUMMARY } from "@/lib/mock/memory-preview";
import { useWorkbench, type MemoryItem } from "@/lib/workbench-store";

const PREVIEW_STORAGE_KEY = "xiansuo-memory-vault-preview-v1";
const WINDOWS = [7, 14, 30] as const;

function loadPreviewMemories(): MemoryItem[] {
  try {
    const raw = localStorage.getItem(PREVIEW_STORAGE_KEY);
    if (!raw) return PREVIEW_MEMORIES;
    const parsed = JSON.parse(raw) as MemoryItem[];
    return Array.isArray(parsed) ? parsed : PREVIEW_MEMORIES;
  } catch {
    return PREVIEW_MEMORIES;
  }
}

export function MemoryVault({ initialSopId = "", onPendingChange, conflicts = 0, onConflicts }: { initialSopId?: string; onPendingChange?: (count: number) => void; conflicts?: number; onConflicts?: () => void }) {
  const wb = useWorkbench();
  const previewMode = !wb.userId;
  const [previewItems, setPreviewItems] = useState<MemoryItem[]>(PREVIEW_MEMORIES);
  const [hydrated, setHydrated] = useState(false);
  const [scopeSop, setScopeSop] = useState<string>(initialSopId || "all");
  const [windowDays, setWindowDays] = useState<(typeof WINDOWS)[number]>(7);
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [showDismissed, setShowDismissed] = useState(false);
  const [summarizing, setSummarizing] = useState("");
  const [trendSummary, setTrendSummary] = useState<string>(previewMode ? PREVIEW_WEEKLY_SUMMARY : "");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [learning, setLearning] = useState(false);
  const [newCategory, setNewCategory] = useState<MemoryCategory>("表达语气");
  const [newScope, setNewScope] = useState<string>(initialSopId || "global");
  const [newRule, setNewRule] = useState("");
  const [newRationale, setNewRationale] = useState("");

  useEffect(() => {
    if (!previewMode) return;
    setPreviewItems(loadPreviewMemories());
    setHydrated(true);
  }, [previewMode]);

  useEffect(() => {
    if (!previewMode || !hydrated) return;
    try { localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify(previewItems)); } catch { /* 忽略存储受限 */ }
  }, [previewMode, hydrated, previewItems]);

  useEffect(() => {
    if (initialSopId) setScopeSop(initialSopId);
  }, [initialSopId]);

  const sops = previewMode ? PREVIEW_SOPS : wb.playbooks;
  const sourceMemories = previewMode ? previewItems : wb.memories;
  const items = useMemo(
    () => memoriesForVault(sourceMemories),
    [sourceMemories],
  );

  const scoped = useMemo(() => {
    if (scopeSop === "all") return items;
    if (scopeSop === "global") return items.filter((m) => m.playbook_id === null);
    return items.filter((m) => m.playbook_id === scopeSop);
  }, [items, scopeSop]);

  const scopedAdoptedToSopCount = useMemo(() => {
    const scopedAll =
      scopeSop === "all"
        ? sourceMemories
        : scopeSop === "global"
          ? sourceMemories.filter((m) => m.playbook_id === null)
          : sourceMemories.filter((m) => m.playbook_id === scopeSop);
    return scopedAll.filter(
      (m) => m.status === "adopted" && (tuneTarget(m.target) === "sop" || tuneTarget(m.target) === "preference"),
    ).length;
  }, [sourceMemories, scopeSop]);

  const pending = useMemo(() => scoped.filter((m) => m.status === "pending"), [scoped]);
  const activeAll = useMemo(() => scoped.filter((m) => m.status === "confirmed" || m.status === "adopted"), [scoped]);
  const dismissed = useMemo(() => scoped.filter((m) => m.status === "dismissed"), [scoped]);
  const enabledCount = activeAll.filter((m) => m.enabled).length;
  const adoptedCount = scopedAdoptedToSopCount;
  const totalPending = items.filter((m) => m.status === "pending").length;
  useEffect(() => { onPendingChange?.(totalPending); }, [totalPending, onPendingChange]);

  const filteredActive = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeAll.filter((m) => {
      if (categoryFilter !== "all" && m.category !== categoryFilter) return false;
      if (!q) return true;
      return m.rule.toLowerCase().includes(q) || m.rationale.toLowerCase().includes(q) || m.playbook_title.toLowerCase().includes(q) || m.step_title.toLowerCase().includes(q);
    });
  }, [activeAll, categoryFilter, search]);

  const categoryCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of MEMORY_CATEGORIES) map[c] = 0;
    for (const m of activeAll) map[m.category] = (map[m.category] ?? 0) + 1;
    return map;
  }, [activeAll]);

  const mutatePreview = (id: string, patch: Partial<MemoryItem>) =>
    setPreviewItems((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch, updated_at: new Date().toISOString() } : m)));

  const runSummary = async () => {
    if (summarizing) return;
    if (previewMode) {
      setSummarizing("正在读取近 7 天成果卡改稿与改稿台账…");
      await new Promise((r) => setTimeout(r, 550));
      setSummarizing("正在用内置 DeepSeek 提炼重复修改偏好（预览模拟）…");
      await new Promise((r) => setTimeout(r, 650));
      setSummarizing("");
      const exists = previewItems.some((m) => m.id === PREVIEW_EXTRA_SUGGESTION.id);
      if (exists) {
        toast.info("本周高频偏好均已汇总在台账建议区里，没有重复项");
      } else {
        setPreviewItems((prev) => [PREVIEW_EXTRA_SUGGESTION, ...prev]);
        setTrendSummary("已补充 1 条本周新发现的高频结构偏好，请先在下方台账建议区核对确认。");
        toast.success("已提炼 1 条新的偏好建议，等你确认");
      }
      return;
    }
    setSummarizing("正在汇总近期改稿偏好…");
    try {
      const targetId = scopeSop !== "all" && scopeSop !== "global" ? scopeSop : null;
      const res = (await aiStream("/api/summarize-preferences", { playbookId: targetId, windowDays }, { status: setSummarizing })) as {
        empty?: boolean;
        summary?: string;
        created?: unknown[];
        skippedDuplicate?: number;
      };
      if (res.summary) setTrendSummary(res.summary);
      await wb.refresh();
      if (res.empty) toast.info(res.summary || "近期没有人工改稿记录，暂未消耗模型额度");
      else if (res.created?.length) toast.success(`已提炼 ${res.created.length} 条新偏好建议，请在台账建议区确认`);
      else toast.info("近期改稿偏好都已在记忆库里，没有新增重复建议");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "本周偏好汇总没有完成，请稍后重试");
    } finally {
      setSummarizing("");
    }
  };

  const confirmItem = async (item: MemoryItem, rule: string, category: MemoryCategory) => {
    setBusyId(item.id);
    try {
      if (previewMode) {
        mutatePreview(item.id, { status: "confirmed", enabled: true, rule, category, confirmed_at: new Date().toISOString() });
        toast.success("已确认记入记忆库，后续 AI 写作将自动参考");
      } else {
        const ok = await wb.settleMemory({ id: item.id, status: "confirmed", rule, category });
        if (ok) toast.success("已确认记入记忆库");
      }
    } finally { setBusyId(null); }
  };

  const adoptItem = async (item: MemoryItem, rule?: string, category?: MemoryCategory) => {
    setBusyId(item.id);
    try {
      if (previewMode) {
        mutatePreview(item.id, { status: "adopted", enabled: true, ...(rule ? { rule } : {}), ...(category ? { category } : {}), confirmed_at: new Date().toISOString() });
        toast.success(`已确认并写入「${item.playbook_title}」（预览模拟：存为新版试跑中）`);
      } else {
        const res = await wb.adoptMemoryToSop({ id: item.id, ...(rule ? { rule } : {}), ...(category ? { category } : {}) });
        if (res) toast.success(res.changed ? `已写入「${res.playbookTitle}」第 ${res.version} 版（试跑中）` : `这条偏好已在「${res.playbookTitle}」步骤里，已标记生效`);
      }
    } finally { setBusyId(null); }
  };

  const dismissItem = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      if (previewMode) { mutatePreview(item.id, { status: "dismissed", enabled: false }); toast.info("已忽略，可随时从下方恢复"); }
      else if (await wb.settleMemory({ id: item.id, status: "dismissed", enabled: false })) toast.info("已忽略");
    } finally { setBusyId(null); }
  };

  const restoreItem = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      if (previewMode) { mutatePreview(item.id, { status: "pending", enabled: true }); toast.success("已恢复到台账建议区"); }
      else if (await wb.settleMemory({ id: item.id, status: "pending", enabled: true })) toast.success("已恢复到台账建议区");
    } finally { setBusyId(null); }
  };

  const createManual = async () => {
    if (newRule.trim().length < 2) return;
    const sop = newScope === "global" ? null : sops.find((p) => p.id === newScope) ?? null;
    setBusyId("new");
    try {
      if (previewMode) {
        const now = new Date().toISOString();
        const entry: MemoryItem = {
          id: `mem-m-${Date.now()}`,
          owner_id: "preview",
          target: "preference", target_ref: "", task_id: null, remark_id: null, used_in: [], said: "",
          playbook_id: sop?.id ?? null,
          playbook_title: sop?.title ?? "",
          step_id: "",
          step_title: "",
          category: newCategory,
          rule: newRule.trim(),
          rationale: newRationale.trim(),
          status: "confirmed",
          enabled: true,
          source: "manual",
          evidence_count: 1,
          evidence: [],
          window_days: 7,
          created_at: now,
          updated_at: now,
          confirmed_at: now,
        };
        setPreviewItems((prev) => [entry, ...prev]);
        toast.success("已记入你的偏好记忆库");
      } else {
        const ok = await wb.saveMemory({ playbookId: sop?.id ?? null, playbookTitle: sop?.title ?? "", category: newCategory, rule: newRule.trim(), rationale: newRationale.trim() });
        if (!ok) return;
        toast.success("已记入你的偏好记忆库");
      }
      setNewRule(""); setNewRationale(""); setAdding(false);
    } finally { setBusyId(null); }
  };

  return (
    <div className="mt-5 space-y-6">
      {previewMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-primary/25 bg-primary-soft/60 px-4 py-2.5 text-xs text-foreground" role="status">
          <span><strong className="font-medium text-primary">交互预览模式：</strong>以下为朋友圈日更等场景的示例记忆与台账建议（仅存当前浏览器），确认交互满意后再接正式数据库与内置 DeepSeek。</span>
          <button type="button" onClick={() => { setPreviewItems(PREVIEW_MEMORIES); setTrendSummary(PREVIEW_WEEKLY_SUMMARY); toast.success("已重置预览示例数据"); }} className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline">
            <RotateCcw className="size-3" />重置示例
          </button>
        </div>
      )}

      {/* Mneme 风格记忆总览与操作栏 */}
      <section className="rounded-3xl border border-border bg-card p-5 shadow-xs" aria-label="记忆与偏好总览">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-xl bg-primary-soft text-primary"><Brain className="size-4" /></span>
              <h2 className="text-lg font-semibold tracking-tight">我的偏好记忆</h2>
              <span className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                {primaryEngineBadgeLabel(wb.kb.bridge.primaryEngine)}
              </span>
            </div>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">把每周成果卡改稿与改稿台账里的重复习惯沉淀成稳定记忆；AI 只提建议，经你确认才生效，也绝不擅自改写 SOP。</p>
          </div>
          <dl className="flex shrink-0 items-center self-start divide-x divide-border rounded-2xl border border-border bg-background/70 px-1 py-2 text-center">
            <div className="px-3.5"><dt className="text-[11px] text-muted-foreground">生效中</dt><dd className="mt-0.5 text-lg font-semibold text-foreground">{enabledCount}</dd></div>
            <div className="px-3.5"><dt className="text-[11px] text-muted-foreground">待确认</dt><dd className="mt-0.5 text-lg font-semibold text-attention-foreground">{pending.length}</dd></div>
            <div className="px-3.5"><dt className="text-[11px] text-muted-foreground">已写 SOP</dt><dd className="mt-0.5 text-lg font-semibold text-primary">{adoptedCount}</dd></div>
            <div className="px-3.5"><dt className="text-[11px] text-muted-foreground">资料冲突</dt><dd className="mt-0.5 text-lg font-semibold">{conflicts > 0 && onConflicts ? <button type="button" data-testid="conflict-count" onClick={onConflicts} title="去看哪些资料说法对不上" className="text-attention-foreground underline decoration-dotted underline-offset-4 hover:text-primary">{conflicts}</button> : <span className="text-foreground">{conflicts}</span>}</dd></div>
          </dl>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2.5 border-t border-border/70 pt-4">
          <select aria-label="筛选业务范围" value={scopeSop} onChange={(e) => setScopeSop(e.target.value)} className="h-9 rounded-xl border border-input bg-background px-3 text-sm text-foreground">
            <option value="all">全部业务（含通用偏好）</option>
            <option value="global">仅通用偏好</option>
            {sops.map((p) => <option key={p.id} value={p.id}>业务 SOP：{p.title}</option>)}
          </select>
          <div className="inline-flex rounded-xl border border-border bg-muted/60 p-0.5 text-xs" role="group" aria-label="汇总时间范围">
            {WINDOWS.map((d) => (
              <button key={d} type="button" onClick={() => setWindowDays(d)} className={`rounded-lg px-2.5 py-1.5 font-medium transition-colors ${windowDays === d ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}>近 {d} 天</button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
            <Button size="sm" disabled={!!summarizing} onClick={() => void runSummary()}>
              {summarizing ? <><Loader2 className="size-3.5 animate-spin" />正在汇总…</> : <><Sparkles className="size-3.5" />汇总本周改稿偏好</>}
            </Button>
            <Button size="sm" variant="outline" onClick={() => { if (previewMode) { wb.askLogin("登录后才能提交原稿和修改稿"); return; } setAdding(false); setLearning((v) => !v); }}>
              <FileDiff className="size-3.5" />提交原稿和修改稿
            </Button>
            <Button size="sm" variant="outline" onClick={() => { setLearning(false); setAdding((v) => !v); }}>
              <Plus className="size-3.5" />手动记一条
            </Button>
          </div>
        </div>
        {summarizing && <p className="mt-2.5 text-xs text-primary" role="status">{summarizing}</p>}
      </section>

      {learning && !previewMode && (
        <PairLearner
          sops={sops.map((p) => ({ id: p.id, title: p.title }))}
          defaultScope={scopeSop !== "all" && scopeSop !== "global" ? scopeSop : "global"}
          onDone={async (summary) => { if (summary) setTrendSummary(summary); await wb.refresh(); }}
          onClose={() => setLearning(false)}
        />
      )}

      {/* 手动记录偏好抽屉 */}
      {adding && (
        <section className="rounded-2xl border-2 border-primary/70 bg-card p-5" aria-label="手动添加偏好记忆">
          <h3 className="font-semibold">手动记一条偏好记忆</h3>
          <p className="mt-1 text-xs text-muted-foreground">保存后直接进入「已生效的记忆偏好」，下次 AI 生成对应业务内容时自动遵循。</p>
          <div className="mt-4 flex flex-wrap gap-1.5">
            {MEMORY_CATEGORIES.map((c) => (
              <button key={c} type="button" onClick={() => setNewCategory(c)} className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${newCategory === c ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground"}`}>{c}</button>
            ))}
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="block text-xs text-muted-foreground">适用范围
              <select aria-label="新增偏好适用范围" value={newScope} onChange={(e) => setNewScope(e.target.value)} className="mt-1.5 block h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground">
                <option value="global">通用偏好（所有业务适用）</option>
                {sops.map((p) => <option key={p.id} value={p.id}>仅限 SOP：{p.title}</option>)}
              </select>
            </label>
            <label className="block text-xs text-muted-foreground">备注原因（可选）
              <Input className="mt-1.5" value={newRationale} maxLength={600} onChange={(e) => setNewRationale(e.target.value)} placeholder="例如：熟人朋友圈更吃真实细节" />
            </label>
          </div>
          <label className="mt-3 block text-xs text-muted-foreground">偏好规则（写得越具体，AI 越稳）
            <Textarea className="mt-1.5 min-h-20 text-sm text-foreground" value={newRule} maxLength={600} onChange={(e) => setNewRule(e.target.value)} placeholder="例如：案例段落必须交代客户行业与具体卡点，不写泛泛的「某老板」。" />
          </label>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>取消</Button>
            <Button size="sm" disabled={busyId === "new" || newRule.trim().length < 2} onClick={() => void createManual()}>记入记忆库</Button>
          </div>
        </section>
      )}

      {/* 一、台账建议区 · 待你确认 */}
      <section className="rounded-3xl border border-attention/40 bg-attention-soft/35 p-4 sm:p-5" aria-label="台账建议区">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Inbox className="size-4 text-attention-foreground" />
            <h3 className="font-semibold text-attention-foreground">台账建议区 · 待你确认</h3>
            <span className="rounded-full bg-attention-soft px-2 py-0.5 text-xs font-medium text-attention-foreground">{pending.length} 条</span>
          </div>
          <span className="text-xs text-attention-foreground/80">未确认前不会生效，也不会改动 SOP</span>
        </div>

        {trendSummary && (
          <p className="mt-3 rounded-xl border border-attention/25 bg-card/85 px-3.5 py-2.5 text-xs leading-relaxed text-foreground">
            <span className="mr-1.5 font-semibold text-attention-foreground">改稿趋势</span>{trendSummary}
          </p>
        )}

        {pending.length > 0 ? (
          <div className="mt-3.5 space-y-3">
            {pending.map((item) => (
              <PendingSuggestionCard
                key={item.id}
                item={item}
                busy={busyId === item.id}
                canAdoptSop={Boolean(item.playbook_id)}
                onConfirm={(rule, cat) => void confirmItem(item, rule, cat)}
                onAdopt={(rule, cat) => void adoptItem(item, rule, cat)}
                onDismiss={() => void dismissItem(item)}
              />
            ))}
          </div>
        ) : (
          <p className="mt-3 rounded-2xl border border-dashed border-attention/35 bg-card/60 p-4 text-sm text-muted-foreground">
            目前没有待确认的台账建议。每周跑完几轮真实改稿后，点上方「汇总本周改稿偏好」即可自动提炼。
          </p>
        )}
      </section>

      {/* 二、已生效的记忆偏好（Mneme 风格卡片墙） */}
      <section aria-label="已生效的记忆偏好">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-semibold">已生效的记忆偏好（{activeAll.length}）</h3>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
              <Input aria-label="搜索偏好记忆" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜关键词、禁词、表达习惯…" className="h-8 w-52 pl-8 text-xs" />
            </div>
            {dismissed.length > 0 && (
              <button type="button" onClick={() => setShowDismissed((v) => !v)} className="rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground hover:text-foreground">
                {showDismissed ? "收起已忽略" : `查看已忽略（${dismissed.length}）`}
              </button>
            )}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label="按偏好类别筛选">
          <button type="button" role="tab" aria-selected={categoryFilter === "all"} onClick={() => setCategoryFilter("all")} className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${categoryFilter === "all" ? "bg-foreground text-background" : "bg-card text-muted-foreground ring-1 ring-border hover:text-foreground"}`}>
            全部 {activeAll.length}
          </button>
          {MEMORY_CATEGORIES.map((c) => (
            <button key={c} type="button" role="tab" aria-selected={categoryFilter === c} onClick={() => setCategoryFilter(c)} className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${categoryFilter === c ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground ring-1 ring-border hover:text-foreground"}`}>
              {c} {categoryCounts[c] ?? 0}
            </button>
          ))}
        </div>

        {filteredActive.length > 0 ? (
          <div className="mt-4 grid gap-3.5 md:grid-cols-2">
            {filteredActive.map((item) => (
              <ActiveMemoryCard
                key={item.id}
                item={item}
                busy={busyId === item.id}
                canAdoptSop={Boolean(item.playbook_id)}
                onSave={async (rule, category, rationale) => {
                  setBusyId(item.id);
                  try {
                    if (previewMode) { mutatePreview(item.id, { rule, category, rationale }); toast.success("已保存修改"); }
                    else if (await wb.saveMemory({ id: item.id, rule, category, rationale })) toast.success("已保存修改");
                  } finally { setBusyId(null); }
                }}
                onToggle={(enabled) => {
                  if (previewMode) { mutatePreview(item.id, { enabled }); toast.info(enabled ? "已恢复生效" : "已暂停这条偏好"); }
                  else void wb.settleMemory({ id: item.id, enabled });
                }}
                onAdopt={() => void adoptItem(item)}
                onDelete={async () => {
                  if (previewMode) { setPreviewItems((prev) => prev.filter((x) => x.id !== item.id)); toast.success("已删除"); return true; }
                  const ok = await wb.removeMemory(item.id);
                  if (ok) toast.success("已删除");
                  return ok;
                }}
              />
            ))}
          </div>
        ) : (
          <p className="mt-4 rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {activeAll.length ? "没有匹配的偏好记忆，试试清空搜索或切换类别。" : "还没有确认过的记忆偏好。可以先审定上方台账建议，或点「手动记一条」。"}
          </p>
        )}

        {showDismissed && dismissed.length > 0 && (
          <div className="mt-5 rounded-2xl border border-border bg-muted/40 p-4">
            <h4 className="text-xs font-medium text-muted-foreground">已忽略的建议（{dismissed.length}）</h4>
            <ul className="mt-2.5 space-y-2">
              {dismissed.map((item) => (
                <DismissedRow key={item.id} item={item} busy={busyId === item.id} onRestore={() => void restoreItem(item)} />
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}