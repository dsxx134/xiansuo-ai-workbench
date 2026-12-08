import { Link } from '@tanstack/react-router';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { LineBasis } from '@/lib/workbench-engine';
import { materialPath, useWorkbench } from '@/lib/workbench-store';

// 一句话后面的小角标：点开看它引用了知识库里哪些资料，还是来自你说的话，还是 AI 的推测。
// none：没有引用资料时的说法（成果卡用：可能来自你的话、前面的成果，也可能是推测）。
export function SourceBadge({ basis, subject = '这句话', none }: { basis: LineBasis; subject?: string; none?: { label: string; text: string } }) {
  const wb = useWorkbench();
  const cited = basis.from === 'material' && basis.sources.length > 0;
  const label = cited ? `资料 ${basis.sources.length}` : none ? none.label : basis.from === 'said' ? '你说的' : '推测';
  const tone = cited ? 'bg-primary-soft text-primary' : basis.from === 'said' ? 'bg-muted text-muted-foreground' : 'bg-attention-soft text-attention-foreground';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" data-testid="source-badge" aria-label={`${subject}的依据：${label}`} className={`ml-1 inline-flex -translate-y-1 items-center whitespace-nowrap rounded-full px-1.5 py-px align-baseline text-[10px] font-medium leading-4 hover:ring-1 hover:ring-primary ${tone}`}>{label}</button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3 text-sm">
        <p className="text-xs font-medium text-muted-foreground">{subject}的依据</p>
        {cited ? (
          <ul className="mt-2 space-y-2">
            {basis.sources.map((s) => {
              const m = wb.materials.find((x) => x.id === s.id);
              return (
                <li key={s.id} className="min-w-0">
                  <span className="block truncate font-medium">{wb.mask(m?.title ?? s.title)}</span>
                  <span className="block truncate text-xs text-muted-foreground">{m ? `知识库 / ${materialPath(m)}` : '这份资料已经不在知识库里了'}</span>
                </li>
              );
            })}
            <li><Link to="/materials" search={{ tab: 'files' }} className="text-xs text-primary hover:underline">去知识库看原文</Link></li>
          </ul>
        ) : none ? (
          <p className="mt-2 leading-relaxed">{none.text}</p>
        ) : basis.from === 'said' ? (
          <p className="mt-2 leading-relaxed">来自你这次说的话或补充说明，没有引用知识库里的资料。</p>
        ) : (
          <p className="mt-2 leading-relaxed">知识库和你说的话里都没有找到依据，这是 AI 的推测，请你核对一下。</p>
        )}
      </PopoverContent>
    </Popover>
  );
}
