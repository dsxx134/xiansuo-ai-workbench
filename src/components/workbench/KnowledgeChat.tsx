import { ChatPanel, SopProposalCard, SystemSopBanner, useBoardChat, type StackCard } from './ChatPanel';
import { useWorkbench } from '@/lib/workbench-store';

const STARTERS = ['帮我把未分类的资料归好类', '哪些资料说法对不上', '根据知识库起草一套 SOP'];

// 知识库页右侧对话栏：统一使用 ChatPanel（贴顶到底、嵌入发送、会话切换、排队/打断、可引用资料与图片、可起草 SOP）。
export function KnowledgeChat({ onClose, onOpen }: { onClose?: () => void; onOpen?: () => void }) {
  const wb = useWorkbench();
  const c = useBoardChat('knowledge', onOpen);
  const chips = c.busy ? [] : c.last?.role === 'ai' && c.last.suggestions.length ? c.last.suggestions : STARTERS;
  const openConflicts = wb.kb.conflicts.filter((x) => x.status === 'open').length;
  const unsorted = wb.materials.filter((m) => m.kind === 'knowledge' && !m.category).length;

  const stack: StackCard[] = [
    ...(wb.materials.length > 0 ? [{
      key: 'kb-overview',
      label: '当前知识库',
      summary: `${wb.materials.length} 份资料${unsorted ? ` · ${unsorted} 份未分类` : ''}${openConflicts ? ` · ${openConflicts} 处冲突` : ''}`,
      content: (
        <div className="space-y-1.5 text-xs text-muted-foreground">
          <p>知识库文件 {wb.materials.filter((m) => m.kind === 'knowledge').length} 份 · 业务资料 {wb.materials.filter((m) => m.kind === 'business').length} 份 · 客户资料 {wb.materials.filter((m) => m.kind === 'client').length} 份。</p>
          {unsorted > 0 && <p>还有 {unsorted} 份资料没归类，可以让 AI 先出一版分类方案。</p>}
          {openConflicts > 0 && <p className="text-attention-foreground">有 {openConflicts} 处说法对不上，可以在左侧顶部冲突卡片里定口径或忽略。</p>}
        </div>
      ),
      ...(openConflicts ? { tone: 'attention' as const } : {}),
    }] : []),
  ];

  return (
    <ChatPanel
      title="和 AI 说知识库"
      hint="AI 只提方案，你点了才生效"
      label="和 AI 说知识库"
      placeholder="哪些资料该放哪、哪两份对不上，或起草 SOP…"
      testId="kb-chat"
      topBanner={<SystemSopBanner surface="knowledge" />}
      onClose={onClose}
      empty="可以让它整理分类、讲清哪两份资料说法对不上、看看还缺什么资料，或者结合知识库直接起草一套 SOP。所有方案都在页面上点了才生效。"
      messages={c.messages}
      live={c.live}
      chips={chips}
      onChip={(text) => void c.send({ text, materialIds: [], images: [] })}
      stack={stack}
      draft={c.draft}
      onDraft={c.setDraft}
      onSend={(s) => void c.send(s)}
      onStop={c.stop}
      sessions={c.sessions}
      footer={<SopProposalCard />}
    />
  );
}
