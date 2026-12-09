import { ChatPanel, SopProposalCard, SystemSopBanner, useBoardChat, type StackCard } from './ChatPanel';
import { useWorkbench } from '@/lib/workbench-store';

const STARTERS = ['把没归类的事归到合适的项目', '现在先处理哪一件', '新建一件事：', '帮我起草一套 SOP'];

// 任务清单右侧对话栏：统一使用 ChatPanel（贴顶到底、嵌入发送、会话切换、排队/打断、可引用资料与起草 SOP）。
export function TaskListChat({ onClose, onOpen }: { onClose?: () => void; onOpen?: () => void }) {
  const wb = useWorkbench();
  const c = useBoardChat('tasks', onOpen);
  const chips = c.busy ? [] : c.last?.role === 'ai' && c.last.suggestions.length ? c.last.suggestions : STARTERS;

  const stack: StackCard[] = [
    ...(wb.tasks.length > 0 ? [{
      key: 'tasks-overview',
      label: '当前任务与 SOP',
      summary: `${wb.pendingCount} 件等你处理 · 共 ${wb.tasks.length} 件 · ${wb.playbooks.length} 套 SOP`,
      content: (
        <div className="space-y-1.5 text-xs text-muted-foreground">
          <p>可以直接让 AI 按项目/优先级/长短期归类、批量新建或列出要删除的任务，也可以直接起草一套新 SOP。</p>
          {wb.playbooks.length > 0 && (
            <p className="truncate">已有 SOP：{wb.playbooks.slice(0, 5).map((p) => `「${p.title}」`).join('、')}{wb.playbooks.length > 5 ? ` 等 ${wb.playbooks.length} 套` : ''}</p>
          )}
        </div>
      ),
    }] : []),
  ];

  return (
    <ChatPanel
      title="和 AI 说任务"
      hint="AI 只提方案，你点了才生效"
      label="和 AI 说任务"
      placeholder="想怎么归类、要新建或清理哪些事，或起草 SOP…"
      testId="tasks-chat"
      topBanner={<SystemSopBanner surface="tasks" />}
      onClose={onClose}
      empty="可以让它把任务归到项目、调优先级和长短期，也可以说要新建或删掉哪几件事，或起草一套新 SOP。它只列方案：归类点「就这么定」才生效，新建和删除在左边逐项点。"
      messages={c.messages}
      live={c.live}
      chips={chips}
      onChip={(text) => (text.endsWith('：') ? c.setDraft({ text }) : void c.send({ text, materialIds: [], images: [] }))}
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
