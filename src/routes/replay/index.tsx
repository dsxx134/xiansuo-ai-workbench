// 历史操作溯源与快照中心（/replay）：
// 汇总任务页、任务清单、业务 SOP、知识库四大板块的短索引码，支持按索引码直达还原、按板块筛选与一键复制。
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import {
  ArrowUpRight,
  Check,
  Copy,
  History,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/workbench/bits';
import {
  REPLAY_BOARD_META,
  formatReplayTimestamp,
} from '@/components/workbench/ReplayStage';
import { parseTraceCode, type ReplayBoard, type ReplayTraceItem } from '@/lib/replay-trace';
import { listReplayTracesFn } from '@/lib/replay.functions';
import { useSessionStore } from '@/lib/workbench-store';

type BoardFilter = 'all' | ReplayBoard;

const BOARD_TABS: { key: BoardFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'task', label: '任务页' },
  { key: 'tasks', label: '任务清单' },
  { key: 'playbooks', label: '业务 SOP' },
  { key: 'materials', label: '知识库' },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseBoardFilter(raw: unknown): BoardFilter | undefined {
  if (raw === 'all' || raw === 'task' || raw === 'tasks' || raw === 'playbooks' || raw === 'materials') {
    return raw;
  }
  return undefined;
}

export const Route = createFileRoute('/replay/')({
  validateSearch: (search: Record<string, unknown>): { board?: BoardFilter; taskId?: string; q?: string } => {
    const board = parseBoardFilter(search['board']);
    const taskId = typeof search['taskId'] === 'string' && UUID_RE.test(search['taskId']) ? search['taskId'] : undefined;
    const q = typeof search['q'] === 'string' && search['q'].trim() ? search['q'].trim().slice(0, 80) : undefined;
    return {
      ...(board ? { board } : {}),
      ...(taskId ? { taskId } : {}),
      ...(q ? { q } : {}),
    };
  },
  head: () => ({
    meta: [
      { title: '历史操作溯源与快照中心 · 线索 AI' },
      { name: 'description', content: '按短索引码一键还原任务页、任务清单、业务 SOP 与知识库的任一历史时刻（只读）。' },
      { name: 'robots', content: 'noindex' },
    ],
  }),
  component: ReplayIndexPage,
});

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function ReplayIndexPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { userId, askLogin } = useSessionStore();
  const listTraces = useServerFn(listReplayTracesFn);

  const activeBoard: BoardFilter = search.board ?? 'all';
  const [jumpCode, setJumpCode] = useState('');
  const [keyword, setKeyword] = useState(search.q ?? '');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const tracesQuery = useQuery({
    queryKey: ['replay-traces', userId, activeBoard, search.taskId ?? ''],
    queryFn: () =>
      listTraces({
        data: {
          board: activeBoard,
          ...(search.taskId ? { taskId: search.taskId } : {}),
          limit: 100,
        },
      }),
    enabled: Boolean(userId),
    staleTime: 15_000,
  });

  const items = tracesQuery.data ?? [];

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        it.code.toLowerCase().includes(q) ||
        it.title.toLowerCase().includes(q) ||
        it.summary.toLowerCase().includes(q) ||
        (it.stepTitle ?? '').toLowerCase().includes(q),
    );
  }, [items, keyword]);

  const setBoard = (next: BoardFilter) => {
    void navigate({
      to: '/replay',
      search: {
        ...(next !== 'all' ? { board: next } : {}),
        ...(search.taskId && (next === 'all' || next === 'task') ? { taskId: search.taskId } : {}),
      },
      replace: true,
    });
  };

  const clearTaskFilter = () => {
    void navigate({
      to: '/replay',
      search: activeBoard !== 'all' ? { board: activeBoard } : {},
      replace: true,
    });
  };

  const handleJumpSubmit = (e: FormEvent) => {
    e.preventDefault();
    const raw = jumpCode.trim();
    if (!raw) {
      toast.info('请先输入索引码，例如 TR-V-xxxx-s1');
      return;
    }
    const parsed = parseTraceCode(raw);
    if (!parsed) {
      toast.error('索引码格式不对，支持 TR-T-… / TR-V-… / TR-L-… / TR-S-… / TR-K-…');
      return;
    }
    void navigate({
      to: '/replay/$code',
      params: { code: parsed.canonical },
    });
  };

  const handleCopy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      toast.success(`已复制索引码：${code}`);
      window.setTimeout(() => setCopiedCode((cur) => (cur === code ? null : cur)), 1600);
    } catch {
      toast.error('复制失败，请手动复制');
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-3.5 pb-24 pt-4 sm:px-5 sm:pt-6 md:px-8">
      <PageHeader
        icon={History}
        title="历史操作溯源与快照中心"
        hint="凭短索引码随时还原四大板块任意历史时刻，支持一键客户脱敏、视口画框与纯净录屏，只读不改动真实业务数据。"
      >
        {userId && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={tracesQuery.isFetching}
            onClick={() => void tracesQuery.refetch()}
          >
            <RefreshCw className={`size-4 ${tracesQuery.isFetching ? 'animate-spin' : ''}`} />
            刷新记录
          </Button>
        )}
      </PageHeader>

      {/* 索引码直达栏 */}
      <form
        onSubmit={handleJumpSubmit}
        className="mt-5 flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5 shadow-2xs sm:flex-row sm:items-center"
      >
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
          <Input
            data-testid="replay-jump-input"
            value={jumpCode}
            onChange={(e) => setJumpCode(e.target.value)}
            placeholder="输入短索引码直达快照，如 TR-T-a1b2c3d4-r3 / TR-V-a1b2c3d4-s1 / TR-S-… / TR-K-1"
            className="pl-9 font-mono text-xs placeholder:font-sans"
          />
        </div>
        <Button type="submit" size="sm" data-testid="replay-jump-submit" className="shrink-0">
          打开快照
          <ArrowUpRight className="size-4" />
        </Button>
      </form>

      {!userId ? (
        <div className="mt-6 rounded-2xl border border-dashed border-border bg-card/60 p-8 text-center text-sm text-muted-foreground">
          <p>
            <button
              type="button"
              onClick={() => askLogin('登录后即可查看并回放你的四大板块历史操作快照')}
              className="font-medium text-primary hover:underline"
            >
              登录
            </button>
            后即可查看你的任务、清单、业务 SOP 与知识库历史快照。
          </p>
        </div>
      ) : (
        <>
          {/* 板块筛选与关键字过滤 */}
          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <div
              role="tablist"
              aria-label="按板块筛选历史快照"
              data-testid="replay-board-tabs"
              className="inline-flex max-w-full overflow-x-auto rounded-xl border border-border bg-card p-0.5 text-xs sm:text-sm"
            >
              {BOARD_TABS.map((tab) => {
                const active = activeBoard === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setBoard(tab.key)}
                    className={`shrink-0 rounded-lg px-3 py-1.5 font-medium transition-colors ${
                      active
                        ? 'bg-primary-soft text-primary'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              {search.taskId && (
                <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary-soft px-2.5 py-1 text-xs text-primary">
                  <span>单任务时间线</span>
                  <button
                    type="button"
                    aria-label="清除任务筛选"
                    onClick={clearTaskFilter}
                    className="rounded-full p-0.5 hover:bg-primary/15"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              )}
              <label className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
                <input
                  type="text"
                  aria-label="筛选列表"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  placeholder="筛标题、摘要或索引码…"
                  className="h-8 w-48 rounded-xl border border-input bg-background pl-8 pr-2.5 text-xs outline-none focus:border-primary sm:w-56"
                />
              </label>
            </div>
          </div>

          {/* 快照列表 */}
          {tracesQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" />
              <span>正在汇总历史快照索引…</span>
            </div>
          ) : tracesQuery.isError ? (
            <div className="mt-6 rounded-2xl border border-attention/40 bg-attention-soft/50 p-6 text-center text-sm">
              <p className="text-foreground">历史快照列表读取失败，请稍后重试。</p>
              <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => void tracesQuery.refetch()}>
                重新加载
              </Button>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="mt-6 rounded-2xl border border-dashed border-border bg-card/60 p-8 text-center text-sm text-muted-foreground">
              当前条件下还没有可回放的历史快照节点。
            </div>
          ) : (
            <ul className="mt-4 divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card" data-testid="replay-trace-list">
              {filteredItems.map((item: ReplayTraceItem) => {
                const meta = REPLAY_BOARD_META[item.board];
                const Icon = meta.icon;
                const bytesLabel = formatBytes(item.patchBytes);
                return (
                  <li
                    key={item.code}
                    className="flex flex-col gap-2.5 px-4 py-3 transition-colors hover:bg-muted/30 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center rounded-md border border-primary/25 bg-primary-soft/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-primary">
                          {item.code}
                        </span>
                        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${meta.pillClass}`}>
                          <Icon className="size-3" />
                          {meta.label}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                            item.exact
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          <Sparkles className="size-2.5" />
                          {item.exact ? '精确补丁重放' : '步骤边界还原'}
                        </span>
                        {item.engineLabel && (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                            {item.engineLabel}
                          </span>
                        )}
                        {bytesLabel && (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {bytesLabel}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {item.summary}
                        {item.at ? ` · ${formatReplayTimestamp(item.at)}` : ''}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleCopy(item.code)}
                        className="h-8 gap-1 text-xs text-muted-foreground"
                      >
                        {copiedCode === item.code ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                        <span>复制码</span>
                      </Button>
                      <Button asChild size="sm" variant="outline" className="h-8 text-xs">
                        <Link to="/replay/$code" params={{ code: item.code }}>
                          还原现场
                          <ArrowUpRight className="size-3.5" />
                        </Link>
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
