import { useServerFn } from '@tanstack/react-start';
import { useQuery } from '@tanstack/react-query';
import { getReview } from '@/lib/workbench.functions';
import { reviewSuggestions } from '@/lib/workbench-engine';
import { useWorkbench } from '@/lib/workbench-store';
import { Link } from '@tanstack/react-router';
export function ReviewPanel({taskId}:{taskId:string}){const {userId}=useWorkbench();const get=useServerFn(getReview);const q=useQuery({queryKey:['review',taskId,userId],queryFn:()=>get({data:{id:taskId}}),enabled:!!userId});return <div className="mt-6 rounded-xl border border-border bg-muted p-4"><h2 className="font-medium">这件事的复盘</h2><p className="mt-1 text-xs text-muted-foreground">按规则汇总，不是 AI 生成的分析。</p>{q.isLoading?<p>正在读取运行记录…</p>:reviewSuggestions(q.data??[]).map(s=><p key={s} className="mt-2 text-sm">{s}</p>)}<Link to="/playbooks" className="mt-3 block text-sm text-primary">去“业务 SOP”调整</Link></div>;}
