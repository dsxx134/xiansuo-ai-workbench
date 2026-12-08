// 任务清单、业务 SOP、Skill 板块共用的筛选、排序、多层分组与“保存规则”工具栏组件。
import type { ReactNode } from 'react';
import { ArrowDownUp, ArrowDownWideNarrow, ArrowUpNarrowWide, Bookmark, BookmarkCheck, ChevronRight, RotateCcw } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

export function SortControl<K extends string>({
  value,
  options,
  labels,
  desc,
  onChangeKey,
  onToggleDesc,
}: {
  value: K;
  options: readonly K[];
  labels: Record<K, string>;
  desc: boolean;
  onChangeKey: (next: K) => void;
  onToggleDesc: () => void;
}) {
  return (
    <div className="inline-flex h-8 items-center overflow-hidden rounded-xl border border-border/90 bg-card shadow-2xs transition-colors hover:border-primary/40">
      <Select value={value} onValueChange={(v) => onChangeKey(v as K)}>
        <SelectTrigger
          aria-label="排序方式"
          data-testid="sort-select"
          className="h-8 w-auto gap-1.5 rounded-none border-0 bg-transparent px-2.5 py-0 text-xs font-medium text-foreground shadow-none ring-0 hover:bg-muted/50 focus:ring-0"
        >
          <ArrowDownUp className="size-3.5 shrink-0 text-primary" aria-hidden />
          <span className="text-muted-foreground">排序</span>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end" className="min-w-[8.5rem] rounded-xl border-border/90">
          {options.map((k) => (
            <SelectItem key={k} value={k} className="rounded-lg text-xs">
              {labels[k]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <button
        type="button"
        aria-label={desc ? '当前倒序，点一下切正序' : '当前正序，点一下切倒序'}
        title={desc ? '倒序，点一下改正序' : '正序，点一下改倒序'}
        onClick={onToggleDesc}
        className="flex h-full items-center border-l border-border/80 px-2 text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
      >
        {desc ? <ArrowDownWideNarrow className="size-3.5" /> : <ArrowUpNarrowWide className="size-3.5" />}
      </button>
    </div>
  );
}

const ALL_SENTINEL = '__radix_empty_all__';

export function FilterSelect({
  ariaLabel,
  value,
  onValueChange,
  options,
  className = '',
}: {
  ariaLabel: string;
  value: string;
  onValueChange: (next: string) => void;
  options: { value: string; label: string }[];
  className?: string | undefined;
}) {
  const mappedValue = value === '' ? ALL_SENTINEL : value;
  return (
    <Select
      value={mappedValue}
      onValueChange={(v) => onValueChange(v === ALL_SENTINEL ? '' : v)}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        className={`h-8 w-auto min-w-[7rem] gap-1.5 rounded-xl border-input bg-background px-2.5 py-0 text-xs shadow-none hover:border-primary/40 focus:ring-1 focus:ring-primary/30 ${className}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" className="max-h-64 rounded-xl border-border/90">
        {options.map((opt) => {
          const itemVal = opt.value === '' ? ALL_SENTINEL : opt.value;
          return (
            <SelectItem key={itemVal} value={itemVal} className="rounded-lg text-xs">
              {opt.label}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

export function CascadeGroupBar<D extends string>({
  dims,
  allDims,
  desc,
  labels,
  minDims = 0,
  onChangeDims,
  onChangeDesc,
  right,
}: {
  dims: readonly D[];
  allDims: readonly D[];
  desc: readonly D[];
  labels: Record<D, string>;
  minDims?: number | undefined;
  onChangeDims: (next: D[]) => void;
  onChangeDesc: (next: D[]) => void;
  right?: ReactNode;
}) {
  const toggleDim = (d: D) => {
    const on = dims.includes(d);
    if (on) {
      if (dims.length <= minDims) return;
      onChangeDims(dims.filter((x) => x !== d));
    } else {
      onChangeDims([...dims, d]);
    }
  };
  const toggleDesc = (d: D) => {
    onChangeDesc(desc.includes(d) ? desc.filter((x) => x !== d) : [...desc, d]);
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5">
      <div role="group" aria-label="怎么分组" className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-muted-foreground">依次按</span>
        {allDims.map((d) => {
          const idx = dims.indexOf(d);
          const on = idx >= 0;
          const down = desc.includes(d);
          return (
            <span
              key={d}
              className={`inline-flex items-center overflow-hidden rounded-full border transition-colors ${
                on ? 'border-primary bg-primary-soft text-primary' : 'border-border bg-card text-muted-foreground hover:text-foreground'
              }`}
            >
              <button
                type="button"
                aria-pressed={on}
                title={on ? (dims.length <= minDims ? '至少留一层' : '点一下取消这一层') : '点一下按这一层分组'}
                onClick={() => toggleDim(d)}
                className="flex items-center gap-1.5 py-1 pl-2.5 pr-2 font-medium"
              >
                {on && dims.length > 1 && (
                  <span className="flex size-4 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground">
                    {idx + 1}
                  </span>
                )}
                {labels[d]}
              </button>
              {on && (
                <button
                  type="button"
                  aria-label={`${labels[d]}：现在是${down ? '倒序' : '正序'}，点一下反过来`}
                  title={down ? '倒序，点一下改正序' : '正序，点一下改倒序'}
                  onClick={() => toggleDesc(d)}
                  className="border-l border-primary/30 px-1.5 py-1 hover:bg-primary hover:text-primary-foreground"
                >
                  {down ? <ArrowDownWideNarrow className="size-3.5" /> : <ArrowUpNarrowWide className="size-3.5" />}
                </button>
              )}
            </span>
          );
        })}
      </div>
      {right}
    </div>
  );
}

export function SaveViewButton({
  hasSaved,
  dirty,
  saving = false,
  viewLabel,
  testId,
  onSave,
  onReset,
}: {
  hasSaved: boolean;
  dirty: boolean;
  saving?: boolean | undefined;
  viewLabel?: string | undefined;
  testId?: string | undefined;
  onSave: () => void;
  onReset?: (() => void) | undefined;
}) {
  const activeDirty = !hasSaved || dirty;
  const savedLabel = viewLabel ? `${viewLabel}规则已保存` : '已按保存规则';
  const saveLabel = viewLabel ? `保存${viewLabel}规则` : '保存规则';
  const scopeDesc = viewLabel ? `仅对「${viewLabel}」视图生效，不复用到其他视图` : '仅对当前视图生效，不复用到其他视图';
  return (
    <div className="inline-flex items-center gap-1">
      <button
        type="button"
        data-testid={testId}
        disabled={saving || (hasSaved && !dirty)}
        onClick={onSave}
        title={hasSaved && !dirty ? `当前规则已保存（${scopeDesc}）` : `保存当前分组、排序与筛选规则（${scopeDesc}）`}
        className={`inline-flex h-8 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition-colors ${
          hasSaved && !dirty
            ? 'border-success/35 bg-success-soft/70 text-success'
            : activeDirty
              ? 'border-primary/45 bg-primary-soft text-primary hover:bg-primary hover:text-primary-foreground'
              : 'border-border bg-card text-muted-foreground hover:text-foreground'
        } disabled:cursor-default`}
      >
        {hasSaved && !dirty ? <BookmarkCheck className="size-3.5" /> : <Bookmark className="size-3.5" />}
        <span>{saving ? '保存中…' : hasSaved && !dirty ? savedLabel : saveLabel}</span>
      </button>
      {hasSaved && onReset && (
        <button
          type="button"
          onClick={onReset}
          title={`清除「${viewLabel ?? '当前视图'}」已保存的展示规则`}
          aria-label={`清除${viewLabel ?? '当前视图'}已保存规则`}
          className="inline-flex size-8 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive"
        >
          <RotateCcw className="size-3.5" />
        </button>
      )}
    </div>
  );
}

export function GroupSectionHeader({ path, count }: { path: string[]; count: number }) {
  return (
    <h3 className="mb-2.5 flex flex-wrap items-center gap-1.5 text-sm font-semibold text-foreground">
      {path.map((seg, i) => (
        <span key={`${seg}-${i}`} className="inline-flex items-center gap-1.5">
          {i > 0 && <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />}
          <span>{seg}</span>
        </span>
      ))}
      <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">{count}</span>
    </h3>
  );
}
