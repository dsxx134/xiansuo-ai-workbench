import { ArrowDown, Bot, FileOutput, Hand, ShieldAlert, UserCheck } from 'lucide-react';
import type { WorkflowStep } from '@/lib/workbench-engine';

const NEED: Record<string, string> = { business: '我的业务', client: '客户资料', knowledge: '知识库文件' };
const RISK: Record<string, string> = { publish: '对外发布', contact: '联系客户', spend: '花钱' };

// 一套 SOP 的流转图：每一步用什么、谁来做、交出什么、哪里停下来等人。
export function SopFlow({ steps }: { steps: WorkflowStep[] }) {
  return (
    <ol className="space-y-1" aria-label="流转关系">
      {steps.map((s, i) => { const risky = s.kind !== 'work'; return (
        <li key={s.id}>
          {i > 0 && <div className="flex justify-center py-0.5 text-border" aria-hidden><ArrowDown className="size-4" /></div>}
          <div className="grid gap-2 rounded-xl border border-border bg-card p-3 text-sm xl:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1fr)] xl:items-stretch">
            <div className="rounded-lg bg-muted p-2.5">
              <p className="text-xs text-muted-foreground">用到</p>
              <p className="mt-0.5">{[...(i > 0 ? ['前面确认过的成果'] : []), ...s.needs.map((n) => NEED[n] ?? n)].join('、') || '只用你交代的话'}</p>
              {s.ask.trim() && <p className="mt-2 flex gap-1.5 rounded-md bg-attention-soft p-1.5 text-xs text-attention-foreground"><Hand className="mt-0.5 size-3.5 shrink-0" /><span>开始前你要补充：{s.ask}</span></p>}
            </div>
            <div className="min-w-0 px-1 py-1">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">{risky ? <ShieldAlert className="size-3.5 text-attention" /> : <Bot className="size-3.5 text-primary" />}第 {i + 1} 步 · {risky ? `${RISK[s.kind] ?? s.kind}，只能你本人确认` : 'AI 来做'}</p>
              <p className="mt-0.5 font-medium">{s.title}</p>
              {s.detail && <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{s.detail}</p>}
            </div>
            <div className="rounded-lg bg-muted p-2.5">
              <p className="text-xs text-muted-foreground">交出</p>
              <p className="mt-0.5 flex items-center gap-1.5"><FileOutput className="size-3.5 text-muted-foreground" />{risky ? '你的决定' : s.outputName || s.output}</p>
              {!risky && s.outputPath && <p className="mt-1 truncate text-xs text-muted-foreground">存到 知识库 / {s.outputPath}</p>}
              <p className={`mt-2 flex items-center gap-1.5 text-xs ${s.requiresConfirmation || risky || s.pauseOnQuestion ? 'text-attention-foreground' : 'text-muted-foreground'}`}><UserCheck className="size-3.5" />{s.requiresConfirmation || risky ? '停下来，你确认或微调后才往下' : s.pauseOnQuestion ? '做完直接往下；有疑问必须当场停' : '做完直接往下'}</p>
            </div>
          </div>
        </li>
      ); })}
    </ol>
  );
}
