import { useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { parseCsv, rowsToMaterials } from '@/lib/csv';
import { useWorkbench } from '@/lib/workbench-store';

// 导入表格：每一行存成一份客户资料。只读取文字内容，不保存文件本身。
export function ImportButton({ children, variant = 'outline', onImported }: { children: ReactNode; variant?: 'outline' | 'ghost'; onImported?: (count: number, name: string) => void }) {
  const wb = useWorkbench();
  const ref = useRef<HTMLInputElement>(null);
  const [working, setWorking] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (!wb.userId) { toast.info('登录后才能保存资料'); return; }
    if (file.size > 2_000_000) { toast.error('这个文件太大了，请控制在 2MB 以内'); return; }
    setWorking(true);
    try {
      const existing = wb.materials.filter((m) => m.kind === 'client').length;
      const rows = rowsToMaterials(parseCsv((await file.text()).replace(/\u0000/g, '')), existing).slice(0, 200);
      if (!rows.length) { toast.error('没有读到内容。请确认是带表头的表格文件（.csv）'); return; }
      const count = await wb.importClients(rows.map((r) => ({ ...r, title: r.title.slice(0, 120), content: r.content.slice(0, 40000) })), file.name.slice(0, 200));
      if (count) { toast.success(`已存入 ${count} 份客户资料`); onImported?.(count, file.name); }
    } finally { setWorking(false); if (ref.current) ref.current.value = ''; }
  };
  return <>
    <input ref={ref} type="file" accept=".csv,text/csv" aria-label="选择表格文件" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ''; void pick(f); }} />
    <Button type="button" variant={variant} size="sm" disabled={working} onClick={() => ref.current?.click()}>{working ? '正在导入…' : children}</Button>
  </>;
}
