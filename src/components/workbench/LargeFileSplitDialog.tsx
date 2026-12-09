// 知识库大文件对话式拆分三步弹框：本地结构体检 -> 右侧对话定拆法 -> 中间预览卡片墙（100% 原文精准切片 / AI 提炼整理）-> 批量入库。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useServerFn } from '@tanstack/react-start';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  MessageSquare,
  Scissors,
  Send,
  Sparkles,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { parseDocumentBytes } from '@/lib/doc-parser';
import { MAX_CHARS } from '@/lib/knowledge';
import {
  LARGE_FILE_MAX_BYTES,
  buildDeterministicPlan,
  buildSplitPreviews,
  formatProvenanceNote,
  inspectLargeFile,
  normalizeLargeText,
  subdivideSpecByChars,
  type SplitSpec,
} from '@/lib/large-file-split';
import {
  commitLargeFileSplitFn,
  distillSplitSliceFn,
  planLargeFileSplitFn,
} from '@/lib/large-file-split.functions';
import { useWorkbench } from '@/lib/workbench-store';

export interface SplitInitialFile {
  name: string;
  text: string;
  materialId?: string | undefined;
}

const ARCHETYPE_LABEL = {
  wechat_chat: '疑似微信 / 聊天记录',
  markdown_doc: '分章节长文档',
  plain_long_text: '通用长文本',
} as const;

export function LargeFileSplitDialog({
  open,
  onOpenChange,
  initialFile,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  initialFile?: SplitInitialFile | null | undefined;
}) {
  const wb = useWorkbench();
  const planFn = useServerFn(planLargeFileSplitFn);
  const distillFn = useServerFn(distillSplitSliceFn);
  const commitFn = useServerFn(commitLargeFileSplitFn);
  const fileRef = useRef<HTMLInputElement>(null);

  const [fileName, setFileName] = useState('');
  const [rawText, setRawText] = useState('');
  const [materialId, setMaterialId] = useState<string | undefined>(undefined);
  const [readingFile, setReadingFile] = useState(false);

  const [mode, setMode] = useState<'verbatim' | 'distill'>('verbatim');
  const [specs, setSpecs] = useState<SplitSpec[]>([]);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [chatHistory, setChatHistory] = useState<{ role: 'user' | 'assistant'; text: string }[]>([]);
  const [instruction, setInstruction] = useState('');
  const [planning, setPlanning] = useState(false);

  const [originAction, setOriginAction] = useState<'keep_marked' | 'trash'>('keep_marked');
  const [committing, setCommitting] = useState('');

  const inspection = useMemo(
    () => (rawText ? inspectLargeFile(fileName || '未命名长文件', rawText) : null),
    [fileName, rawText],
  );

  const previews = useMemo(
    () => (rawText && specs.length ? buildSplitPreviews(rawText, specs) : []),
    [rawText, specs],
  );

  // 打开带初始文件的弹框时自动体检并生成初始默认拆分建议
  useEffect(() => {
    if (!open) return;
    if (initialFile?.text) {
      const clean = normalizeLargeText(initialFile.text);
      setFileName(initialFile.name);
      setRawText(clean);
      setMaterialId(initialFile.materialId);
      setOriginAction('keep_marked');
      setChatHistory([]);
      setInstruction('');
      const insp = inspectLargeFile(initialFile.name, clean);
      const defaultPreset =
        insp.archetype === 'wechat_chat' && insp.months.length > 1
          ? 'by_month'
          : insp.sections.length > 1
            ? 'by_section'
            : 'even_chunks';
      const initSpecs = buildDeterministicPlan(insp, defaultPreset, wb.kbPaths[0] ?? '客户资料');
      setSpecs(initSpecs);
      setCheckedIds(new Set(initSpecs.map((s) => s.id)));
      setExpandedId(initSpecs[0]?.id ?? null);
    } else if (!initialFile) {
      setFileName('');
      setRawText('');
      setMaterialId(undefined);
      setSpecs([]);
      setCheckedIds(new Set());
      setChatHistory([]);
      setInstruction('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFile?.name, initialFile?.materialId, initialFile?.text]);

  const handleLocalFile = async (file: File) => {
    if (file.size > LARGE_FILE_MAX_BYTES) {
      toast.error('单个超大文件上限 50 MB，请分批处理');
      return;
    }
    setReadingFile(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = await parseDocumentBytes(file.name, bytes);
      if (parsed.kind !== 'ok') {
        toast.error('message' in parsed ? parsed.message : '没有从这个文件里读出文字');
        return;
      }
      const clean = normalizeLargeText(parsed.text);
      setFileName(file.name);
      setRawText(clean);
      setMaterialId(undefined);
      setChatHistory([]);
      const insp = inspectLargeFile(file.name, clean);
      const defaultPreset =
        insp.archetype === 'wechat_chat' && insp.months.length > 1
          ? 'by_month'
          : insp.sections.length > 1
            ? 'by_section'
            : 'even_chunks';
      const initSpecs = buildDeterministicPlan(insp, defaultPreset, wb.kbPaths[0] ?? '客户资料');
      setSpecs(initSpecs);
      setCheckedIds(new Set(initSpecs.map((s) => s.id)));
      setExpandedId(initSpecs[0]?.id ?? null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '文件读取失败');
    } finally {
      setReadingFile(false);
    }
  };

  const applyPreset = (preset: 'by_month' | 'by_speaker' | 'by_section' | 'even_chunks') => {
    if (!inspection) return;
    const next = buildDeterministicPlan(inspection, preset, wb.kbPaths[0] ?? '客户资料');
    setSpecs(next);
    setCheckedIds(new Set(next.map((s) => s.id)));
    setExpandedId(next[0]?.id ?? null);
  };

  const askAiPlan = async (promptText: string) => {
    const q = promptText.trim();
    if (!q || !inspection || planning) return;
    setPlanning(true);
    setInstruction('');
    const nextHist = [...chatHistory, { role: 'user' as const, text: q }];
    setChatHistory(nextHist);
    try {
      const res = await planFn({
        data: {
          inspection,
          instruction: q,
          history: chatHistory,
          knownCategories: wb.kbPaths,
        },
      });
      setChatHistory([...nextHist, { role: 'assistant', text: res.reply }]);
      setSpecs(res.specs);
      setCheckedIds(new Set(res.specs.map((s) => s.id)));
      setExpandedId(res.specs[0]?.id ?? null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'AI 规划拆法没有成功，请换个说法或用左侧快捷切分');
    } finally {
      setPlanning(false);
    }
  };

  const subdivideCard = (specId: string) => {
    if (!rawText) return;
    const next: SplitSpec[] = [];
    const nextChecked = new Set(checkedIds);
    for (const s of specs) {
      if (s.id === specId) {
        const sub = subdivideSpecByChars(rawText, s, 35_000);
        next.push(...sub);
        if (nextChecked.has(s.id)) {
          nextChecked.delete(s.id);
          for (const part of sub) nextChecked.add(part.id);
        }
      } else {
        next.push(s);
      }
    }
    setSpecs(next);
    setCheckedIds(nextChecked);
  };

  const selectedPreviews = previews.filter((p) => checkedIds.has(p.spec.id) && !p.empty);
  const hasOverCapSelected = mode === 'verbatim' && selectedPreviews.some((p) => p.overCap);

  const runCommit = async () => {
    if (!selectedPreviews.length || committing) return;
    if (hasOverCapSelected) {
      toast.error('还有勾选的子卡片超过 4 万字，请先点卡片上的「再细分」');
      return;
    }
    try {
      const parts: { title: string; category: string; content: string; lineRange: string }[] = [];
      for (let i = 0; i < selectedPreviews.length; i += 1) {
        const item = selectedPreviews[i]!;
        let content = item.content;
        if (mode === 'distill') {
          setCommitting(`正在提炼第 ${i + 1}/${selectedPreviews.length} 份…`);
          const res = await distillFn({
            data: {
              originName: fileName || '大文件',
              title: item.spec.title,
              lineRange: item.lineRange,
              rawSlice: item.content.slice(0, MAX_CHARS),
              instruction: chatHistory.filter((h) => h.role === 'user').map((h) => h.text).join('；'),
            },
          });
          content = res.distilled;
        } else {
          const note = formatProvenanceNote(fileName || '大文件', item.lineRange, 'verbatim');
          const room = MAX_CHARS - note.length - 4;
          content = `${note}\n\n${content.slice(0, room)}`;
        }
        parts.push({
          title: item.spec.title,
          category: item.spec.category,
          content,
          lineRange: item.lineRange,
        });
      }

      setCommitting('正在保存子文件到知识库…');
      await commitFn({
        data: {
          originName: fileName || '大文件',
          ...(materialId ? { originMaterialId: materialId } : {}),
          originAction: materialId ? originAction : 'ignore',
          mode,
          parts,
        },
      });
      await wb.refresh();
      toast.success(`已生成并入库 ${parts.length} 份子文件`);
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '生成子文件失败，请重试');
    } finally {
      setCommitting('');
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!committing && !planning) onOpenChange(o); }}>
      <DialogContent className="flex max-h-[90vh] max-w-5xl flex-col" data-testid="large-file-split-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Scissors className="size-4 text-primary" />
            大文件对话式拆分
          </DialogTitle>
          <DialogDescription>
            支持最高 50 MB / 200 万字的超长微信聊天记录或长文档。默认「原文精准切片」100% 忠实原话，也可随时和 AI 对话调整拆法。
          </DialogDescription>
        </DialogHeader>

        {!inspection ? (
          <div className="my-4 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-border bg-muted/20 p-10 text-center">
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md,.markdown,.csv,.json,.html,.htm,.pdf,.docx,.pptx,.xlsx"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.currentTarget.value = '';
                if (f) void handleLocalFile(f);
              }}
            />
            <Upload className="size-8 text-primary" />
            <p className="mt-3 text-sm font-medium">选择一份超大聊天记录或长文档（最大 50 MB）</p>
            <p className="mt-1 text-xs text-muted-foreground">
              支持 TXT、Markdown、CSV、JSON、HTML、PDF、Word(.docx)、PPT(.pptx)、Excel(.xlsx)；仅在浏览器抽文字，不上传原始文件。
            </p>
            <Button type="button" className="mt-4" disabled={readingFile} onClick={() => fileRef.current?.click()} data-testid="split-pick-file">
              {readingFile ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
              {readingFile ? '正在体检解析…' : '选择文件开始体检'}
            </Button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            {/* 第一步：顶部文件结构体检卡 */}
            <section className="rounded-2xl border border-border bg-muted/30 p-3.5 text-xs" aria-label="文件体检卡">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                    <FileText className="size-3.5 text-primary" />
                    {inspection.fileName}
                  </span>
                  <span className="rounded-full bg-primary-soft px-2 py-0.5 font-medium text-primary">
                    {ARCHETYPE_LABEL[inspection.archetype]}
                  </span>
                  <span className="text-muted-foreground">
                    共 {(inspection.totalChars / 10000).toFixed(1)} 万字 · {inspection.totalLines.toLocaleString()} 行
                    {inspection.dateSpan ? ` · ${inspection.dateSpan.start} 至 ${inspection.dateSpan.end}` : ''}
                  </span>
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-muted p-0.5">
                  <button
                    type="button"
                    onClick={() => setMode('verbatim')}
                    className={`rounded-md px-2.5 py-1 text-xs ${mode === 'verbatim' ? 'bg-card font-medium text-foreground shadow-xs' : 'text-muted-foreground'}`}
                  >
                    原文精准切片（100% 忠实原话）
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('distill')}
                    className={`rounded-md px-2.5 py-1 text-xs ${mode === 'distill' ? 'bg-card font-medium text-foreground shadow-xs' : 'text-muted-foreground'}`}
                  >
                    AI 提炼整理（总结 FAQ）
                  </button>
                </div>
              </div>
              {inspection.speakers.length > 0 && (
                <p className="mt-1.5 truncate text-muted-foreground">
                  高频说话人：{inspection.speakers.slice(0, 6).map((s) => `${s.name}(${s.count})`).join(' · ')}
                </p>
              )}
              {inspection.sections.length > 0 && (
                <p className="mt-1.5 truncate text-muted-foreground">
                  识别到 {inspection.sections.length} 个章节：{inspection.sections.slice(0, 5).map((s) => s.heading).join(' / ')}
                </p>
              )}
            </section>

            {/* 第二 & 三步：左右双栏「中间预览卡片墙 + 右侧对话定拆法」 */}
            <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[1.35fr_1fr]">
              {/* 预览卡片墙 */}
              <div className="flex min-h-0 flex-col rounded-2xl border border-border bg-card p-3">
                <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold">拆分预览卡片墙（已选 {selectedPreviews.length} / {previews.length}）</span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="text-primary hover:underline"
                      onClick={() => setCheckedIds(new Set(previews.map((p) => p.spec.id)))}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="text-muted-foreground hover:underline"
                      onClick={() => setCheckedIds(new Set())}
                    >
                      全不选
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" data-testid="split-preview-list">
                  {previews.map((p) => {
                    const checked = checkedIds.has(p.spec.id);
                    const openExp = expandedId === p.spec.id;
                    return (
                      <div key={p.spec.id} className={`rounded-xl border p-2.5 text-xs ${p.empty ? 'opacity-50' : checked ? 'border-primary/40 bg-background' : 'border-border bg-muted/20'}`}>
                        <div className="flex items-start gap-2">
                          <input
                            type="checkbox"
                            checked={checked && !p.empty}
                            disabled={p.empty}
                            onChange={() => setCheckedIds((old) => {
                              const next = new Set(old);
                              if (next.has(p.spec.id)) next.delete(p.spec.id);
                              else next.add(p.spec.id);
                              return next;
                            })}
                            className="mt-1.5 size-3.5 shrink-0"
                            aria-label={`选择 ${p.spec.title}`}
                          />
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="grid gap-1.5 sm:grid-cols-[1.4fr_1fr]">
                              <Input
                                value={p.spec.title}
                                maxLength={120}
                                aria-label="子文件标题"
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setSpecs((prev) => prev.map((s) => (s.id === p.spec.id ? { ...s, title: v } : s)));
                                }}
                                className="h-7 text-xs font-medium"
                              />
                              <Input
                                list="split-kb-paths"
                                value={p.spec.category}
                                maxLength={130}
                                aria-label="目标分类"
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setSpecs((prev) => prev.map((s) => (s.id === p.spec.id ? { ...s, category: v } : s)));
                                }}
                                className="h-7 text-xs"
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                              <span>{p.charCount.toLocaleString()} 字</span>
                              <span>·</span>
                              <span>{p.itemCount} 段</span>
                              {p.lineRange && (
                                <>
                                  <span>·</span>
                                  <span>第 {p.lineRange} 行</span>
                                </>
                              )}
                              {p.overCap && (
                                <span className="inline-flex items-center gap-1 font-medium text-attention-foreground">
                                  <AlertTriangle className="size-3" />
                                  超出 4 万字
                                  <button
                                    type="button"
                                    onClick={() => subdivideCard(p.spec.id)}
                                    className="rounded bg-attention-soft px-1.5 py-0.5 text-primary hover:underline"
                                  >
                                    一键再细分
                                  </button>
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => setExpandedId(openExp ? null : p.spec.id)}
                                className="ml-auto inline-flex items-center gap-0.5 text-primary hover:underline"
                              >
                                {openExp ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                                开头预览
                              </button>
                            </div>
                            {openExp && p.headExcerpt && (
                              <div className="rounded-lg bg-muted/50 p-2 font-mono text-[11px] leading-relaxed text-foreground">
                                <p className="whitespace-pre-wrap">{p.headExcerpt}…</p>
                                {p.tailExcerpt && (
                                  <p className="mt-1 border-t border-border pt-1 text-muted-foreground">……{p.tailExcerpt}</p>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  <datalist id="split-kb-paths">{wb.kbPaths.map((c) => <option key={c} value={c} />)}</datalist>
                </div>
              </div>

              {/* 右侧对话定拆法 */}
              <div className="flex min-h-0 flex-col rounded-2xl border border-border bg-card p-3">
                <p className="flex items-center gap-1.5 text-xs font-semibold">
                  <MessageSquare className="size-3.5 text-primary" />
                  对话定拆法（零废话调边界）
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {inspection.months.length > 0 && (
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => applyPreset('by_month')}>按月份切分</Button>
                  )}
                  {inspection.speakers.length > 1 && (
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => applyPreset('by_speaker')}>按说话人切</Button>
                  )}
                  {inspection.sections.length > 1 && (
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => applyPreset('by_section')}>按章节目录</Button>
                  )}
                  <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => applyPreset('even_chunks')}>按 3.5 万字均分</Button>
                </div>

                <div className="my-2 min-h-24 flex-1 space-y-2 overflow-y-auto rounded-xl bg-muted/25 p-2.5 text-xs">
                  {chatHistory.length === 0 ? (
                    <div className="space-y-1.5 text-muted-foreground">
                      <p>点上方预设可直接按程序边界切分，也可以用大白话告诉我你要怎么拆，例如：</p>
                      <div className="flex flex-wrap gap-1">
                        {inspection.suggestedPrompts.map((p) => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => void askAiPlan(p)}
                            className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-foreground hover:border-primary"
                          >
                            <Sparkles className="mr-1 inline size-2.5 text-primary" />
                            {p}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    chatHistory.map((m, i) => (
                      <div key={i} className={`rounded-lg px-2.5 py-1.5 ${m.role === 'user' ? 'ml-6 bg-primary text-primary-foreground' : 'mr-4 border border-border bg-card text-foreground'}`}>
                        {m.text}
                      </div>
                    ))
                  )}
                </div>

                <form
                  className="flex gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void askAiPlan(instruction);
                  }}
                >
                  <Input
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                    placeholder="例如：把近半年的报价异议拆成独立几份…"
                    aria-label="告诉 AI 怎么拆分"
                    disabled={planning}
                    className="h-8 text-xs"
                  />
                  <Button type="submit" size="sm" disabled={planning || !instruction.trim()}>
                    {planning ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                  </Button>
                </form>
              </div>
            </div>

            {/* 底部唯一主按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                {materialId ? (
                  <>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name="origin-action"
                        checked={originAction === 'keep_marked'}
                        onChange={() => setOriginAction('keep_marked')}
                      />
                      保留原文件并标记「已拆」
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name="origin-action"
                        checked={originAction === 'trash'}
                        onChange={() => setOriginAction('trash')}
                      />
                      拆完把原文件移入回收站
                    </label>
                  </>
                ) : (
                  <span className="text-muted-foreground">每份子文件会自动带上原文出处行号定位</span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" disabled={!!committing} onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!selectedPreviews.length || hasOverCapSelected || !!committing}
                  onClick={() => void runCommit()}
                  data-testid="split-commit-btn"
                >
                  {committing ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                  {committing || `确认生成 ${selectedPreviews.length} 份子文件`}
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
