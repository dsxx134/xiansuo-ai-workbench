// 知识库 AI 智能命名预览确认弹窗：按统一规则生成「旧名 -> 可编辑建议新名 + 理由」，勾选确认后才真正改名。
import { useEffect, useState } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { ArrowRight, Check, Loader2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { AI_NAMING_PRESETS, DEFAULT_AI_NAMING_FORMAT, type AiRenameProposal } from '@/lib/kb-rename';
import { applyBatchRenameFn, proposeAiRenameFn } from '@/lib/kb-rename.functions';
import { useWorkbench } from '@/lib/workbench-store';

export function AiRenameDialog({
  open,
  onOpenChange,
  folder,
  onApplied,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  folder?: string | undefined;
  onApplied?: (() => Promise<void> | void) | undefined;
}) {
  const wb = useWorkbench();
  const proposeFn = useServerFn(proposeAiRenameFn);
  const applyFn = useServerFn(applyBatchRenameFn);

  const [rule, setRule] = useState<string>(AI_NAMING_PRESETS[0].rule);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [rows, setRows] = useState<AiRenameProposal[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [hasLoaded, setHasLoaded] = useState(false);

  const generate = async (customRule = rule) => {
    setLoading(true);
    try {
      const res = await proposeFn({
        data: {
          ...(folder ? { folder } : {}),
          ...(customRule.trim() ? { customRule: customRule.trim() } : {}),
        },
      });
      setRows(res.proposals);
      setPicked(new Set(res.proposals.map((r) => r.id)));
      setHasLoaded(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '生成命名建议失败，请重试');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setRows([]);
    setPicked(new Set());
    setHasLoaded(false);
    void generate(rule);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, folder]);

  const selected = rows.filter((r) => picked.has(r.id) && r.newTitle.trim());

  const applySelected = async () => {
    if (!selected.length || applying) return;
    setApplying(true);
    try {
      const res = await applyFn({
        data: { items: selected.map((r) => ({ id: r.id, title: r.newTitle.trim() })) },
      });
      await wb.refresh();
      await onApplied?.();
      toast.success(`已为 ${res.updated} 份资料更新标题`);
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '应用命名失败，请重试');
    } finally {
      setApplying(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!applying) onOpenChange(o); }}>
      <DialogContent className="flex max-h-[88vh] max-w-3xl flex-col" data-testid="ai-rename-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" />
            AI 智能文件命名{folder ? `（${folder}）` : ''}
          </DialogTitle>
          <DialogDescription>
            只修改工作台标题、.xiansuo 索引和仓外备份镜像，绝不改动你电脑原文件夹里的真实文件名。
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void generate(rule);
          }}
        >
          <Input
            value={rule}
            maxLength={200}
            aria-label="命名格式规则"
            placeholder={`默认：${DEFAULT_AI_NAMING_FORMAT}`}
            onChange={(e) => setRule(e.target.value)}
            className="min-w-56 flex-1 text-xs"
          />
          <Button type="submit" size="sm" variant="outline" disabled={loading || applying}>
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
            {loading ? '正在分析…' : '重新生成建议'}
          </Button>
        </form>

        <div className="flex flex-wrap items-center gap-1.5" aria-label="快捷命名规则预设">
          {AI_NAMING_PRESETS.map((preset) => {
            const active = rule.trim() === preset.rule;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={loading || applying}
                onClick={() => {
                  setRule(preset.rule);
                  void generate(preset.rule);
                }}
                className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                  active
                    ? 'border-primary bg-primary-soft font-medium text-primary'
                    : 'border-border bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <div className="min-h-40 flex-1 overflow-y-auto rounded-2xl border border-border bg-muted/20 p-3">
          {loading ? (
            <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在结合分类与正文内容拟定建议标题…
            </p>
          ) : rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {hasLoaded ? '当前这批资料的标题已经比较清晰，没有需要改名的条目。' : '准备生成命名建议…'}
            </p>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>共提出 {rows.length} 条命名建议（可直接改写新标题）</span>
                <div className="flex gap-3">
                  <button type="button" className="text-primary hover:underline" onClick={() => setPicked(new Set(rows.map((r) => r.id)))}>
                    全选
                  </button>
                  <button type="button" className="hover:underline" onClick={() => setPicked(new Set())}>
                    全不选
                  </button>
                </div>
              </div>
              {rows.map((r) => {
                const on = picked.has(r.id);
                return (
                  <div key={r.id} className={`rounded-xl border p-3 text-xs ${on ? 'border-primary/40 bg-card' : 'border-border bg-muted/30 opacity-70'}`}>
                    <div className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => setPicked((old) => {
                          const next = new Set(old);
                          if (next.has(r.id)) next.delete(r.id);
                          else next.add(r.id);
                          return next;
                        })}
                        aria-label={`选择改名 ${r.oldTitle}`}
                        className="mt-1.5 size-3.5 shrink-0"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                          <span className="truncate">{r.oldTitle}</span>
                          <ArrowRight className="size-3 shrink-0" />
                        </div>
                        <Input
                          value={r.newTitle}
                          maxLength={120}
                          aria-label={`建议新名称 ${r.oldTitle}`}
                          onChange={(e) => {
                            const v = e.target.value;
                            setRows((prev) => prev.map((x) => (x.id === r.id ? { ...x, newTitle: v } : x)));
                          }}
                          className="h-8 text-xs font-medium"
                        />
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                          <span>{r.reason}</span>
                          {r.taskTitle && (
                            <span className="rounded bg-primary-soft/60 px-1.5 py-0.5 text-[10px] text-primary">
                              来自任务：{r.taskTitle}
                            </span>
                          )}
                          {r.filedDate && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums">
                              {r.filedDate}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border pt-2">
          <Button type="button" variant="ghost" size="sm" disabled={applying} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!selected.length || loading || applying}
            onClick={() => void applySelected()}
            data-testid="ai-rename-apply-btn"
          >
            {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
            {applying ? '正在应用…' : `确认应用选中命名（${selected.length} 份）`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
