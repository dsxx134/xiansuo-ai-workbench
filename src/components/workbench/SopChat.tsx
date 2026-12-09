import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDelete } from './ConfirmDelete';
import { ChatPanel, SopProposalCard, SystemSopBanner, useBoardChat, type StackCard } from './ChatPanel';
import { useWorkbench } from '@/lib/workbench-store';

// 业务 SOP 页右侧对话栏：和知识库、任务清单、任务页完全对齐——贴顶到底、支持多轮会话、可引用知识库和上传文件/图片来起草或修改 SOP。
const STARTERS = ['帮我起草一套朋友圈日更 SOP', '哪一步之前该让我补充？', '这套流程哪里不够稳？'];
const CREATE_NEW = '__new__';

export function SopChat({ onClose, onOpen, initialPlaybookId }: { onClose?: () => void; onOpen?: () => void; initialPlaybookId?: string | null }) {
  const wb = useWorkbench();
  const c = useBoardChat('sop', onOpen);
  const [picked, setPicked] = useState(initialPlaybookId ?? '');

  // 若从任务页带着指定 SOP 流转过来，自动选中那套 SOP（否则保持新建或当前选择）。
  useEffect(() => {
    if (wb.chatHandoff?.target === 'sop' && wb.chatHandoff.playbookId !== undefined) {
      setPicked(wb.chatHandoff.playbookId ?? CREATE_NEW);
    }
  }, [wb.chatHandoff]);

  useEffect(() => {
    if (initialPlaybookId) setPicked(initialPlaybookId);
  }, [initialPlaybookId]);

  const playbookId = picked === CREATE_NEW ? null : wb.playbooks.some((p) => p.id === picked) ? picked : wb.playbooks[0]?.id ?? null;
  const activePb = playbookId ? wb.playbooks.find((p) => p.id === playbookId) : null;
  const chips = c.busy ? [] : c.last?.role === 'ai' && c.last.suggestions.length ? c.last.suggestions : STARTERS;

  const stack: StackCard[] = [
    {
      key: 'sop-target',
      label: '对话对象',
      summary: activePb ? `调整「${activePb.title}」` : '新建一套 SOP',
      content: (
        <div className="space-y-2 text-xs">
          <p className="text-muted-foreground">选一套已有 SOP 来改步骤，或选「新建一套」结合知识库文件重新起草。</p>
          <select
            aria-label="要调整哪一套 SOP"
            value={picked === CREATE_NEW ? CREATE_NEW : (playbookId ?? CREATE_NEW)}
            onChange={(e) => setPicked(e.target.value)}
            className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            <option value={CREATE_NEW}>＋ 新建一套 SOP</option>
            {wb.playbooks.map((p) => <option key={p.id} value={p.id}>{p.title}（{p.status === 'fixed' ? '已固化' : '试跑中'}）</option>)}
          </select>
        </div>
      ),
    },
  ];

  return (
    <ChatPanel
      title="和 AI 商量 SOP"
      hint="可引用知识库和上传文件，AI 只给方案"
      label="对 AI 说"
      placeholder="说说要新建什么 SOP，或想改哪一步（可点左边 + 引用知识库或传文件）…"
      testId="sop-chat"
      topBanner={<SystemSopBanner surface="sop" />}
      onClose={onClose}
      headerExtra={
        c.messages.length > 0 ? (
          <ConfirmDelete
            title="清空全部对话记录？"
            action="清空对话"
            trigger={
              <button type="button" aria-label="清空对话" title="清空对话" disabled={c.busy} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
                <Trash2 className="size-4" />
              </button>
            }
            onConfirm={async () => { await wb.resetChat(); toast.success('对话已清空'); return true; }}
          >
            <p>会清空和 AI 的对话记录，清空后不能恢复。</p>
            <p>会保留：你的全部任务、成果、SOP 和知识库资料。</p>
          </ConfirmDelete>
        ) : null
      }
      empty="把你的做法发给 AI，或点左下角「+」引用知识库资料、上传文件和截图，一起多轮对话起草或优化 SOP。AI 只给方案，你点了才存为试跑版。"
      messages={c.messages}
      live={c.live}
      chips={chips}
      onChip={(text) => void c.send({ text, materialIds: [], images: [] }, { taskId: null, playbookId })}
      stack={stack}
      draft={c.draft}
      onDraft={c.setDraft}
      onSend={(s) => void c.send(s, { taskId: null, playbookId })}
      onStop={c.stop}
      sessions={c.sessions}
      footer={<SopProposalCard />}
    />
  );
}
