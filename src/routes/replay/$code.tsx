// 单节点历史快照还原页（/replay/$code）：
// 根据路径短索引码拉取服务端按需重建的 ReplaySnapshotBundle，交由 ReplayStage 在只读上下文内渲染真实板块页面。
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { AlertCircle, ArrowLeft, ArrowUpRight, Loader2, Search } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  ReplayStage,
  type ReplayTasksViewMode,
  type ReplayViewport,
} from '@/components/workbench/ReplayStage';
import { parseTraceCode, type ReplaySnapshotBundle } from '@/lib/replay-trace';
import { getReplaySnapshotFn } from '@/lib/replay.functions';
import { useSessionStore } from '@/lib/workbench-store';

function parseBoolParam(raw: unknown): boolean | undefined {
  if (raw === true || raw === '1' || raw === 1 || raw === 'true') return true;
  if (raw === false || raw === '0' || raw === 0 || raw === 'false') return false;
  return undefined;
}

function parseViewportParam(raw: unknown): ReplayViewport | undefined {
  if (raw === 'auto' || raw === 'desktop' || raw === 'mobile') return raw;
  return undefined;
}

function parseModeParam(raw: unknown): ReplayTasksViewMode | undefined {
  if (raw === 'list' || raw === 'tree' || raw === 'gallery' || raw === 'table' || raw === 'gantt') {
    return raw;
  }
  return undefined;
}

export const Route = createFileRoute('/replay/$code')({
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    mask?: boolean;
    viewport?: ReplayViewport;
    clean?: boolean;
    mode?: ReplayTasksViewMode;
  } => {
    const mask = parseBoolParam(search['mask']);
    const viewport = parseViewportParam(search['viewport']);
    const clean = parseBoolParam(search['clean']);
    const mode = parseModeParam(search['mode']);
    return {
      ...(mask !== undefined ? { mask } : {}),
      ...(viewport ? { viewport } : {}),
      ...(clean !== undefined ? { clean } : {}),
      ...(mode ? { mode } : {}),
    };
  },
  head: () => ({
    meta: [
      { title: '历史快照还原 · 线索 AI' },
      { name: 'description', content: '只读还原指定短索引码对应的真实工作台历史画面。' },
      { name: 'robots', content: 'noindex' },
    ],
  }),
  component: ReplayCodePage,
});

function ReplayCodePage() {
  const { code } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { userId, askLogin } = useSessionStore();
  const getSnapshot = useServerFn(getReplaySnapshotFn);
  const [jumpInput, setJumpInput] = useState('');

  const parsedCode = parseTraceCode(code);

  const snapshotQuery = useQuery({
    queryKey: ['replay-snapshot', userId, code],
    queryFn: () => getSnapshot({ data: { code } }),
    enabled: Boolean(userId && parsedCode),
    staleTime: 30_000,
    retry: false,
  });

  const handleJump = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseTraceCode(jumpInput.trim());
    if (!parsed) {
      toast.error('索引码格式无效，支持 TR-T-… / TR-V-… / TR-L-… / TR-S-… / TR-K-…');
      return;
    }
    setJumpInput('');
    void navigate({
      to: '/replay/$code',
      params: { code: parsed.canonical },
    });
  };

  if (!userId) {
    return (
      <div className="mx-auto max-w-lg px-5 py-20 text-center">
        <p className="font-mono text-xs text-primary">{code}</p>
        <h1 className="mt-2 text-lg font-semibold">登录后查看该历史快照</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          历史快照按账号隔离保护，请先登录你的工作台账号。
        </p>
        <div className="mt-5 flex justify-center gap-2">
          <Button type="button" onClick={() => askLogin('登录后即可打开该历史快照')}>
            登录并打开
          </Button>
          <Button asChild variant="outline">
            <Link to="/replay">返回溯源中心</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (!parsedCode) {
    return (
      <div className="mx-auto max-w-lg px-5 py-20 text-center" data-testid="replay-invalid-code">
        <AlertCircle className="mx-auto size-9 text-attention" />
        <h1 className="mt-3 text-lg font-semibold">索引码格式不正确</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          无法识别 <span className="font-mono text-foreground">{code}</span>。请检查是否为 TR-T / TR-V / TR-L / TR-S / TR-K 开头的短索引码。
        </p>
        <form onSubmit={handleJump} className="mt-5 flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              value={jumpInput}
              onChange={(e) => setJumpInput(e.target.value)}
              placeholder="输入有效索引码，如 TR-V-xxxx-s1"
              className="pl-9 font-mono text-xs placeholder:font-sans"
            />
          </div>
          <Button type="submit" size="sm">
            直达
            <ArrowUpRight className="size-4" />
          </Button>
        </form>
        <div className="mt-4">
          <Button asChild variant="ghost" size="sm">
            <Link to="/replay">
              <ArrowLeft className="size-4" />
              返回历史快照中心
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  if (snapshotQuery.isLoading) {
    return (
      <div className="mx-auto max-w-lg px-5 py-24 text-center" role="status" data-testid="replay-loading">
        <Loader2 className="mx-auto size-6 animate-spin text-primary" />
        <p className="mt-3 text-sm font-medium text-foreground">正在按需还原历史现场…</p>
        <p className="mt-1 font-mono text-xs text-muted-foreground">{parsedCode.canonical}</p>
      </div>
    );
  }

  if (snapshotQuery.isError || !snapshotQuery.data) {
    return (
      <div className="mx-auto max-w-lg px-5 py-20 text-center" data-testid="replay-not-found">
        <AlertCircle className="mx-auto size-9 text-muted-foreground" />
        <h1 className="mt-3 text-lg font-semibold">未找到对应历史快照</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          索引码 <span className="font-mono text-foreground">{parsedCode.canonical}</span> 对应的任务、版本或备份可能已删除，或不属于当前账号。
        </p>
        <form onSubmit={handleJump} className="mt-5 flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              value={jumpInput}
              onChange={(e) => setJumpInput(e.target.value)}
              placeholder="输入其他索引码重试…"
              className="pl-9 font-mono text-xs placeholder:font-sans"
            />
          </div>
          <Button type="submit" size="sm">
            打开
          </Button>
        </form>
        <div className="mt-4 flex justify-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => void snapshotQuery.refetch()}>
            重试
          </Button>
          <Button asChild size="sm">
            <Link to="/replay">
              <ArrowLeft className="size-4" />
              返回溯源中心
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  const bundle = snapshotQuery.data as unknown as ReplaySnapshotBundle;

  return (
    <ReplayStage
      bundle={bundle}
      initialMasked={Boolean(search.mask)}
      initialViewport={search.viewport ?? 'auto'}
      initialClean={Boolean(search.clean)}
      initialTasksMode={search.mode ?? 'list'}
      onPrefsChange={(prefs) => {
        void navigate({
          to: '/replay/$code',
          params: { code: bundle.code },
          search: {
            ...(prefs.mask ? { mask: true } : {}),
            ...(prefs.viewport && prefs.viewport !== 'auto' ? { viewport: prefs.viewport } : {}),
            ...(prefs.clean ? { clean: true } : {}),
            ...(prefs.mode && prefs.mode !== 'list' ? { mode: prefs.mode } : {}),
          },
          replace: true,
        });
      }}
      onNavigateCode={(targetCode, prefs) => {
        void navigate({
          to: '/replay/$code',
          params: { code: targetCode },
          search: {
            ...(prefs.mask ? { mask: true } : {}),
            ...(prefs.viewport && prefs.viewport !== 'auto' ? { viewport: prefs.viewport } : {}),
            ...(prefs.clean ? { clean: true } : {}),
            ...(prefs.mode && prefs.mode !== 'list' ? { mode: prefs.mode } : {}),
          },
        });
      }}
    />
  );
}
