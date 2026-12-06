import { useState } from 'react';
import { Check, ChevronsUpDown, FolderPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cleanCategory } from '@/lib/knowledge';
import { useWorkbench } from '@/lib/workbench-store';

// 选知识库里的一个位置：搜已有的分类；没有合适的，输入名称直接新建一个。
export function CategoryPicker({ value, onPick, disabled = false }: { value: string; onPick: (path: string) => Promise<unknown> | void; disabled?: boolean }) {
  const wb = useWorkbench();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const typed = cleanCategory(q);
  const shown = wb.kbPaths.filter((p) => !q.trim() || p.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 60);
  const pick = async (path: string, create: boolean) => { setOpen(false); setQ(''); if (create && !(await wb.addFolder(path))) return; await onPick(path); };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" role="combobox" aria-expanded={open} aria-label="选择存放位置" disabled={disabled} className="max-w-full justify-between gap-2 bg-card"><span className="truncate">{value ? `知识库 / ${value}` : '选存放位置'}</span><ChevronsUpDown className="size-3.5 shrink-0 opacity-60" /></Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput value={q} onValueChange={setQ} placeholder="搜分类，或输入新名称（如 客户资料/方案）" />
          <CommandList>
            <CommandEmpty>没有这个分类。</CommandEmpty>
            <CommandGroup>
              {shown.map((p) => <CommandItem key={p} value={p} onSelect={() => void pick(p, false)}><Check className={`size-4 shrink-0 ${p === value ? 'opacity-100' : 'opacity-0'}`} /><span className="truncate">{p}</span></CommandItem>)}
              {typed && !wb.kbPaths.includes(typed) && <CommandItem value={`new:${typed}`} onSelect={() => void pick(typed, true)}><FolderPlus className="size-4 shrink-0 text-primary" /><span className="truncate">新建「{typed}」</span></CommandItem>}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
