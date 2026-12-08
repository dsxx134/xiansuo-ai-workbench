import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { toast } from 'sonner';
import { scanKnowledgeConflicts } from '@/lib/knowledge-conflict.functions';
import { useWorkbench } from '@/lib/workbench-store';

export interface ConflictWatch { found: number; open: number; left: number; waiting: boolean }

// 知识库里的资料一有新增或改动，就自动查一次有没有和别的资料说法对不上的；查到了弹通知，指到知识库去对齐。
// 待查太多（第一次）时不自动查，只报还有多少份，等机主在知识库里点“查一遍”。失败不自动重试。
export function useConflictWatch() {
  const wb = useWorkbench();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const scan = useServerFn(scanKnowledgeConflicts);
  const docs = wb.materials.filter((m) => m.kind === 'knowledge' || m.kind === 'business');
  const signature = `${docs.length}:${docs.reduce((max, m) => (m.updated_at > max ? m.updated_at : max), '')}`;
  const key = ['kb-conflict-scan', wb.userId, signature] as const;
  const notify = (n: number) => toast.warning(`知识库里发现 ${n} 处说法对不上`, {
    description: '两份资料对同一件事写得不一样。去看一眼，定下以哪个为准，AI 以后就照这个来。', duration: 20000,
    action: { label: '去对齐', onClick: () => void navigate({ to: '/materials', search: { tab: 'files' }, hash: 'conflicts' }) },
  });
  const run = async (force: boolean, onStep?: (left: number) => void): Promise<ConflictWatch> => {
    let found = 0; let last: ConflictWatch = { found: 0, open: 0, left: 0, waiting: false };
    // 一次查一批；自动查最多三批，机主点的查到完为止（上限 60 批）。
    for (let i = 0; i < (force ? 60 : 3); i += 1) {
      last = await scan({ data: { force } });
      found += last.found; onStep?.(last.left);
      if (last.waiting || last.left <= 0) break;
    }
    if (found) { await wb.refresh(); notify(found); }
    return { ...last, found };
  };
  const query = useQuery({ queryKey: key, queryFn: () => run(false), enabled: !!wb.userId && !wb.demoMode && docs.length > 1, staleTime: Infinity, gcTime: Infinity, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const scanAll = async (onStep: (left: number) => void) => { const r = await run(true, onStep); qc.setQueryData(key, r); return r; };
  return { state: query.data ?? null, checking: query.isFetching, failed: query.isError, scanAll };
}
