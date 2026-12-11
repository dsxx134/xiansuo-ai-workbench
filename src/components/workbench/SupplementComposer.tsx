import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { BookOpen, Check, ImagePlus, Loader2, Paperclip, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { isImageFile, readImageAttachment } from '@/lib/image-upload';
import type { ImageRef } from '@/lib/workbench-engine';
import { KNOWLEDGE_ACCEPT } from '@/lib/knowledge';
import { searchKnowledge } from '@/lib/workbench.functions';
import { materialGroup, materialName, useWorkbench } from '@/lib/workbench-store';

export interface SupplementDraft {
  text: string;
  materialIds: string[];
  images: ImageRef[];
}

// 统一的补充输入区：文字 + 引用知识库文件 + 附文件/图片（支持直接 Ctrl+V 粘贴截图）。
export function SupplementComposer({
  label, placeholder, value, onChange, materialIds, onMaterialIds, images, onImages,
  chips, disabled = false, compact = false, maxLength = 2000, roomy = false, inline = false, attach = true, onSubmit, actions, toolbarLeft,
}: {
  label: string; placeholder: string; value: string; onChange: (v: string) => void;
  materialIds: string[]; onMaterialIds: (ids: string[]) => void;
  images: ImageRef[]; onImages: (imgs: ImageRef[]) => void;
  chips?: readonly string[]; disabled?: boolean; compact?: boolean; maxLength?: number;
  // roomy：首页交代一件事用的大输入区，外框由页面自己画。
  roomy?: boolean;
  inline?: boolean; attach?: boolean; onSubmit?: () => void; actions?: ReactNode; toolbarLeft?: ReactNode;
}) {
  const wb = useWorkbench();
  const search = useServerFn(searchKnowledge);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Record<string, string>>({});
  const [reading, setReading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const el = areaRef.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 128)}px`; }, [value]);

  useEffect(() => {
    const t = q.trim();
    if (t.length < 2 || !wb.userId) { setHits({}); return; }
    let live = true;
    const timer = setTimeout(() => { void search({ data: { q: t } }).then((r) => { if (live) setHits(Object.fromEntries(r.map((x) => [x.id, x.snippet]))); }).catch(() => undefined); }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [q, wb.userId]);

  const query = q.trim().toLowerCase();
  const shown = wb.materials.filter((m) => !query || m.id in hits || [m.title, m.category, m.path, wb.demoMode ? '' : m.content].some((x) => x.toLowerCase().includes(query))).slice(0, 60);
  const chosen = wb.materials.filter((m) => materialIds.includes(m.id));
  const toggleMat = (id: string) => onMaterialIds(materialIds.includes(id) ? materialIds.filter((x) => x !== id) : [...materialIds, id].slice(0, 20));

  const addFiles = async (list: FileList | File[] | null) => {
    const files = list ? Array.from(list) : [];
    if (!files.length) return;
    setReading(true);
    try {
      let nextIds = [...materialIds];
      let nextImgs = [...images];
      for (const file of files) {
        if (isImageFile(file)) {
          if (nextImgs.length >= 3) { toast.error('单次最多附 3 张图片'); break; }
          const img = await readImageAttachment(file);
          if (img && !nextImgs.some((x) => x.dataUrl === img.dataUrl)) nextImgs = [...nextImgs, img];
        } else {
          const id = await wb.addFile(file);
          if (id && !nextIds.includes(id)) nextIds = [...nextIds, id].slice(0, 20);
        }
      }
      onMaterialIds(nextIds);
      onImages(nextImgs);
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const imgs = Array.from(e.clipboardData.items).filter((it) => it.kind === 'file' && it.type.startsWith('image/')).map((it) => it.getAsFile()).filter((f): f is File => !!f);
    if (!imgs.length) return;
    e.preventDefault();
    void addFiles(imgs);
  };

  const picker = (
              <Command shouldFilter={false}>
                <CommandInput value={q} onValueChange={setQ} placeholder="搜知识库标题、分类或正文…" />
                <CommandList>
                  <CommandEmpty>{wb.materials.length ? '没找到匹配的资料，可以直接上传文件。' : '知识库还是空的，可以直接附文件或图片。'}</CommandEmpty>
                  <CommandGroup>
                    {shown.map((m) => {
                      const on = materialIds.includes(m.id);
                      return (
                        <CommandItem key={m.id} value={m.id} onSelect={() => toggleMat(m.id)}>
                          <Check className={`size-4 shrink-0 ${on ? 'opacity-100' : 'opacity-0'}`} />
                          <span className="min-w-0">
                            <span className="block truncate">{materialName(m, wb.demoMode)}</span>
                            <span className="block truncate text-xs text-muted-foreground">{materialGroup(m)}{m.path ? ` · ${m.path}` : ''}</span>
                            {hits[m.id] && !wb.demoMode && <span className="block truncate text-xs text-muted-foreground">…{hits[m.id]}…</span>}
                          </span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                </CommandList>
              </Command>
  );
  const tags = (
    <>
      {(chosen.length > 0 || images.length > 0) && (
        <div className="mt-2 flex flex-wrap gap-1.5 border-t border-border/60 pt-2" aria-label="本次附带的资料和图片">
          {chosen.map((m) => (
            <span key={m.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-primary/30 bg-primary-soft py-0.5 pl-2 pr-1 text-xs text-primary" data-testid="cited-material">
              <BookOpen className="size-3 shrink-0" />
              <span className="truncate">{materialName(m, wb.demoMode)}</span>
              <button type="button" aria-label={`移除引用 ${materialName(m, wb.demoMode)}`} disabled={disabled} onClick={() => toggleMat(m.id)} className="rounded-full p-0.5 hover:text-destructive"><X className="size-3" /></button>
            </span>
          ))}
          {images.map((im, i) => (
            <span key={`${im.name}-${i}`} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted p-1 pr-1.5 text-xs" data-testid="attached-image">
              <img src={im.dataUrl} alt={im.name} className="size-7 rounded object-cover" />
              <span className="max-w-28 truncate">{im.name}</span>
              <button type="button" aria-label={`移除图片 ${im.name}`} disabled={disabled} onClick={() => onImages(images.filter((_, idx) => idx !== i))} className="rounded-full p-0.5 text-muted-foreground hover:text-destructive"><X className="size-3" /></button>
            </span>
          ))}
        </div>
      )}
    </>
  );
  const fileInput = (
          <input ref={fileRef} type="file" multiple accept={KNOWLEDGE_ACCEPT} aria-label="附文件、办公文档或图片" className="sr-only" onChange={(e) => { const list = Array.from(e.target.files ?? []); e.currentTarget.value = ''; void addFiles(list); }} />
  );

  // inline + toolbarLeft：HiFox 风格双行胶囊输入（上方全宽输入框，左下 `+` 与引擎/模型选择器，右下停止/发送）。
  if (inline && toolbarLeft) return (
    <div className="rounded-2xl border border-input bg-card px-2.5 pb-2 pt-2 focus-within:border-primary" data-testid="supplement-composer">
      {attach && fileInput}
      <Textarea
        ref={areaRef}
        rows={1}
        aria-label={label}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onPaste={attach ? onPaste : undefined}
        onKeyDown={onSubmit ? (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSubmit(); } } : undefined}
        placeholder={placeholder}
        className="max-h-32 min-h-8 w-full resize-none border-0 bg-transparent px-1 py-0.5 text-sm shadow-none focus-visible:ring-0 md:text-sm"
      />
      {tags}
      <div className="mt-1.5 flex items-center justify-between gap-1.5" data-testid="composer-toolbar">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {attach && wb.userId && (
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger asChild>
                <Button type="button" variant="ghost" size="icon" disabled={disabled || reading} aria-label="引用知识库，或附文件、图片" title="引用知识库，或附文件、图片（也可以直接粘贴截图）" className="size-7 shrink-0 rounded-lg text-muted-foreground hover:text-foreground" data-testid="cite-kb-btn">
                  {reading ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-80 p-0" align="start" side="top">
                <button type="button" onClick={() => { setOpen(false); fileRef.current?.click(); }} className="flex w-full items-center gap-2 border-b border-border px-3 py-2 text-left text-sm hover:bg-muted" data-testid="attach-file-btn"><Paperclip className="size-4 text-muted-foreground" />附文件 / 图片</button>
                {picker}
              </PopoverContent>
            </Popover>
          )}
          {toolbarLeft}
        </div>
        {actions && <div className="flex shrink-0 items-center justify-end gap-1">{actions}</div>}
      </div>
    </div>
  );

  // inline：卡片里回答和侧边对话栏用的输入。一行高、写多了自己长高；引用知识库和附件收进左边一个「+」；按钮嵌在右侧同一行。
  if (inline) return (
    <div className="rounded-xl border border-input bg-card px-1.5 py-1 focus-within:border-primary" data-testid="supplement-composer">
      <div className="flex flex-wrap items-end gap-1">
        {attach && wb.userId && (
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="icon" disabled={disabled || reading} aria-label="引用知识库，或附文件、图片" title="引用知识库，或附文件、图片（也可以直接粘贴截图）" className="size-8 shrink-0 rounded-lg text-muted-foreground hover:text-foreground" data-testid="cite-kb-btn">
                {reading ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-80 p-0" align="start" side="top">
              <button type="button" onClick={() => { setOpen(false); fileRef.current?.click(); }} className="flex w-full items-center gap-2 border-b border-border px-3 py-2 text-left text-sm hover:bg-muted" data-testid="attach-file-btn"><Paperclip className="size-4 text-muted-foreground" />附文件 / 图片</button>
              {picker}
            </PopoverContent>
          </Popover>
        )}
        {attach && fileInput}
        <Textarea
          ref={areaRef}
          rows={1}
          aria-label={label}
          value={value}
          maxLength={maxLength}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onPaste={attach ? onPaste : undefined}
          onKeyDown={onSubmit ? (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSubmit(); } } : undefined}
          placeholder={placeholder}
          className="max-h-32 min-h-8 min-w-28 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 text-sm shadow-none focus-visible:ring-0 md:text-sm"
        />
        {actions && <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1 pb-0.5">{actions}</div>}
      </div>
      {tags}
    </div>
  );

  return (
    <div className={roomy ? '' : 'rounded-xl border border-input bg-card p-2.5 focus-within:border-primary'} data-testid="supplement-composer">
      <Textarea
        aria-label={label}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onPaste={onPaste}
        placeholder={placeholder}
        className={`${roomy ? 'min-h-28 resize-none text-base' : `${compact ? 'min-h-16' : 'min-h-20'} resize-y text-sm`} border-0 bg-transparent p-1 shadow-none focus-visible:ring-0`}
      />
      {tags}
      {wb.userId && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm" disabled={disabled} className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground" data-testid="cite-kb-btn">
                <BookOpen className="size-3.5" />引用知识库{materialIds.length ? ` (${materialIds.length})` : ''}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-80 p-0" align="start">
              {picker}
            </PopoverContent>
          </Popover>
          {fileInput}
          <Button type="button" variant="ghost" size="sm" disabled={disabled || reading} onClick={() => fileRef.current?.click()} className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground" data-testid="attach-file-btn">
            {images.length ? <ImagePlus className="size-3.5" /> : <Paperclip className="size-3.5" />}{reading ? '读取中…' : '附文件 / 图片'}
          </Button>
          <span className="ml-auto hidden text-[11px] text-muted-foreground sm:inline">支持直接粘贴截图</span>
        </div>
      )}
      {chips && chips.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5" aria-label="常用的意见">
          {chips.map((c) => (
            <button key={c} type="button" disabled={disabled} onClick={() => onChange(value ? `${value}；${c}` : c)} className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs text-foreground hover:border-primary hover:text-primary">{c}</button>
          ))}
        </div>
      )}
    </div>
  );
}
