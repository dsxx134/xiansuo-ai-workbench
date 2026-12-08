import { Link } from '@tanstack/react-router';
import { ArrowRight, Brain, Copy, Hand, Lock, Play, ShieldAlert, Trash2, GitCompare } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDelete } from './ConfirmDelete';
import type { BuiltinPlaybook } from '@/lib/builtin-playbooks';
import { cleanRuns, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';
import { useWorkbench } from '@/lib/workbench-store';

export type PlaybookItem = ReturnType<typeof useWorkbench>['playbooks'][number];

function StepPreview({ steps }: { steps: WorkflowStep[] }) {
  const hasPause = steps.some((s) => !s.requiresConfirmation && s.kind === 'work' && s.pauseOnQuestion);
  return (
    <div className="space-y-1.5">
      <ol className="flex flex-wrap items-center gap-1 text-xs text-foreground" aria-label="步骤流程预览">
        {steps.slice(0, 5).map((s, i) => (
          <li key={s.id} className="inline-flex max-w-full items-center gap-1">
            {i > 0 && <ArrowRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />}
            <span className={`inline-flex max-w-[11rem] items-center gap-1 truncate rounded-md px-2 py-0.5 ${s.kind !== 'work' ? 'bg-attention-soft text-attention-foreground' : 'bg-muted text-foreground'}`}>
              <span className="text-[10px] text-muted-foreground">{i + 1}.</span>
              <span className="truncate">{s.title}</span>
              {s.kind !== 'work' && <ShieldAlert className="size-3 shrink-0" />}
              {s.kind === 'work' && s.ask.trim() && <Hand className="size-3 shrink-0 text-attention-foreground" />}
            </span>
          </li>
        ))}
        {steps.length > 5 && <li className="text-[11px] text-muted-foreground">+{steps.length - 5} 步</li>}
      </ol>
      {hasPause && <p className="text-[11px] text-attention-foreground">做完直接往下；有疑问必须当场停</p>}
    </div>
  );
}

interface GalleryProps {
  playbooks: PlaybookItem[];
  states: TaskState[];
  stepsOf: (id: string, version: number) => WorkflowStep[];
  onOpen: (id: string) => void;
  onFix: (id: string) => void;
  onDelete: (id: string) => Promise<boolean>;
  fixing: boolean;
}

export function SopGalleryGrid({ playbooks, states, stepsOf, onOpen, onFix, onDelete, fixing }: GalleryProps) {
  const wb = useWorkbench();
  return (
    <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3" data-testid="sop-gallery-grid">
      {playbooks.map((p) => {
        const steps = stepsOf(p.id, p.current_version);
        const runs = cleanRuns(states, p.id, p.current_version);
        const fixed = p.status === 'fixed';
        const versionCount = wb.versions.filter((v) => v.playbook_id === p.id).length;
        const taskCount = states.filter((s) => s.playbookId === p.id).length;
        return (
          <section
            key={p.id}
            data-testid="sop-gallery-card"
            onClick={() => onOpen(p.id)}
            className="group flex cursor-pointer flex-col rounded-2xl border border-border bg-card p-5 transition-all hover:border-primary/50 hover:shadow-soft"
          >
            <div className="flex items-start justify-between gap-2">
              <h3 className="min-w-0 flex-1 text-base font-semibold leading-snug text-foreground group-hover:text-primary">{p.title}</h3>
              <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${fixed ? 'bg-success-soft text-success' : 'bg-attention-soft text-attention-foreground'}`}>{fixed ? '已固化' : '试跑中'}</span>
            </div>
            <p className="mt-2.5 line-clamp-2 min-h-[2.5rem] text-sm leading-relaxed text-muted-foreground">{p.purpose || '点开卡片补充适用情况和具体步骤。'}</p>
            <div className="mt-3 flex-1 rounded-xl bg-muted/45 p-2.5">
              <StepPreview steps={steps} />
            </div>
            <p className="mt-3 text-xs text-muted-foreground">第 {p.current_version} 版 · 共 {steps.length} 步 · 已完整跑完 {runs} 件事</p>
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-3" onClick={(e) => e.stopPropagation()}>
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => onOpen(p.id)}>调整步骤</Button>
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => { wb.setComposer(`用「${p.title}」这套 SOP：`); toast.info('回到首页，说一件具体的事来跑'); }} asChild>
                <Link to="/"><Play className="size-3" />{fixed ? '跑一件事' : '去试跑'}</Link>
              </Button>
              {!fixed && runs > 0 && (
                <Button size="sm" className="h-7 px-2.5 text-xs" disabled={fixing} onClick={() => onFix(p.id)}><Lock className="size-3" />固化这一版</Button>
              )}
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground" title="记忆与台账建议" asChild>
                <Link to="/materials" search={{ tab: 'memory', sop: p.id }}><Brain className="size-3.5 text-primary" /></Link>
              </Button>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground" title="对比和切换版本" asChild>
                <Link to="/playbooks/$id/versions" params={{ id: p.id }}><GitCompare className="size-3.5 text-primary" />版本</Link>
              </Button>
              <div className="ml-auto">
                <ConfirmDelete
                  title={`删除 SOP「${p.title}」？`}
                  trigger={<Button size="sm" variant="ghost" aria-label={`删除 SOP「${p.title}」`} className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></Button>}
                  onConfirm={() => onDelete(p.id)}
                >
                  <p>会一起删掉：这套 SOP 的全部 {versionCount} 个版本。删除后不能恢复。</p>
                  <p>会保留：用过它的 {taskCount} 件任务和它们的成果（任务里存着当时的步骤，只是不能再回到这套 SOP 调整）。</p>
                </ConfirmDelete>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function SopTableView({ playbooks, states, stepsOf, onOpen, onFix, onDelete, fixing }: GalleryProps) {
  const wb = useWorkbench();
  return (
    <div className="mt-4 overflow-x-auto rounded-2xl border border-border bg-card">
      <table className="w-full min-w-[640px] border-collapse text-left text-sm">
        <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
          <tr>
            <th className="px-4 py-2.5 font-medium">SOP 名称</th>
            <th className="px-3 py-2.5 font-medium">状态</th>
            <th className="px-3 py-2.5 font-medium">步骤数</th>
            <th className="px-3 py-2.5 font-medium">适用情况</th>
            <th className="px-3 py-2.5 font-medium">版本 / 试跑</th>
            <th className="px-4 py-2.5 text-right font-medium">操作</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {playbooks.map((p) => {
            const steps = stepsOf(p.id, p.current_version);
            const runs = cleanRuns(states, p.id, p.current_version);
            const fixed = p.status === 'fixed';
            const versionCount = wb.versions.filter((v) => v.playbook_id === p.id).length;
            const taskCount = states.filter((s) => s.playbookId === p.id).length;
            return (
              <tr key={p.id} onClick={() => onOpen(p.id)} className="cursor-pointer transition-colors hover:bg-muted/40">
                <td className="px-4 py-3 font-medium text-foreground">{p.title}</td>
                <td className="px-3 py-3"><span className={`rounded-full px-2 py-0.5 text-xs ${fixed ? 'bg-success-soft text-success' : 'bg-attention-soft text-attention-foreground'}`}>{fixed ? '已固化' : '试跑中'}</span></td>
                <td className="px-3 py-3 text-muted-foreground">{steps.length} 步</td>
                <td className="max-w-xs truncate px-3 py-3 text-muted-foreground">{p.purpose || '—'}</td>
                <td className="px-3 py-3 text-xs text-muted-foreground">第 {p.current_version} 版 · 跑完 {runs} 次</td>
                <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                  <div className="inline-flex items-center gap-1.5">
                    <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onOpen(p.id)}>调整步骤</Button>
                    {!fixed && runs > 0 && <Button size="sm" className="h-7 px-2 text-xs" disabled={fixing} onClick={() => onFix(p.id)}>固化</Button>}
                    <ConfirmDelete
                      title={`删除 SOP「${p.title}」？`}
                      trigger={<Button size="sm" variant="ghost" aria-label={`删除 SOP「${p.title}」`} className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></Button>}
                      onConfirm={() => onDelete(p.id)}
                    >
                      <p>会一起删掉：这套 SOP 的全部 {versionCount} 个版本。删除后不能恢复。</p>
                      <p>会保留：用过它的 {taskCount} 件任务和它们的成果。</p>
                    </ConfirmDelete>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ReferenceDraftGrid({ drafts, onCopy }: { drafts: BuiltinPlaybook[]; onCopy: (p: BuiltinPlaybook) => void }) {
  return (
    <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
      {drafts.map((p) => (
        <section
          key={p.key}
          onClick={() => onCopy(p)}
          className="group flex cursor-pointer flex-col rounded-2xl border border-dashed border-border bg-card p-5 transition-all hover:border-primary/50 hover:shadow-soft"
        >
          <div className="flex items-start justify-between gap-2">
            <h3 className="min-w-0 flex-1 text-base font-semibold leading-snug text-foreground group-hover:text-primary">{p.title}</h3>
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">草稿 · 未审定</span>
          </div>
          <p className="mt-2.5 line-clamp-2 min-h-[2.5rem] text-sm leading-relaxed text-muted-foreground">{p.when}</p>
          <div className="mt-3 flex-1 rounded-xl bg-muted/45 p-2.5">
            <StepPreview steps={p.steps} />
          </div>
          <div className="mt-3 flex items-center justify-between border-t border-border/70 pt-3 text-xs text-muted-foreground" onClick={(e) => e.stopPropagation()}>
            <span>共 {p.steps.length} 步</span>
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => onCopy(p)}><Copy className="size-3" />复制来审定</Button>
          </div>
        </section>
      ))}
    </div>
  );
}