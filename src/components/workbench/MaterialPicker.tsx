import { useEffect, useRef, useState } from 'react';
import { useServerFn } from '@tanstack/react-start';
import { Check, ChevronsUpDown, Paperclip, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { KNOWLEDGE_ACCEPT } from '@/lib/knowledge';
import { searchKnowledge } from '@/lib/workbench.functions';
import { materialGroup, materialName, useWorkbench } from '@/lib/workbench-store';

// 选资料：可搜索的下拉框（标题、分类、本地路径、正文都能搜），也可以直接传一个文件。
export function MaterialPicker({ selected, onAdd, onRemove, disabled = false, label = '从知识库选资料', hideChosen = false, upload: allowUpload = true }: { selected: string[]; onAdd: (ids: string[]) => Promise<unknown> | void; onRemove?: (id: string) => Promise<unknown> | void; disabled?: boolean; label?: string; hideChosen?: boolean; upload?: boolean }) {
  const wb = useWorkbench();
  const search = useServerFn(searchKnowledge);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const text = q.trim();
    if (text.length < 2 || !wb.userId) { setHits({}); return; }
    let live = true;
    const timer = setTimeout(() => { void search({ data: { q: text } }).then((r) => { if (live) setHits(Object.fromEntries(r.map((x) => [x.id, x.snippet]))); }).catch(() => undefined); }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [q, wb.userId]);

  const text = q.trim().toLowerCase();
  const shown = wb.materials.filter((m) => !text || m.id in hits || [m.title, m.category, m.path, wb.demoMode ? '' : m.content].some((x) => x.toLowerCase().includes(text))).slice(0, 60);
  const chosen = wb.materials.filter((m) => selected.includes(m.id));
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try { const id = await wb.addFile(file); if (id) await onAdd([id]); }
    finally { setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };

  return (
    <div>
      {!hideChosen && chosen.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="已选资料">
          {chosen.map((m) => (
            <li key={m.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-card py-1 pl-2.5 pr-1.5 text-xs">
              <span className="truncate">{materialName(m, wb.demoMode)}</span>
              {onRemove && <button type="button" aria-label={`移除 ${materialName(m, wb.demoMode)}`} disabled={disabled} onClick={() => void onRemove(m.id)} className="rounded-full p-0.5 text-muted-foreground hover:text-destructive"><X className="size-3" /></button>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="outline" size="sm" role="combobox" aria-expanded={open} disabled={disabled} className="justify-between gap-2 bg-card">{label}<ChevronsUpDown className="size-3.5 opacity-60" /></Button>
          </PopoverTrigger>
          <PopoverContent className="w-80 p-0" align="start">
            <Command shouldFilter={false}>
              <CommandInput value={q} onValueChange={setQ} placeholder="搜标题、分类，或正文里的一句话…" />
              <CommandList>
                <CommandEmpty>{wb.materials.length ? '没有找到。换个词试试，或直接上传文件。' : '知识库还是空的。可以直接上传文件。'}</CommandEmpty>
                <CommandGroup>
                  {shown.map((m) => { const on = selected.includes(m.id); return (
                    <CommandItem key={m.id} value={m.id} disabled={on && !onRemove} onSelect={() => { void (on ? onRemove?.(m.id) : onAdd([m.id])); }}>
                      <Check className={`size-4 shrink-0 ${on ? 'opacity-100' : 'opacity-0'}`} />
                      <span className="min-w-0">
                        <span className="block truncate">{materialName(m, wb.demoMode)}</span>
                        <span className="block truncate text-xs text-muted-foreground">{materialGroup(m)}{m.path ? ` · ${m.path}` : ''}</span>
                        {hits[m.id] && !wb.demoMode && <span className="block truncate text-xs text-muted-foreground">…{hits[m.id]}…</span>}
                      </span>
                    </CommandItem>
                  ); })}
                </CommandGroup>
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        {allowUpload && <><input ref={fileRef} type="file" accept={KNOWLEDGE_ACCEPT} aria-label="上传资料文件或图片" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ''; void upload(f); }} />
        <Button type="button" variant="outline" size="sm" className="bg-card" disabled={disabled || uploading} onClick={() => fileRef.current?.click()}><Paperclip className="size-3.5" />{uploading ? '正在读取…' : '上传文件'}</Button></>}
      </div>
    </div>
  );
}
