// Playwright Trace Viewer 风格历史快照还原舞台（ReplayStage）：
// - 顶部控制条：返回溯源中心、板块徽章、短索引码一键复制与回车直达、客户脱敏实时切换、三档视口画框（自适应/1440/390）、纯净录屏模式、案例出图/录屏命令弹出层；
// - 时间轴快切条：横向滚动展示步骤/修订/版本检查点，点击瞬时跳转对应快照；
// - 四板块真实还原：在 ReplayWorkbenchProvider 只读容器与 ErrorBoundary 内直接渲染四个真实页面组件。
import { Link, useNavigate } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Camera,
  ChartGantt,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  FolderInput,
  History,
  LayoutGrid,
  Library,
  Link2,
  List,
  ListTree,
  Maximize2,
  Minimize2,
  Monitor,
  Printer,
  Search,
  Smartphone,
  Sparkles,
  Table2,
  Video,
} from 'lucide-react';
import { Component, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { parseTraceCode, type ReplayBoard, type ReplaySnapshotBundle } from '@/lib/replay-trace';
import { MaterialsPageContent } from '@/routes/materials';
import { PlaybooksPageContent } from '@/routes/playbooks';
import { TaskDetailPageContent } from '@/routes/tasks/$id/index';
import { TasksPageContent } from '@/routes/tasks/index';
import { ReplayWorkbenchProvider } from './ReplayWorkbenchProvider';

export type ReplayViewport = 'auto' | 'desktop' | 'mobile';
export type ReplayTasksViewMode = 'list' | 'tree' | 'gallery' | 'table' | 'gantt';

export const REPLAY_BOARD_META: Record<
  ReplayBoard,
  { label: string; icon: typeof ListTree; pillClass: string }
> = {
  task: {
    label: '任务页',
    icon: FileText,
    pillClass: 'border-primary/30 bg-primary-soft text-primary',
  },
  tasks: {
    label: '任务清单',
    icon: ListTree,
    pillClass: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  },
  playbooks: {
    label: '业务 SOP',
    icon: BookOpen,
    pillClass: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  },
  materials: {
    label: '知识库',
    icon: Library,
    pillClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  },
};

export function formatReplayTimestamp(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

async function copyText(text: string, okMsg: string) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    toast.success(okMsg);
    return true;
  } catch {
    toast.error('复制失败，请手动选中复制');
    return false;
  }
}

function buildReplayUrl(
  code: string,
  opts: { masked: boolean; viewport: ReplayViewport; clean: boolean; mode?: ReplayTasksViewMode },
): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://127.0.0.1:3300';
  const params = new URLSearchParams();
  if (opts.clean) params.set('clean', '1');
  if (opts.masked) params.set('mask', '1');
  if (opts.viewport !== 'auto') params.set('viewport', opts.viewport);
  if (opts.mode && opts.mode !== 'list') params.set('mode', opts.mode);
  const qs = params.toString();
  return `${origin}/replay/${encodeURIComponent(code)}${qs ? `?${qs}` : ''}`;
}

function buildPlaywrightScreenshotCmd(code: string, viewport: ReplayViewport, mode?: ReplayTasksViewMode): string {
  const url = buildReplayUrl(code, { masked: true, viewport, clean: true, ...(mode ? { mode } : {}) });
  const safeFile = code.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (viewport === 'mobile') {
    return `npx playwright screenshot --device="iPhone 14" --viewport-size="390,844" --full-page --wait-for-timeout=1500 "${url}" "replay-${safeFile}-mobile.png"`;
  }
  return `npx playwright screenshot --device="Desktop Chrome HiDPI" --viewport-size="1440,900" --full-page --wait-for-timeout=1500 "${url}" "replay-${safeFile}.png"`;
}

function buildPlaywrightVideoCmd(code: string, viewport: ReplayViewport, mode?: ReplayTasksViewMode): string {
  const url = buildReplayUrl(code, { masked: true, viewport, clean: true, ...(mode ? { mode } : {}) });
  const safeFile = code.replace(/[^a-zA-Z0-9_-]/g, '_');
  const size = viewport === 'mobile' ? '{ width: 390, height: 844 }' : '{ width: 1440, height: 900 }';
  return `node -e 'import("playwright").then(async({chromium})=>{const b=await chromium.launch();const c=await b.newContext({viewport:${size},deviceScaleFactor:2,recordVideo:{dir:"./replay-video-${safeFile}",size:${size}}});const p=await c.newPage();await p.goto(${JSON.stringify(url)},{waitUntil:"networkidle"});await p.waitForTimeout(4000);await c.close();await b.close();})'`;
}

class ReplayBoardErrorBoundary extends Component<
  { code: string; board: ReplayBoard; children: ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        data-testid="replay-board-error"
        className="mx-auto my-12 max-w-xl rounded-2xl border border-attention/50 bg-attention-soft/70 p-6 text-center"
      >
        <AlertTriangle className="mx-auto size-8 text-attention" />
        <h2 className="mt-3 text-base font-semibold text-foreground">该历史快照渲染出现异常</h2>
        <p className="mt-1.5 text-xs text-muted-foreground">
          索引码 <span className="font-mono font-medium text-foreground">{this.props.code}</span> 的旧版数据结构未能完整兼容当前页面组件。
        </p>
        <p className="mt-2 rounded-lg bg-background/80 px-3 py-2 font-mono text-[11px] text-muted-foreground">
          {this.state.error.message}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => this.setState({ error: null })}
          >
            重试渲染
          </Button>
          <Button asChild size="sm">
            <Link to="/replay">返回溯源中心</Link>
          </Button>
        </div>
      </div>
    );
  }
}

export interface ReplayStageProps {
  bundle: ReplaySnapshotBundle;
  initialMasked?: boolean;
  initialViewport?: ReplayViewport;
  initialClean?: boolean;
  initialTasksMode?: ReplayTasksViewMode;
  onNavigateCode?: (
    code: string,
    prefs: { mask?: boolean; viewport?: ReplayViewport; clean?: boolean; mode?: ReplayTasksViewMode },
  ) => void;
  onPrefsChange?: (prefs: {
    mask?: boolean;
    viewport?: ReplayViewport;
    clean?: boolean;
    mode?: ReplayTasksViewMode;
  }) => void;
}

const TASKS_MODE_OPTIONS: { key: ReplayTasksViewMode; label: string; icon: typeof List }[] = [
  { key: 'list', label: '清单', icon: List },
  { key: 'tree', label: '任务树', icon: FolderInput },
  { key: 'gallery', label: '画册', icon: LayoutGrid },
  { key: 'table', label: '表格', icon: Table2 },
  { key: 'gantt', label: '甘特', icon: ChartGantt },
];

export function ReplayStage({
  bundle,
  initialMasked = false,
  initialViewport = 'auto',
  initialClean = false,
  initialTasksMode = 'list',
  onNavigateCode,
  onPrefsChange,
}: ReplayStageProps) {
  const navigate = useNavigate();
  const [masked, setMasked] = useState(initialMasked);
  const [viewport, setViewport] = useState<ReplayViewport>(initialViewport);
  const [clean, setClean] = useState(initialClean);
  const [tasksMode, setTasksMode] = useState<ReplayTasksViewMode>(initialTasksMode);
  const [jumpInput, setJumpInput] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    setMasked(initialMasked);
  }, [initialMasked]);

  useEffect(() => {
    setViewport(initialViewport);
  }, [initialViewport]);

  useEffect(() => {
    setClean(initialClean);
  }, [initialClean]);

  useEffect(() => {
    setTasksMode(initialTasksMode);
  }, [initialTasksMode]);

  // Esc 退出纯净录屏模式
  useEffect(() => {
    if (!clean) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setClean(false);
        onPrefsChange?.({ mask: masked, viewport, clean: false, mode: tasksMode });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clean, masked, viewport, tasksMode, onPrefsChange]);

  const boardMeta = REPLAY_BOARD_META[bundle.board];
  const BoardIcon = boardMeta.icon;

  const updateMasked = (next: boolean) => {
    setMasked(next);
    onPrefsChange?.({ mask: next, viewport, clean, mode: tasksMode });
  };

  const updateViewport = (next: ReplayViewport) => {
    setViewport(next);
    onPrefsChange?.({ mask: masked, viewport: next, clean, mode: tasksMode });
  };

  const updateClean = (next: boolean) => {
    setClean(next);
    onPrefsChange?.({ mask: masked, viewport, clean: next, mode: tasksMode });
  };

  const updateTasksMode = (next: ReplayTasksViewMode) => {
    setTasksMode(next);
    onPrefsChange?.({ mask: masked, viewport, clean, mode: next });
  };

  const goCode = (targetCode: string) => {
    const prefs = {
      ...(masked ? { mask: true } : {}),
      ...(viewport !== 'auto' ? { viewport } : {}),
      ...(clean ? { clean: true } : {}),
      ...(bundle.board === 'tasks' && tasksMode !== 'list' ? { mode: tasksMode } : {}),
    };
    if (onNavigateCode) {
      onNavigateCode(targetCode, prefs);
      return;
    }
    void navigate({
      to: '/replay/$code',
      params: { code: targetCode },
      search: prefs,
    });
  };

  const handleQuickJump = (e: FormEvent) => {
    e.preventDefault();
    const raw = jumpInput.trim();
    if (!raw) return;
    const parsed = parseTraceCode(raw);
    if (!parsed) {
      toast.error('索引码格式无效，支持 TR-T-… / TR-V-… / TR-L-… / TR-S-… / TR-K-…');
      return;
    }
    setJumpInput('');
    goCode(parsed.canonical);
  };

  const handleCopyCode = async () => {
    const ok = await copyText(bundle.code, `已复制索引码：${bundle.code}`);
    if (ok) {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    }
  };

  const activeTimelineIndex = useMemo(() => {
    const idx = bundle.timeline.findIndex(
      (n) => n.active || n.code.toLowerCase() === bundle.code.toLowerCase(),
    );
    return idx;
  }, [bundle.timeline, bundle.code]);

  const prevNode = activeTimelineIndex > 0 ? bundle.timeline[activeTimelineIndex - 1] : undefined;
  const nextNode =
    activeTimelineIndex >= 0 && activeTimelineIndex < bundle.timeline.length - 1
      ? bundle.timeline[activeTimelineIndex + 1]
      : undefined;

  const tasksSearchOverride = useMemo(() => {
    if (tasksMode === 'tree') return { by: 'project' };
    if (tasksMode === 'gallery') return { mode: 'gallery' as const };
    if (tasksMode === 'table') return { mode: 'table' as const };
    if (tasksMode === 'gantt') return { mode: 'gantt' as const };
    return {};
  }, [tasksMode]);

  const boardElement = useMemo(() => {
    switch (bundle.board) {
      case 'task':
        return <TaskDetailPageContent key={bundle.code} id={bundle.workspace.activeTaskId} />;
      case 'tasks':
        return <TasksPageContent key={`${bundle.code}-${tasksMode}`} searchOverride={tasksSearchOverride} />;
      case 'playbooks':
        return (
          <PlaybooksPageContent
            key={bundle.code}
            searchOverride={
              bundle.workspace.highlightPlaybookId
                ? { open: bundle.workspace.highlightPlaybookId }
                : {}
            }
          />
        );
      case 'materials':
        return <MaterialsPageContent key={bundle.code} searchOverride={{}} />;
    }
  }, [bundle.board, bundle.code, bundle.workspace.activeTaskId, bundle.workspace.highlightPlaybookId, tasksMode, tasksSearchOverride]);

  const viewportFrameClass =
    viewport === 'mobile'
      ? 'mx-auto my-5 w-[390px] max-w-full overflow-x-hidden rounded-[2rem] border-4 border-foreground/15 bg-background shadow-2xl transform-gpu'
      : viewport === 'desktop'
        ? 'mx-auto my-4 w-full max-w-[1440px] rounded-2xl border border-border bg-background shadow-sm'
        : 'w-full';

  return (
    <div
      data-testid="replay-stage"
      data-clean={clean ? 'true' : 'false'}
      data-masked={masked ? 'true' : 'false'}
      data-viewport={viewport}
      className={
        clean
          ? 'fixed inset-0 z-50 flex flex-col overflow-y-auto bg-background'
          : 'flex min-h-[calc(100vh-2.75rem)] flex-col bg-muted/20'
      }
    >
      {!clean && (
        <header
          data-testid="replay-control-bar"
          className="sticky top-0 z-30 border-b border-border bg-card/95 backdrop-blur print:hidden"
        >
          {/* 第一行：主控制条（左信息 · 中索引码与直达 · 右视图/脱敏/纯净/导出） */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-4">
            {/* Left */}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Link
                to="/replay"
                data-testid="replay-back-link"
                className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary"
              >
                <ArrowLeft className="size-3.5" />
                <span>溯源中心</span>
              </Link>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${boardMeta.pillClass}`}
              >
                <BoardIcon className="size-3" />
                {boardMeta.label}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  bundle.exact
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                }`}
                title={bundle.exact ? '由精确逆向补丁或不可变版本还原' : '按步骤边界或时间点自动合成还原'}
              >
                <Sparkles className="size-3" />
                {bundle.exact ? '精确补丁重放' : '步骤边界还原'}
              </span>
              <div className="min-w-0">
                <p className="max-w-60 truncate text-xs font-semibold text-foreground sm:max-w-xs" title={`${bundle.title} · ${bundle.summary}`}>
                  {bundle.title}
                </p>
                <p className="truncate text-[11px] text-muted-foreground">
                  {formatReplayTimestamp(bundle.capturedAt)}
                  {bundle.summary ? ` · ${bundle.summary}` : ''}
                </p>
              </div>
            </div>

            {/* Center: 短索引码 + 一键复制 + 回车直达 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <div
                data-testid="replay-code-badge"
                className="inline-flex items-center gap-1 rounded-lg border border-primary/30 bg-primary-soft/60 pl-2.5 pr-1 py-1 text-xs font-mono font-semibold text-primary"
              >
                <span>{bundle.code}</span>
                <button
                  type="button"
                  onClick={() => void handleCopyCode()}
                  aria-label="复制索引码"
                  title="一键复制短索引码"
                  data-testid="replay-copy-code"
                  className="inline-flex size-5 items-center justify-center rounded-md text-primary transition-colors hover:bg-primary/15"
                >
                  {copiedCode ? <Check className="size-3" /> : <Copy className="size-3" />}
                </button>
              </div>

              <form onSubmit={handleQuickJump} className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
                <input
                  type="text"
                  value={jumpInput}
                  onChange={(e) => setJumpInput(e.target.value)}
                  aria-label="输入索引码快速跳转"
                  placeholder="输入索引码如 TR-V-… 回车直达"
                  data-testid="replay-bar-jump-input"
                  className="h-7 w-44 rounded-lg border border-input bg-background pl-6 pr-2 font-mono text-[11px] outline-none transition-colors placeholder:font-sans focus:border-primary sm:w-52"
                />
              </form>
            </div>

            {/* Right: 脱敏 + 视口 + 纯净录屏 + 案例出图/录屏命令 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-pressed={masked}
                data-testid="replay-mask-toggle"
                onClick={() => updateMasked(!masked)}
                title={masked ? '已开启客户名脱敏，点击显示真实名称' : '点击实时脱敏所有客户真实姓名'}
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
                  masked
                    ? 'border-attention/50 bg-attention-soft text-attention-foreground'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                }`}
              >
                {masked ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                <span>客户脱敏</span>
              </button>

              <label className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-background px-2 text-xs text-muted-foreground">
                {viewport === 'mobile' ? (
                  <Smartphone className="size-3.5 text-primary" />
                ) : (
                  <Monitor className="size-3.5" />
                )}
                <select
                  aria-label="视口切换"
                  data-testid="replay-viewport-select"
                  value={viewport}
                  onChange={(e) => updateViewport(e.target.value as ReplayViewport)}
                  className="bg-transparent text-xs font-medium text-foreground outline-none"
                >
                  <option value="auto">自适应</option>
                  <option value="desktop">桌面 1440</option>
                  <option value="mobile">手机 390</option>
                </select>
              </label>

              <button
                type="button"
                data-testid="replay-clean-mode"
                onClick={() => updateClean(true)}
                title="隐藏控制条与导航栏，进入零干扰录屏/截图模式（按 Esc 退出）"
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary hover:text-primary"
              >
                <Maximize2 className="size-3.5" />
                <span>纯净录屏模式</span>
              </button>

              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="replay-export-btn"
                    className="h-7 gap-1 rounded-lg px-2.5 text-xs"
                  >
                    <Camera className="size-3.5" />
                    <span>案例出图 / 录屏</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-80 space-y-2 p-3 text-xs" data-testid="replay-export-popover">
                  <div>
                    <p className="font-semibold text-foreground">案例出图与录屏命令</p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      所有导出链接默认附带脱敏与纯净模式参数，直接还原当前真实界面，不改动业务数据。
                    </p>
                  </div>
                  <div className="space-y-1.5 pt-1">
                    <button
                      type="button"
                      data-testid="replay-export-playwright-png"
                      onClick={() =>
                        void copyText(
                          buildPlaywrightScreenshotCmd(
                            bundle.code,
                            viewport,
                            bundle.board === 'tasks' ? tasksMode : undefined,
                          ),
                          '已复制高清 2x PNG 截图 Playwright 命令',
                        )
                      }
                      className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary-soft/40"
                    >
                      <Camera className="size-4 shrink-0 text-primary" />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-foreground">复制高清截图 Playwright 命令</span>
                        <span className="block text-[11px] text-muted-foreground">2x HiDPI PNG · 自动带 ?clean=1&mask=1</span>
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="replay-export-playwright-video"
                      onClick={() =>
                        void copyText(
                          buildPlaywrightVideoCmd(
                            bundle.code,
                            viewport,
                            bundle.board === 'tasks' ? tasksMode : undefined,
                          ),
                          '已复制 WebM 录屏 B-roll 命令',
                        )
                      }
                      className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary-soft/40"
                    >
                      <Video className="size-4 shrink-0 text-primary" />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-foreground">复制录屏 B-roll 命令（WebM）</span>
                        <span className="block text-[11px] text-muted-foreground">无界面浏览器直录当前纯净画框</span>
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="replay-export-print"
                      onClick={() => window.print()}
                      className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary-soft/40"
                    >
                      <Printer className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-foreground">打印 / 另存为 PDF</span>
                        <span className="block text-[11px] text-muted-foreground">自动隐藏顶部回放控制条</span>
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="replay-export-link"
                      onClick={() =>
                        void copyText(
                          buildReplayUrl(bundle.code, {
                            masked,
                            viewport,
                            clean,
                            ...(bundle.board === 'tasks' ? { mode: tasksMode } : {}),
                          }),
                          '已复制当前快照分享链接（含当前画框与脱敏参数）',
                        )
                      }
                      className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary-soft/40"
                    >
                      <Link2 className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-foreground">复制当前快照链接</span>
                        <span className="block text-[11px] text-muted-foreground">完整保留脱敏、视口与纯净模式参数</span>
                      </span>
                    </button>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          </div>

          {/* 第二行：时间轴快切条 + 任务清单多视图快切 */}
          {(bundle.timeline.length > 0 || bundle.board === 'tasks') && (
            <div className="flex flex-wrap items-center gap-2 border-t border-border/70 bg-muted/30 px-3 py-1.5 sm:px-4">
              {bundle.timeline.length > 0 && (
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted-foreground">
                    <History className="size-3.5 text-primary" />
                    时间轴
                  </span>
                  {bundle.timeline.length > 1 && (
                    <div className="inline-flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={!prevNode}
                        aria-label="上一个时间点"
                        onClick={() => prevNode && goCode(prevNode.code)}
                        className="inline-flex size-6 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
                      >
                        <ChevronLeft className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={!nextNode}
                        aria-label="下一个时间点"
                        onClick={() => nextNode && goCode(nextNode.code)}
                        className="inline-flex size-6 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
                      >
                        <ChevronRight className="size-3.5" />
                      </button>
                    </div>
                  )}
                  <div
                    data-testid="replay-timeline"
                    className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5"
                  >
                    {bundle.timeline.map((node, idx) => {
                      const isActive =
                        node.active || node.code.toLowerCase() === bundle.code.toLowerCase();
                      return (
                        <button
                          key={`${node.code}-${idx}`}
                          type="button"
                          aria-current={isActive ? 'step' : undefined}
                          onClick={() => goCode(node.code)}
                          title={`${node.code} · ${node.label}（${formatReplayTimestamp(node.at)}）`}
                          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                            isActive
                              ? 'border-primary bg-primary font-medium text-primary-foreground shadow-2xs'
                              : 'border-border bg-background text-muted-foreground hover:border-primary/50 hover:text-foreground'
                          }`}
                        >
                          <span
                            className={`size-1.5 shrink-0 rounded-full ${
                              isActive
                                ? 'bg-primary-foreground'
                                : node.exact
                                  ? 'bg-emerald-500'
                                  : 'bg-amber-500'
                            }`}
                            aria-hidden
                          />
                          <span className="max-w-44 truncate">{node.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {bundle.board === 'tasks' && (
                <div
                  role="group"
                  aria-label="快照内切换任务清单视图"
                  data-testid="replay-tasks-mode-switch"
                  className="inline-flex shrink-0 items-center rounded-lg border border-border bg-background p-0.5 text-[11px]"
                >
                  {TASKS_MODE_OPTIONS.map(({ key, label, icon: Icon }) => {
                    const active = tasksMode === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => updateTasksMode(key)}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                          active
                            ? 'bg-primary-soft font-medium text-primary'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Icon className="size-3" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </header>
      )}

      {clean && (
        <button
          type="button"
          data-testid="replay-exit-clean"
          onClick={() => updateClean(false)}
          className="fixed bottom-3 left-3 z-[60] inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/75 px-3 py-1 text-[11px] font-medium text-muted-foreground shadow-sm backdrop-blur transition-opacity opacity-65 hover:opacity-100 hover:text-foreground print:hidden"
        >
          <Minimize2 className="size-3" />
          <span>Esc 退出纯净模式</span>
        </button>
      )}

      {/* 四板块真实页面还原舞台 */}
      <div className="flex-1 px-0 sm:px-3">
        <div
          data-testid="replay-viewport-frame"
          data-viewport={viewport}
          className={viewportFrameClass}
        >
          {viewport === 'mobile' && !clean && (
            <div className="flex items-center justify-between border-b border-border/70 bg-muted/40 px-4 py-1.5 text-[10px] font-medium text-muted-foreground print:hidden">
              <span>手机预览画框 · 390px</span>
              <span className="font-mono">{bundle.code}</span>
            </div>
          )}
          <ReplayWorkbenchProvider bundle={bundle} masked={masked} onMaskedChange={updateMasked}>
            <ReplayBoardErrorBoundary key={bundle.code} code={bundle.code} board={bundle.board}>
              {boardElement}
            </ReplayBoardErrorBoundary>
          </ReplayWorkbenchProvider>
        </div>
      </div>
    </div>
  );
}
