import { useState } from "react";
import { BookCheck, Check, ChevronDown, ChevronUp, FileDiff, Pause, PenLine, Play, RotateCcw, Sparkles, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDelete } from "./ConfirmDelete";
import { UsedIn } from "./TuningCard";
import { MEMORY_CATEGORIES, fromPastedPair, parseEvidence, type MemoryCategory, type MemoryEvidenceItem } from "@/lib/memory-preferences";
import type { MemoryItem } from "@/lib/workbench-store";

const SOURCE_LABEL: Record<MemoryEvidenceItem["sourceType"], string> = {
  result_edit: "成果卡改稿",
  decision_note: "补充意见",
  ledger_file: "改稿台账",
  pasted_pair: "你提交的改稿",
  positive_exemplar: "标杆样张",
};

export const CATEGORY_STYLE: Record<string, string> = {
  表达语气: "bg-primary-soft text-primary",
  结构节奏: "bg-secondary text-secondary-foreground",
  禁词避坑: "bg-attention-soft text-attention-foreground",
  配图排版: "bg-accent text-accent-foreground",
  口径边界: "bg-success-soft text-success",
  其他: "bg-muted text-muted-foreground",
};

function EvidenceTrail({ items, defaultOpen = false }: { items: MemoryEvidenceItem[]; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  if (!items.length) return null;
  return (
    <div className="mt-3 border-t border-border/70 pt-2.5">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
        <FileDiff className="size-3.5 text-primary" />
        <span>查看改稿依据（{items.length} 条）</span>
        {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
      </button>
      {open && (
        <ul className="mt-2.5 space-y-2">
          {items.map((ev, i) => (
            <li key={`${ev.date}-${ev.title}-${i}`} className="rounded-xl border border-border/80 bg-background/80 p-3 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">{SOURCE_LABEL[ev.sourceType]}</span>
                {ev.date && <span>{ev.date}</span>}
                {ev.title && <span className="min-w-0 truncate">{ev.title}</span>}
              </div>
              {ev.before && ev.after ? (
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-border/70 bg-muted/60 p-2.5">
                    <span className="block text-[11px] font-medium text-muted-foreground">{ev.sourceType === "pasted_pair" ? "原稿" : "AI 原稿"}</span>
                    <p className="mt-1 whitespace-pre-wrap leading-relaxed text-muted-foreground">{ev.before}</p>
                  </div>
                  <div className="rounded-lg border border-success/35 bg-success-soft/60 p-2.5">
                    <span className="block text-[11px] font-medium text-success">你改定后</span>
                    <p className="mt-1 whitespace-pre-wrap leading-relaxed text-foreground">{ev.after}</p>
                  </div>
                </div>
              ) : (
                <p className="mt-2 whitespace-pre-wrap leading-relaxed text-foreground">{ev.snippet}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PendingSuggestionCard({
  item,
  busy,
  canAdoptSop,
  onConfirm,
  onAdopt,
  onDismiss,
}: {
  item: MemoryItem;
  busy: boolean;
  canAdoptSop: boolean;
  onConfirm: (rule: string, category: MemoryCategory) => void;
  onAdopt: (rule: string, category: MemoryCategory) => void;
  onDismiss: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [rule, setRule] = useState(item.rule);
  const [category, setCategory] = useState<MemoryCategory>((MEMORY_CATEGORIES.includes(item.category as MemoryCategory) ? item.category : "其他") as MemoryCategory);
  const evidence = parseEvidence(item.evidence);
  const repeated = item.evidence_count >= 2;

  return (
    <article className="rounded-2xl border border-attention/35 bg-card p-4 shadow-xs transition-colors hover:border-attention/70">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className={`rounded-full px-2.5 py-0.5 font-medium ${CATEGORY_STYLE[category] ?? CATEGORY_STYLE["其他"]}`}>{category}</span>
          <span className="rounded-full bg-muted px-2.5 py-0.5 text-muted-foreground">
            {item.playbook_title ? `${item.playbook_title}${item.step_title ? ` · ${item.step_title}` : ""}` : "通用偏好"}
          </span>
          <span className={`rounded-full px-2.5 py-0.5 font-medium ${repeated ? "bg-attention-soft text-attention-foreground" : "bg-muted text-muted-foreground"}`}>
            {fromPastedPair(evidence) ? `来自你提交的改稿 · ${item.evidence_count} 组` : repeated ? `本周重复 ${item.evidence_count} 次` : "出现 1 次 · 仅供参考"}
          </span>
        </div>
        {!editing && (
          <button type="button" onClick={() => setEditing(true)} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-primary">
            <PenLine className="size-3.5" />微调措辞
          </button>
        )}
      </div>

      {editing ? (
        <div className="mt-3 space-y-2.5 rounded-xl bg-muted/50 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {MEMORY_CATEGORIES.map((c) => (
              <button key={c} type="button" onClick={() => setCategory(c)} className={`rounded-full px-2.5 py-0.5 text-xs transition-colors ${category === c ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground hover:text-foreground"}`}>{c}</button>
            ))}
          </div>
          <Textarea aria-label="微调偏好规则" value={rule} maxLength={600} onChange={(e) => setRule(e.target.value)} className="min-h-20 bg-card text-sm" />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setRule(item.rule); setEditing(false); }}>取消</Button>
            <Button size="sm" disabled={!rule.trim()} onClick={() => setEditing(false)}>暂存修改</Button>
          </div>
        </div>
      ) : (
        <p className="mt-3 text-[15px] font-medium leading-relaxed text-foreground">{rule}</p>
      )}

      {item.rationale && <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{item.rationale}</p>}
      <EvidenceTrail items={evidence} />

      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
        <Button size="sm" disabled={busy || !rule.trim()} onClick={() => onConfirm(rule.trim(), category)}>
          <Check className="size-3.5" />确认记入记忆库
        </Button>
        {canAdoptSop && (
          <Button size="sm" variant="outline" disabled={busy || !rule.trim()} onClick={() => onAdopt(rule.trim(), category)}>
            <BookCheck className="size-3.5" />确认并写入 SOP（新版试跑）
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} className="ml-auto text-muted-foreground hover:text-foreground" onClick={onDismiss}>
          <X className="size-3.5" />忽略
        </Button>
      </div>
    </article>
  );
}

export function ActiveMemoryCard({
  item,
  busy,
  canAdoptSop,
  onSave,
  onToggle,
  onAdopt,
  onDelete,
}: {
  item: MemoryItem;
  busy: boolean;
  canAdoptSop: boolean;
  onSave: (rule: string, category: MemoryCategory, rationale: string) => Promise<void>;
  onToggle: (enabled: boolean) => void;
  onAdopt: () => void;
  onDelete: () => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [rule, setRule] = useState(item.rule);
  const [rationale, setRationale] = useState(item.rationale);
  const [category, setCategory] = useState<MemoryCategory>((MEMORY_CATEGORIES.includes(item.category as MemoryCategory) ? item.category : "其他") as MemoryCategory);
  const evidence = parseEvidence(item.evidence);
  const adopted = item.status === "adopted";
  const date = (item.confirmed_at || item.updated_at || "").slice(0, 10);

  const submitEdit = async () => {
    if (!rule.trim()) return;
    await onSave(rule.trim(), category, rationale.trim());
    setEditing(false);
  };

  return (
    <article className={`flex flex-col rounded-2xl border bg-card p-4 transition-colors ${item.enabled ? "border-border hover:border-primary/40" : "border-dashed border-border/80 bg-muted/35 opacity-80"}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className={`rounded-full px-2.5 py-0.5 font-medium ${CATEGORY_STYLE[item.category] ?? CATEGORY_STYLE["其他"]}`}>{item.category}</span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">{item.playbook_title || "通用偏好"}</span>
          {adopted && <span className="rounded-full bg-primary-soft px-2 py-0.5 font-medium text-primary">已写入 SOP</span>}
        </div>
        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${item.enabled ? "bg-success-soft text-success" : "bg-muted text-muted-foreground"}`}>
          <span className={`size-1.5 rounded-full ${item.enabled ? "bg-success" : "bg-muted-foreground"}`} />
          {item.enabled ? "生效中" : "已暂停"}
        </span>
      </div>

      {editing ? (
        <div className="mt-3 space-y-2.5">
          <div className="flex flex-wrap gap-1.5">
            {MEMORY_CATEGORIES.map((c) => (
              <button key={c} type="button" onClick={() => setCategory(c)} className={`rounded-full px-2.5 py-0.5 text-xs ${category === c ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{c}</button>
            ))}
          </div>
          <Textarea aria-label="编辑偏好规则" value={rule} maxLength={600} onChange={(e) => setRule(e.target.value)} className="min-h-20 text-sm" />
          <Textarea aria-label="补充说明" value={rationale} maxLength={600} onChange={(e) => setRationale(e.target.value)} placeholder="备注为什么这样要求（可选）" className="min-h-14 text-xs" />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setRule(item.rule); setRationale(item.rationale); setEditing(false); }}>取消</Button>
            <Button size="sm" disabled={busy || !rule.trim()} onClick={() => void submitEdit()}>保存</Button>
          </div>
        </div>
      ) : (
        <>
          <p className="mt-3 flex-1 text-sm font-medium leading-relaxed text-foreground">{item.rule}</p>
          <p className="mt-1 text-xs text-muted-foreground"><UsedIn m={item} /></p>
          {item.rationale && <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{item.rationale}</p>}
        </>
      )}

      <EvidenceTrail items={evidence} />

      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          {item.source === "ai_weekly" && <Sparkles className="size-3 text-primary" />}
          {item.source !== "ai_weekly" ? "手动记录" : fromPastedPair(evidence) ? `从你提交的改稿提炼 · ${item.evidence_count} 组` : `AI 周汇总 · ${item.evidence_count} 次`}
          {date && ` · ${date}`}
        </span>
        <div className="flex items-center gap-1">
          <button type="button" disabled={busy} onClick={() => onToggle(!item.enabled)} title={item.enabled ? "暂停这条偏好" : "恢复生效"} className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted hover:text-foreground">
            {item.enabled ? <><Pause className="size-3" />暂停</> : <><Play className="size-3" />恢复</>}
          </button>
          <button type="button" disabled={busy} onClick={() => setEditing(true)} className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted hover:text-primary">
            <PenLine className="size-3" />编辑
          </button>
          {!adopted && canAdoptSop && (
            <button type="button" disabled={busy} onClick={onAdopt} className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted hover:text-primary">
              <BookCheck className="size-3" />写入 SOP
            </button>
          )}
          <ConfirmDelete
            title="删除这条偏好记忆？"
            trigger={<button type="button" aria-label="删除这条偏好记忆" className="rounded-md p-1 hover:bg-muted hover:text-destructive"><Trash2 className="size-3.5" /></button>}
            onConfirm={onDelete}
          >
            <p>会删除这条记忆规则，后续 AI 生成不再自动参考它。</p>
            <p>会保留：历史任务、成果卡、改稿台账文件，以及已经写入 SOP 里的步骤文本。</p>
          </ConfirmDelete>
        </div>
      </div>
    </article>
  );
}

export function DismissedRow({ item, busy, onRestore }: { item: MemoryItem; busy: boolean; onRestore: () => void }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card px-3.5 py-2.5 text-xs">
      <div className="min-w-0 flex-1">
        <span className="mr-2 rounded-full bg-muted px-2 py-0.5 text-muted-foreground">{item.category}</span>
        <span className="text-muted-foreground line-through">{item.rule}</span>
      </div>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onRestore} className="h-7 text-xs">
        <RotateCcw className="size-3" />恢复待确认
      </Button>
    </li>
  );
}