// 知识库统一「从外部同步」四标签弹窗：飞书文档 | 飞书妙记 | 腾讯会议 | 得到大脑（含本机 Whisper 离线兜底）。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import {
  Check,
  CircleAlert,
  ExternalLink,
  FileAudio,
  FileText,
  KeyRound,
  Loader2,
  Mic,
  RefreshCw,
  Scissors,
  Search,
  Video,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useKnowledgeIntake, type ExternalImportOutcome } from '@/hooks/use-knowledge-intake';
import {
  disconnectGetnoteFn,
  getExternalSyncStatusFn,
  importFeishuMinutesFn,
  importGetnoteNotesFn,
  importTmeetRecordsFn,
  listFeishuMinutesFn,
  listGetnoteNotesFn,
  listTmeetRecordsFn,
  pollGetnoteAuthFn,
  saveGetnoteKeyFn,
  startGetnoteAuthFn,
  startTmeetLoginFn,
  type ExternalSaveResult,
  type FeishuMinuteItem,
  type GetnoteListItem,
  type TmeetListItem,
} from '@/lib/connectors/external-sync.functions';
import { startFeishuStep } from '@/lib/connectors/feishu.functions';
import { useWorkbench } from '@/lib/workbench-store';
import { FeishuDocsPanel } from './FeishuDocsPanel';

export type ExternalSyncTab = 'feishu-docs' | 'feishu-minutes' | 'tmeet' | 'getnote';

export interface SplitTransferPayload {
  title: string;
  text: string;
  materialId?: string | undefined;
}

export interface ConnectorListItem {
  title: string;
  meta: string;
  sourceKey: string;
}

export function ExternalSyncDialog({
  open,
  onOpenChange,
  initialTab = 'feishu-docs',
  onRequestSplit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  initialTab?: ExternalSyncTab | undefined;
  onRequestSplit?: ((payload: SplitTransferPayload) => void) | undefined;
}) {
  const [tab, setTab] = useState<ExternalSyncTab>(initialTab);
  const getStatus = useServerFn(getExternalSyncStatusFn);
  const statusQuery = useQuery({
    queryKey: ['external-sync-status'],
    queryFn: () => getStatus(),
    enabled: open,
    staleTime: 10_000,
  });

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  const status = statusQuery.data?.status ?? null;
  const available = statusQuery.data?.available ?? false;

  const tabs: { id: ExternalSyncTab; label: string }[] = [
    { id: 'feishu-docs', label: '飞书文档' },
    { id: 'feishu-minutes', label: '飞书妙记' },
    { id: 'tmeet', label: '腾讯会议' },
    { id: 'getnote', label: '得到大脑' },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] max-w-2xl flex-col" data-testid="external-sync-dialog">
        <DialogHeader>
          <DialogTitle>从外部同步资料</DialogTitle>
          <DialogDescription>
            只读同步你在外部平台的文档、会议纪要和录音逐字稿，不会改动原平台内容；超过 4 万字的长逐字稿可一键送去对话拆分。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap gap-1 rounded-xl bg-muted p-1 text-sm" role="tablist" aria-label="外部记录源">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              data-testid={`sync-tab-${t.id}`}
              onClick={() => setTab(t.id)}
              className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors sm:text-sm ${
                tab === t.id ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {statusQuery.isLoading ? (
            <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在检查连接状态…
            </p>
          ) : !available || !status ? (
            <p className="py-8 text-sm text-muted-foreground">当前账号未开通外部连接器同步。</p>
          ) : tab === 'feishu-docs' ? (
            <FeishuDocsPanel enabled={open && tab === 'feishu-docs'} onDone={() => onOpenChange(false)} />
          ) : tab === 'feishu-minutes' ? (
            <FeishuMinutesTab
              status={status.feishuMinutes}
              onRefreshStatus={() => void statusQuery.refetch()}
              onDone={() => onOpenChange(false)}
              onRequestSplit={onRequestSplit}
            />
          ) : tab === 'tmeet' ? (
            <TmeetTab
              status={status.tmeet}
              onRefreshStatus={() => void statusQuery.refetch()}
              onDone={() => onOpenChange(false)}
              onRequestSplit={onRequestSplit}
            />
          ) : (
            <GetnoteTab
              status={status.getnote}
              whisperAvailable={status.whisper.available}
              onRefreshStatus={() => void statusQuery.refetch()}
              onDone={() => onOpenChange(false)}
              onRequestSplit={onRequestSplit}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SyncResultBanner({
  results,
  failed,
  onDone,
  onReset,
  onRequestSplit,
}: {
  results: ExternalSaveResult[];
  failed: { title: string; message: string }[];
  onDone: () => void;
  onReset: () => void;
  onRequestSplit?: ((payload: SplitTransferPayload) => void) | undefined;
}) {
  return (
    <div className="space-y-3 py-2" data-testid="external-sync-results">
      {results.length > 0 && (
        <ul className="space-y-2">
          {results.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-3 text-sm">
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 font-medium">
                  <Check className="size-4 shrink-0 text-primary" />
                  <span className="truncate">{r.title}</span>
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {r.updated ? '已按原来源幂等更新' : '已新增入库'} · 共 {(r.totalChars / 10000).toFixed(1)} 万字
                  {r.overCap ? '（正文超过 4 万字，入库暂存了前 4 万字）' : ''}
                </p>
              </div>
              {r.overCap && r.fullText && onRequestSplit && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    onDone();
                    onRequestSplit({ title: r.title, text: r.fullText!, materialId: r.id });
                  }}
                >
                  <Scissors className="size-3.5" />
                  对话拆分全文
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {failed.length > 0 && (
        <ul className="space-y-1.5">
          {failed.map((f, i) => (
            <li key={`${f.title}-${i}`} className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>
                <span className="font-medium">{f.title}</span>：{f.message}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2 pt-1">
        <Button type="button" size="sm" onClick={onDone}>
          完成
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onReset}>
          继续挑选
        </Button>
      </div>
    </div>
  );
}

// ── 通用外部连接器列表 Tab 渲染器（飞书妙记 / 腾讯会议 / 得到大脑共享） ──
function ConnectorListTab<T extends ConnectorListItem>({
  icon: Icon,
  header,
  searchSlot,
  items,
  keyOf,
  picked,
  onTogglePick,
  loading,
  loadingText,
  emptyText,
  problem,
  importing,
  selectionHint,
  emptySelectionHint,
  onImport,
  outcome,
  onDone,
  onResetOutcome,
  onRequestSplit,
  footerSticky = true,
}: {
  icon: LucideIcon;
  header: ReactNode;
  searchSlot: ReactNode;
  items: T[];
  keyOf: (item: T) => string;
  picked: Set<string>;
  onTogglePick: (key: string) => void;
  loading: boolean;
  loadingText: string;
  emptyText: string;
  problem: string | null;
  importing: boolean;
  selectionHint: (count: number) => string;
  emptySelectionHint: string;
  onImport: () => void;
  outcome: ExternalImportOutcome | null;
  onDone: () => void;
  onResetOutcome: () => void;
  onRequestSplit?: ((payload: SplitTransferPayload) => void) | undefined;
  footerSticky?: boolean;
}) {
  const wb = useWorkbench();
  const syncedSources = useMemo(() => new Set(wb.materials.map((m) => m.source)), [wb.materials]);

  if (outcome) {
    return (
      <SyncResultBanner
        results={outcome.results}
        failed={outcome.failed}
        onDone={onDone}
        onReset={onResetOutcome}
        onRequestSplit={onRequestSplit}
      />
    );
  }

  return (
    <div className="space-y-3 py-1">
      {header}
      {searchSlot}
      {problem && (
        <p className="rounded-xl border border-attention/50 bg-attention-soft p-2.5 text-xs text-attention-foreground">
          {problem}
        </p>
      )}
      {loading ? (
        <p className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          {loadingText}
        </p>
      ) : items.length === 0 ? (
        <p className="py-4 text-xs text-muted-foreground">{emptyText}</p>
      ) : (
        <ul className="space-y-1">
          {items.map((it) => {
            const k = keyOf(it);
            const synced = syncedSources.has(it.sourceKey);
            return (
              <li key={k} className="rounded-xl border border-border bg-card px-3 py-2 text-sm hover:bg-muted/40">
                <label className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="checkbox"
                    checked={picked.has(k)}
                    onChange={() => onTogglePick(k)}
                    className="mt-1 size-3.5 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 font-medium">
                      <Icon className="size-3.5 shrink-0 text-primary" />
                      <span className="truncate">{it.title}</span>
                      {synced && (
                        <span className="shrink-0 rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-normal text-primary">
                          已同步 · 点导入可更新
                        </span>
                      )}
                    </p>
                    {it.meta && <p className="mt-0.5 truncate text-xs text-muted-foreground">{it.meta}</p>}
                  </div>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <div
        className={
          footerSticky
            ? 'sticky bottom-0 -mb-1 flex items-center justify-between gap-3 border-t border-border bg-background pb-1 pt-3'
            : 'flex items-center justify-between gap-3 border-t border-border pt-3'
        }
      >
        <span className="text-xs text-muted-foreground">
          {picked.size ? selectionHint(picked.size) : emptySelectionHint}
        </span>
        <Button type="button" size="sm" disabled={!picked.size || importing} onClick={onImport}>
          {importing ? <Loader2 className="size-3.5 animate-spin" /> : null}
          导入所选记录（{picked.size} 条）
        </Button>
      </div>
    </div>
  );
}

function toggleKey(setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) {
  setter((old) => {
    const next = new Set(old);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
}

// ── 飞书妙记 Tab ──
function FeishuMinutesTab({
  status,
  onRefreshStatus,
  onDone,
  onRequestSplit,
}: {
  status: { ready: boolean; hasMinutesScope: boolean; user: string; step: string };
  onRefreshStatus: () => void;
  onDone: () => void;
  onRequestSplit?: ((payload: SplitTransferPayload) => void) | undefined;
}) {
  const intake = useKnowledgeIntake();
  const listFn = useServerFn(listFeishuMinutesFn);
  const importFn = useServerFn(importFeishuMinutesFn);
  const startAuth = useServerFn(startFeishuStep);

  const [query, setQuery] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  const [authorizing, setAuthorizing] = useState(false);
  const [items, setItems] = useState<FeishuMinuteItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [outcome, setOutcome] = useState<ExternalImportOutcome | null>(null);

  const loadList = async (opts?: { q?: string; url?: string }) => {
    setLoading(true);
    setProblem(null);
    try {
      const r = await listFn({ data: { query: opts?.q, url: opts?.url } });
      if (!r.ok) {
        setProblem(r.problem.message);
        return;
      }
      setItems(r.value);
      if (opts?.url && r.value[0]) {
        setPicked(new Set([r.value[0].token]));
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : '读取妙记列表失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (status.ready && status.hasMinutesScope && items.length === 0 && !loading && !problem) {
      void loadList();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.ready, status.hasMinutesScope]);

  const openAuth = async () => {
    setAuthorizing(true);
    try {
      const r = await startAuth({ data: { step: status.step === 'configure' ? 'configure' : 'login' } });
      if (!r.ok) { toast.error(r.problem.message); return; }
      setAuthUrl(r.value.url);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '发起飞书授权失败');
    } finally {
      setAuthorizing(false);
    }
  };

  if (!status.ready || !status.hasMinutesScope) {
    return (
      <div className="space-y-3 rounded-2xl border border-border bg-card p-4 text-sm">
        <p className="font-medium">
          {status.ready ? '飞书已登录，但还没开通「飞书妙记」只读权限' : '先连接你的飞书账号（含飞书妙记权限）'}
        </p>
        <p className="text-xs text-muted-foreground">
          只读取你参与的妙记总结、章节和逐字稿，不会改动飞书里任何内容。
        </p>
        {authUrl ? (
          <div className="rounded-xl border border-border bg-muted/40 p-3 text-xs">
            <a href={authUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline">
              <ExternalLink className="size-3.5" />
              在浏览器里打开飞书授权页面
            </a>
            <div className="mt-2">
              <Button type="button" size="sm" variant="outline" onClick={onRefreshStatus}>
                <RefreshCw className="size-3.5" />
                我已同意，刷新状态
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={authorizing} onClick={() => void openAuth()}>
              {authorizing ? <Loader2 className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}
              {status.ready ? '补充开通妙记权限' : '一键连接飞书'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={onRefreshStatus}>
              <RefreshCw className="size-3.5" />
              重新检测
            </Button>
          </div>
        )}
      </div>
    );
  }

  const runImport = async () => {
    const selected = items.filter((it) => picked.has(it.token));
    if (!selected.length) return;
    setImporting(true);
    try {
      const res = await intake.syncExternalBatch(
        () => importFn({ data: { items: selected.map((it) => ({ token: it.token, title: it.title })) } }),
        { successMessage: (n) => `已同步 ${n} 条飞书妙记到「飞书/妙记」` },
      );
      setOutcome(res);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '同步飞书妙记失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <ConnectorListTab
      icon={FileText}
      header={
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>已连接飞书妙记{status.user ? ` · ${status.user}` : ''}</span>
          <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void loadList({ q: query })}>
            <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新列表
          </Button>
        </div>
      }
      searchSlot={
        <div className="grid gap-2 sm:grid-cols-2">
          <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); void loadList({ q: query }); }}>
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="按关键词搜最近妙记…" aria-label="搜索飞书妙记" className="h-8 text-xs" />
            <Button type="submit" size="sm" variant="outline" disabled={loading}><Search className="size-3.5" /></Button>
          </form>
          <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); if (urlInput.trim()) void loadList({ url: urlInput.trim() }); }}>
            <Input value={urlInput} onChange={(e) => setUrlInput(e.target.value)} placeholder="或粘贴妙记链接 /minutes/..." aria-label="飞书妙记链接" className="h-8 text-xs" />
            <Button type="submit" size="sm" variant="outline" disabled={loading || !urlInput.trim()}>定位</Button>
          </form>
        </div>
      }
      items={items}
      keyOf={(it) => it.token}
      picked={picked}
      onTogglePick={(k) => toggleKey(setPicked, k)}
      loading={loading}
      loadingText="正在加载最近妙记…"
      emptyText="最近 30 天内没有找到妙记，可输入关键词或粘贴妙记链接。"
      problem={problem}
      importing={importing}
      selectionHint={(n) => `已选 ${n} 条妙记`}
      emptySelectionHint="勾选要导入知识库的飞书妙记"
      onImport={() => void runImport()}
      outcome={outcome}
      onDone={onDone}
      onResetOutcome={() => { setOutcome(null); setPicked(new Set()); }}
      onRequestSplit={onRequestSplit}
    />
  );
}

// ── 腾讯会议 Tab ──
function TmeetTab({
  status,
  onRefreshStatus,
  onDone,
  onRequestSplit,
}: {
  status: { installed: boolean; loggedIn: boolean; user: string; tokenExpired: boolean; refreshValid: boolean };
  onRefreshStatus: () => void;
  onDone: () => void;
  onRequestSplit?: ((payload: SplitTransferPayload) => void) | undefined;
}) {
  const intake = useKnowledgeIntake();
  const startLogin = useServerFn(startTmeetLoginFn);
  const listFn = useServerFn(listTmeetRecordsFn);
  const importFn = useServerFn(importTmeetRecordsFn);

  const [mode, setMode] = useState<'record' | 'minute'>('record');
  const [query, setQuery] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  const [authorizing, setAuthorizing] = useState(false);
  const [items, setItems] = useState<TmeetListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [outcome, setOutcome] = useState<ExternalImportOutcome | null>(null);

  const loadList = async (nextMode = mode, q = query) => {
    setLoading(true);
    setProblem(null);
    try {
      const r = await listFn({ data: { mode: nextMode, query: q } });
      if (!r.ok) {
        setProblem(r.problem.message);
        return;
      }
      setItems(r.value);
      setPicked(new Set());
    } catch (e) {
      setProblem(e instanceof Error ? e.message : '读取腾讯会议列表失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (status.installed && status.loggedIn && items.length === 0 && !loading && !problem) {
      void loadList(mode, query);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.installed, status.loggedIn]);

  const beginAuth = async () => {
    setAuthorizing(true);
    try {
      const r = await startLogin();
      if (!r.ok) { toast.error(r.problem.message); return; }
      setAuthUrl(r.value.url);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '发起腾讯会议授权失败');
    } finally {
      setAuthorizing(false);
    }
  };

  if (!status.installed || !status.loggedIn) {
    return (
      <div className="space-y-3 rounded-2xl border border-border bg-card p-4 text-sm">
        {!status.installed ? (
          <>
            <p className="font-medium">本机尚未检测到腾讯会议命令行工具（tmeet）</p>
            <p className="text-xs text-muted-foreground">安装后点「重新检测」，即可直接拉取云录制智能纪要、逐字稿与元宝纪要。</p>
            <code className="block rounded-lg bg-muted px-3 py-2 text-xs">npm install -g @tencentcloud/tmeet</code>
            <Button type="button" size="sm" onClick={onRefreshStatus}><RefreshCw className="size-3.5" />重新检测</Button>
          </>
        ) : (
          <>
            <p className="font-medium">先在浏览器授权登录你的腾讯会议账号</p>
            <p className="text-xs text-muted-foreground">多段云录制会按独立录制编号安全去重，不会互相覆盖。</p>
            {authUrl ? (
              <div className="rounded-xl border border-border bg-muted/40 p-3 text-xs">
                <a href={authUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline">
                  <ExternalLink className="size-3.5" />
                  打开腾讯会议授权页完成扫码/确认
                </a>
                <div className="mt-2">
                  <Button type="button" size="sm" variant="outline" onClick={onRefreshStatus}><RefreshCw className="size-3.5" />我已完成授权，刷新状态</Button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2">
                <Button type="button" size="sm" disabled={authorizing} onClick={() => void beginAuth()}>
                  {authorizing ? <Loader2 className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}
                  去授权登录
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={onRefreshStatus}><RefreshCw className="size-3.5" />重新检测</Button>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  const runImport = async () => {
    const selected = items.filter((it) => picked.has(it.sourceKey));
    if (!selected.length) return;
    setImporting(true);
    try {
      const res = await intake.syncExternalBatch(
        () => importFn({
          data: {
            items: selected.map((it) => ({
              id: it.id,
              itemKind: it.itemKind,
              title: it.title,
              startTime: it.startTime,
              durationSeconds: it.durationSeconds,
            })),
          },
        }),
        { successMessage: (n) => `已同步 ${n} 条腾讯会议记录到「腾讯会议」` },
      );
      setOutcome(res);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导入腾讯会议记录失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <ConnectorListTab
      icon={Video}
      header={
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>已连接腾讯会议{status.user ? ` · ${status.user}` : ''}</span>
          <div className="flex items-center gap-1 rounded-lg bg-muted p-0.5">
            {([['record', '云录制（纪要+逐字稿）'], ['minute', '元宝纪要（仅摘要）']] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => { setMode(id); void loadList(id, query); }}
                className={`rounded-md px-2 py-1 text-xs ${mode === id ? 'bg-card font-medium text-foreground shadow-xs' : 'text-muted-foreground'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      }
      searchSlot={
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void loadList(mode, query); }}>
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会议主题、说话人或关键词…" aria-label="搜索腾讯会议记录" className="h-8 text-xs" />
          <Button type="submit" size="sm" variant="outline" disabled={loading}>
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}
            查询
          </Button>
        </form>
      }
      items={items}
      keyOf={(it) => it.sourceKey}
      picked={picked}
      onTogglePick={(k) => toggleKey(setPicked, k)}
      loading={loading}
      loadingText="正在查询腾讯会议记录…"
      emptyText={`最近没有找到符合条件的${mode === 'record' ? '云录制' : '元宝纪要'}。`}
      problem={problem}
      importing={importing}
      selectionHint={(n) => `已选 ${n} 条录制`}
      emptySelectionHint="勾选要导入的云录制或元宝纪要"
      onImport={() => void runImport()}
      outcome={outcome}
      onDone={onDone}
      onResetOutcome={() => { setOutcome(null); setPicked(new Set()); }}
      onRequestSplit={onRequestSplit}
    />
  );
}

// ── 得到大脑 / Get笔记 + 本机 Whisper 兜底 Tab ──
function GetnoteTab({
  status,
  whisperAvailable,
  onRefreshStatus,
  onDone,
  onRequestSplit,
}: {
  status: { connected: boolean; source: string; clientIdMasked: string };
  whisperAvailable: boolean;
  onRefreshStatus: () => void;
  onDone: () => void;
  onRequestSplit?: ((payload: SplitTransferPayload) => void) | undefined;
}) {
  const intake = useKnowledgeIntake();
  const startAuth = useServerFn(startGetnoteAuthFn);
  const pollAuth = useServerFn(pollGetnoteAuthFn);
  const saveKey = useServerFn(saveGetnoteKeyFn);
  const disconnect = useServerFn(disconnectGetnoteFn);
  const listFn = useServerFn(listGetnoteNotesFn);
  const importFn = useServerFn(importGetnoteNotesFn);

  const [device, setDevice] = useState<{ code: string; verificationUri: string; userCode: string } | null>(null);
  const [startingAuth, setStartingAuth] = useState(false);
  const [polling, setPolling] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [clientId, setClientId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);

  const [query, setQuery] = useState('');
  const [items, setItems] = useState<GetnoteListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [outcome, setOutcome] = useState<ExternalImportOutcome | null>(null);

  const [whisperModel, setWhisperModel] = useState<'tiny' | 'base' | 'small'>('small');
  const [transcribing, setTranscribing] = useState(false);
  const audioRef = useRef<HTMLInputElement>(null);

  const loadList = async (q = query) => {
    setLoading(true);
    setProblem(null);
    try {
      const r = await listFn({ data: { query: q } });
      if (!r.ok) {
        setProblem(r.problem.message);
        return;
      }
      setItems(r.value.items);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : '读取得到大脑笔记列表失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (status.connected && items.length === 0 && !loading && !problem) {
      void loadList('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.connected]);

  const beginDeviceFlow = async () => {
    setStartingAuth(true);
    try {
      const r = await startAuth();
      if (!r.ok) { toast.error(r.problem.message); return; }
      setDevice({ code: r.value.code, verificationUri: r.value.verificationUri, userCode: r.value.userCode });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '发起授权失败');
    } finally {
      setStartingAuth(false);
    }
  };

  const checkDeviceFlow = async () => {
    if (!device) return;
    setPolling(true);
    try {
      const r = await pollAuth({ data: { deviceCode: device.code } });
      if (!r.ok) { toast.error(r.problem.message); return; }
      if (r.value.status === 'pending') {
        toast.info('还没检测到你在浏览器点确认，确认后再点一次即可');
      } else {
        setDevice(null);
        toast.success('得到大脑已连接');
        onRefreshStatus();
      }
    } finally {
      setPolling(false);
    }
  };

  const submitManualKey = async () => {
    if (!clientId.trim() || !apiKey.trim()) return;
    setSavingKey(true);
    try {
      await saveKey({ data: { clientId: clientId.trim(), apiKey: apiKey.trim() } });
      setClientId('');
      setApiKey('');
      setShowManual(false);
      toast.success('已保存得到大脑连接凭证');
      onRefreshStatus();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败');
    } finally {
      setSavingKey(false);
    }
  };

  const handleAudioPick = async (file: File) => {
    setTranscribing(true);
    try {
      const saved = await intake.transcribeAudio(file, whisperModel);
      if (saved) setOutcome({ results: saved, failed: [] });
    } finally {
      setTranscribing(false);
    }
  };

  const runImport = async () => {
    const selected = items.filter((it) => picked.has(it.id));
    if (!selected.length) return;
    setImporting(true);
    try {
      const res = await intake.syncExternalBatch(
        () => importFn({ data: { items: selected.map((it) => ({ id: it.id, title: it.title })) } }),
        { successMessage: (n) => `已同步 ${n} 条得到大脑笔记到「得到大脑」` },
      );
      setOutcome(res);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '同步失败');
    } finally {
      setImporting(false);
    }
  };

  if (outcome) {
    return (
      <SyncResultBanner
        results={outcome.results}
        failed={outcome.failed}
        onDone={onDone}
        onReset={() => { setOutcome(null); setPicked(new Set()); }}
        onRequestSplit={onRequestSplit}
      />
    );
  }

  return (
    <div className="space-y-4 py-1">
      {!status.connected ? (
        <div className="space-y-3 rounded-2xl border border-border bg-card p-4 text-sm">
          <p className="font-medium">连接「得到大脑（Get笔记）」官方账号</p>
          <p className="text-xs text-muted-foreground">
            通过官方 OAuth / OpenAPI（openapi.biji.com）只读同步你的语音笔记、AI 要点与录音原文，不使用任何非官方抓取接口。
          </p>
          {device ? (
            <div className="space-y-2 rounded-xl border border-border bg-muted/40 p-3 text-xs">
              <p>
                确认码：<strong className="rounded bg-card px-2 py-0.5 font-mono text-sm">{device.userCode}</strong>
              </p>
              <a href={device.verificationUri} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline">
                <ExternalLink className="size-3.5" />
                在浏览器打开 biji.com 确认授权
              </a>
              <div className="flex gap-2 pt-1">
                <Button type="button" size="sm" disabled={polling} onClick={() => void checkDeviceFlow()}>
                  {polling ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                  我已在网页点确认
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setDevice(null)}>取消</Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" disabled={startingAuth} onClick={() => void beginDeviceFlow()}>
                {startingAuth ? <Loader2 className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}
                官方一键授权登录
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setShowManual((v) => !v)}>
                <KeyRound className="size-3.5" />
                {showManual ? '收起开发者密钥' : '改填 Client ID / API Key'}
              </Button>
            </div>
          )}

          {showManual && (
            <div className="grid gap-2 border-t border-border pt-3 sm:grid-cols-2">
              <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="Client ID（如 cli_xxx）" className="h-8 text-xs" />
              <Input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API Key（如 gk_live_xxx）" className="h-8 text-xs" />
              <div className="sm:col-span-2">
                <Button type="button" size="sm" disabled={savingKey || !clientId.trim() || !apiKey.trim()} onClick={() => void submitManualKey()}>
                  {savingKey ? '保存中…' : '保存并连接'}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <ConnectorListTab
          icon={Mic}
          header={
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>已连接得到大脑（{status.clientIdMasked}）</span>
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void loadList(query)}>
                  <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
                  刷新
                </Button>
                {status.source === 'saved' && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => void disconnect().then(onRefreshStatus)}>
                    断开重连
                  </Button>
                )}
              </div>
            </div>
          }
          searchSlot={
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void loadList(query); }}>
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="按标题或摘要关键词过滤…" aria-label="过滤得到大脑笔记" className="h-8 text-xs" />
              <Button type="submit" size="sm" variant="outline" disabled={loading}><Search className="size-3.5" /></Button>
            </form>
          }
          items={items}
          keyOf={(it) => it.id}
          picked={picked}
          onTogglePick={(k) => toggleKey(setPicked, k)}
          loading={loading}
          loadingText="正在读取得到大脑笔记…"
          emptyText="暂无匹配的笔记。"
          problem={problem}
          importing={importing}
          selectionHint={(n) => `已选 ${n} 条笔记`}
          emptySelectionHint="勾选要导入的语音/会议笔记"
          onImport={() => void runImport()}
          outcome={null}
          onDone={onDone}
          onResetOutcome={() => undefined}
          footerSticky={false}
        />
      )}

      {whisperAvailable && (
        <div className="rounded-2xl border border-dashed border-border bg-muted/30 p-3.5 text-xs">
          <input
            ref={audioRef}
            type="file"
            accept=".mp3,.m4a,.wav,.mp4,.ogg,.webm,audio/*"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.currentTarget.value = '';
              if (file) void handleAudioPick(file);
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="flex items-center gap-1.5 font-medium text-foreground">
                <FileAudio className="size-3.5 text-primary" />
                离线音频转写兜底（本机 Whisper）
              </p>
              <p className="mt-0.5 text-muted-foreground">若已从 Get笔记/录音笔导出 MP3、M4A、WAV（≤ 25 MB），可直接本机离线转写入库。</p>
            </div>
            <div className="flex items-center gap-2">
              <select
                aria-label="Whisper 模型大小"
                value={whisperModel}
                onChange={(e) => setWhisperModel(e.target.value as 'tiny' | 'base' | 'small')}
                disabled={transcribing}
                className="rounded-md border border-input bg-card px-2 py-1 text-xs"
              >
                <option value="tiny">快速 tiny</option>
                <option value="base">均衡 base</option>
                <option value="small">高准 small</option>
              </select>
              <Button type="button" size="sm" variant="outline" disabled={transcribing} onClick={() => audioRef.current?.click()}>
                {transcribing ? <Loader2 className="size-3.5 animate-spin" /> : <FileAudio className="size-3.5" />}
                {transcribing ? '转写中…' : '选择录音转写'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
