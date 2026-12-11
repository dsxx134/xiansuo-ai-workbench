// 知识库「从飞书读取」面板：先按引导连上飞书、开好权限，再挑知识库目录 / 贴链接 / 搜标题，读成文字存进知识库。只读飞书，不改飞书。
import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { Check, ChevronRight, CircleAlert, ExternalLink, FileText, Folder, Loader2, RefreshCw, Sparkles, Table2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useKnowledgeIntake } from '@/hooks/use-knowledge-intake';
import { LINK_LIMIT, splitFeishuLinks } from '@/lib/connectors/connector';
import {
  browseFeishu,
  getFeishuState,
  importFeishu,
  startFeishuStep,
  type FeishuItem,
  type FeishuProblem,
  type FeishuState,
} from '@/lib/connectors/feishu.functions';
import { useWorkbench } from '@/lib/workbench-store';

const IMPORT_LIMIT = 200;
type Ready = Extract<FeishuState, { available: true }>;
type Pick = FeishuItem & { trail: string[] };
type Row = { title: string; state: 'wait' | 'ok' | 'fail'; note: string };
const keyOf = (i: FeishuItem) => `${i.type}:${i.token}`;
const needsConnect = (p: FeishuProblem) => p.kind === 'login' || p.kind === 'scope' || p.kind === 'unconfigured' || p.kind === 'missing';

export function useFeishuState(enabled: boolean, poll = false) {
  const fetchState = useServerFn(getFeishuState);
  return useQuery<FeishuState>({
    queryKey: ['feishu-state'],
    queryFn: () => fetchState(),
    enabled,
    staleTime: 20_000,
    refetchInterval: poll ? 3000 : false,
  });
}

export function FeishuDocsPanel({ enabled, onDone }: { enabled: boolean; onDone: () => void }) {
  const [waiting, setWaiting] = useState(false);
  const state = useFeishuState(enabled, waiting);
  const s = state.data;
  useEffect(() => {
    if (s?.available && s.step === 'ready' && s.areas.every((a) => a.ok)) setWaiting(false);
  }, [s]);
  if (state.isLoading || !s) {
    return (
      <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        正在检查飞书连接…
      </p>
    );
  }
  if (!s.available) return <p className="py-8 text-sm text-muted-foreground">这个账号不能使用飞书连接。</p>;
  if (s.step !== 'ready') {
    return <Guide s={s} waiting={waiting} setWaiting={setWaiting} recheck={() => void state.refetch()} checking={state.isFetching} />;
  }
  return <Picker s={s} waiting={waiting} setWaiting={setWaiting} recheck={() => void state.refetch()} onDone={onDone} />;
}

// 取授权链接并显示出来；机主点完后界面自己检测到。
function useStep(setWaiting: (w: boolean) => void) {
  const start = useServerFn(startFeishuStep);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (step: 'configure' | 'login') => {
    setBusy(true);
    try {
      const r = await start({ data: { step } });
      if (!r.ok) { toast.error(r.problem.message); return; }
      setUrl(r.value.url);
      setWaiting(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '没有取到授权链接，请重试');
    } finally {
      setBusy(false);
    }
  };
  return { url, busy, go, clear: () => setUrl('') };
}

function AuthLink({ url }: { url: string }) {
  return (
    <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-sm">
      <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline" data-testid="feishu-auth-link">
        <ExternalLink className="size-4" />
        在浏览器里打开授权页面
      </a>
      <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" />
        点同意后回到这里，会自动进入下一步。链接 10 分钟内有效。
      </p>
    </div>
  );
}

function Guide({ s, waiting, setWaiting, recheck, checking }: { s: Ready; waiting: boolean; setWaiting: (w: boolean) => void; recheck: () => void; checking: boolean }) {
  const step = useStep(setWaiting);
  const order = ['install', 'configure', 'login', 'ready'] as const;
  const at = order.indexOf(s.step);
  useEffect(() => { step.clear(); setWaiting(false); }, [s.step]); // eslint-disable-line react-hooks/exhaustive-deps
  const steps = [
    {
      title: '安装飞书命令行工具',
      done: at > 0,
      body: (
        <>
          <p>在这台电脑的终端里运行下面这行，装好后点「重新检测」。</p>
          <code className="mt-1 block rounded-md bg-muted px-2 py-1.5 text-xs">npm install -g @larksuite/cli</code>
        </>
      ),
    },
    { title: '配置飞书应用', done: at > 1, body: <p>飞书会为你建一个只有你自己能用的应用，在浏览器里点同意就行。</p> },
    { title: '登录并开通权限', done: at > 2, body: <p>用你的飞书号登录，一次开通知识库、云文档、多维表格、电子表格和云空间搜索的权限。</p> },
    { title: '检查每类内容能不能读', done: false, body: null },
  ];
  return (
    <ol className="space-y-3 py-2" data-testid="feishu-guide">
      {steps.map((x, i) => {
        const current = i === at;
        return (
          <li key={x.title} className={`rounded-xl border p-3 ${current ? 'border-primary/40 bg-primary-soft/40' : 'border-border'}`}>
            <p className="flex items-center gap-2 text-sm font-medium">
              <span className={`flex size-5 shrink-0 items-center justify-center rounded-full text-xs ${x.done ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>
                {x.done ? <Check className="size-3" /> : i + 1}
              </span>
              {x.title}
              {i === 0 && s.version ? <span className="text-xs font-normal text-muted-foreground">已安装 {s.version}</span> : null}
            </p>
            {current && (
              <div className="mt-2 pl-7 text-sm text-muted-foreground">
                {x.body}
                {step.url ? <AuthLink url={step.url} /> : (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {s.step === 'install' ? (
                      <Button size="sm" disabled={checking} onClick={recheck}>
                        <RefreshCw className="size-3.5" />
                        重新检测
                      </Button>
                    ) : (
                      <Button size="sm" disabled={step.busy || waiting} onClick={() => void step.go(s.step === 'configure' ? 'configure' : 'login')}>
                        {step.busy ? <Loader2 className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}
                        获取授权链接
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Picker({ s, waiting, setWaiting, recheck, onDone }: { s: Ready; waiting: boolean; setWaiting: (w: boolean) => void; recheck: () => void; onDone: () => void }) {
  const wb = useWorkbench();
  const intake = useKnowledgeIntake();
  const browse = useServerFn(browseFeishu);
  const bring = useServerFn(importFeishu);
  const step = useStep(setWaiting);
  const [tab, setTab] = useState<'wiki' | 'link' | 'search'>('wiki');
  const [picked, setPicked] = useState<Map<string, Pick>>(new Map());
  const [problem, setProblem] = useState<FeishuProblem | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [running, setRunning] = useState(false);
  const [brought, setBrought] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [found, setFound] = useState<FeishuItem[]>([]);
  const [looking, setLooking] = useState(false);

  const missing = s.areas.filter((a) => !a.ok);
  const toggle = (item: FeishuItem, trail: string[]) => setPicked((old) => {
    const next = new Map(old);
    const k = keyOf(item);
    if (next.has(k)) next.delete(k);
    else next.set(k, { ...item, trail });
    return next;
  });
  const fail = (p: FeishuProblem) => { setProblem(p); if (!needsConnect(p)) toast.error(p.message); };

  const lookup = async () => {
    const q = text.trim();
    if (!q) return;
    setLooking(true);
    setProblem(null);
    try {
      if (tab === 'link') {
        const { urls, bad, over } = splitFeishuLinks(q);
        if (!urls.length) { toast.error('没有认出飞书链接，请检查是否完整'); return; }
        const got: FeishuItem[] = [];
        let failed = 0;
        for (const url of urls) {
          const r = await browse({ data: { what: 'link', url } });
          if (!r.ok) { if (needsConnect(r.problem)) { fail(r.problem); break; } failed += 1; continue; }
          const first = r.value.items[0];
          if (first) got.push(first);
        }
        setFound(got);
        setPicked((old) => { const next = new Map(old); for (const it of got) next.set(keyOf(it), { ...it, trail: [] }); return next; });
        const notes = [bad ? `${bad} 段不是飞书链接` : '', failed ? `${failed} 条没读到（可能没权限或已删除）` : '', over ? `一次最多 ${LINK_LIMIT} 条，多出的没识别` : ''].filter(Boolean);
        if (notes.length) toast.message(`识别出 ${got.length} 条；${notes.join('，')}`);
        return;
      }
      const r = await browse({ data: { what: 'search', query: q.slice(0, 30) } });
      if (!r.ok) { fail(r.problem); return; }
      setFound(r.value.items);
      if (!r.value.items.length) toast.message('没有搜到标题里带这个词的文档');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '没有查到，请重试');
    } finally {
      setLooking(false);
    }
  };

  // 选中的文件夹要先展开成里面的每一篇；整批最多 IMPORT_LIMIT 份。
  const expand = async (): Promise<{ list: Pick[]; capped: boolean }> => {
    const list: Pick[] = [];
    const queue = [...picked.values()];
    let capped = false;
    while (queue.length) {
      const it = queue.shift();
      if (!it) break;
      if (list.length >= IMPORT_LIMIT) { capped = true; break; }
      if (it.type !== 'folder') list.push(it);
      if (it.hasChild && it.space && it.node) {
        const r = await browse({ data: { what: 'nodes', space: it.space, parent: it.node } });
        if (!r.ok) { fail(r.problem); break; }
        queue.push(...r.value.items.map((c) => ({ ...c, trail: [...it.trail, it.title] })));
      }
    }
    return { list, capped };
  };

  const run = async () => {
    setRunning(true);
    setProblem(null);
    try {
      const { list, capped } = await expand();
      if (!list.length) { toast.message('选中的内容里没有可以读的文档或表格'); return; }
      const out: Row[] = list.map((i) => ({ title: i.title, state: 'wait', note: '' }));
      setRows([...out]);
      const ids: string[] = [];
      const names: string[] = [];
      for (const [n, it] of list.entries()) {
        const row = out[n];
        if (!row || it.type === 'folder') continue;
        try {
          const r = await bring({ data: { type: it.type, token: it.token, title: it.title, trail: it.trail, ...(it.table ? { table: it.table } : {}), ...(it.tab ? { tab: it.tab } : {}) } });
          if (r.ok) {
            names.push(...r.value.map((v) => v.title));
            ids.push(...r.value.map((v) => v.id));
            row.state = 'ok';
            row.note = [r.value.length > 1 ? `读成 ${r.value.length} 份` : '', r.value.some((v) => v.updated) ? '已更新为最新内容' : '', r.value.some((v) => v.truncated) ? '内容太长，只存了前 4 万字' : ''].filter(Boolean).join(' · ');
          } else {
            row.state = 'fail';
            row.note = r.problem.message;
            if (needsConnect(r.problem)) { setProblem(r.problem); setRows([...out]); break; }
          }
        } catch (e) {
          row.state = 'fail';
          row.note = e instanceof Error ? e.message : '没有读成功';
        }
        setRows([...out]);
      }
      const okCount = out.filter((r) => r.state === 'ok').length;
      if (okCount) toast.success(`读进来 ${okCount} 份${capped ? `，一次最多 ${IMPORT_LIMIT} 份，其余请再读一次` : ''}`);
      setPicked(new Map());
      setBrought(names);
      await intake.commitIntake({ checkDuplicateIds: ids });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '没有读成功，请重试');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-3 py-1">
      <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="feishu-areas">
        <span className="text-muted-foreground">{s.user ? `已连接：${s.user}` : '已连接飞书'}</span>
        {s.areas.map((a) => (
          <span key={a.id} className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${a.ok ? 'border-border text-muted-foreground' : 'border-attention/60 text-foreground'}`}>
            {a.ok ? <Check className="size-3 text-primary" /> : <CircleAlert className="size-3 text-attention" />}
            {a.label}
            {a.ok ? '' : ' · 缺权限'}
          </span>
        ))}
      </div>
      {(problem && needsConnect(problem)) || missing.length ? (
        <div className="rounded-xl border border-attention/50 bg-attention/10 p-3 text-sm" data-testid="feishu-problem">
          <p className="font-medium">{problem && needsConnect(problem) ? problem.message : `还有 ${missing.length} 类内容没开通权限：${missing.map((a) => a.label).join('、')}`}</p>
          {step.url ? <AuthLink url={step.url} /> : (
            <div className="mt-2 flex gap-2">
              <Button size="sm" variant="outline" className="bg-card" disabled={step.busy || waiting} onClick={() => void step.go('login')}>去开通</Button>
              <Button size="sm" variant="ghost" onClick={() => { setProblem(null); recheck(); }}>重新检测</Button>
            </div>
          )}
        </div>
      ) : null}

      {rows ? (
        <div data-testid="feishu-progress">
          <ul className="space-y-1 text-sm">
            {rows.map((r, i) => (
              <li key={`${r.title}-${i}`} className="flex items-start gap-2 rounded-lg px-1.5 py-1">
                {r.state === 'wait' ? <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground" /> : r.state === 'ok' ? <Check className="mt-0.5 size-3.5 shrink-0 text-primary" /> : <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{r.title}</span>
                  {r.note && <span className="block text-xs text-muted-foreground">{r.note}</span>}
                </span>
              </li>
            ))}
          </ul>
          {!running && (
            <>
              {brought.length > 0 && <p className="mt-3 text-xs text-muted-foreground">读进来的先按飞书里的层次放在「飞书」文件夹下。想放进你自己的分类，可以让 AI 提议，你确认后才会挪。</p>}
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" onClick={onDone}>完成</Button>
                {brought.length > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={wb.assistant.busy}
                    data-testid="feishu-sort"
                    onClick={() => {
                      void wb.ask('knowledge', `请只给这 ${brought.length} 份刚从飞书读进来的文件提议分类，优先放进已有分类，其他文件不要动：${brought.slice(0, 30).map((t) => `《${t}》`).join('')}`);
                      onDone();
                    }}
                  >
                    <Sparkles className="size-3.5" />
                    让 AI 提议分类
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setRows(null)}>继续读别的</Button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="flex gap-1 rounded-lg bg-muted p-1 text-sm" role="tablist">
            {([['wiki', '知识库'], ['link', '贴链接'], ['search', '搜标题']] as const).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => { setTab(id); setText(''); setFound([]); }} className={`flex-1 rounded-md px-3 py-1.5 ${tab === id ? 'bg-card font-medium shadow-xs' : 'text-muted-foreground'}`}>
                {label}
              </button>
            ))}
          </div>
          {tab === 'wiki' ? (
            <Spaces picked={picked} toggle={toggle} onProblem={fail} />
          ) : (
            <>
              <form className="flex items-start gap-2" onSubmit={(e) => { e.preventDefault(); void lookup(); }}>
                {tab === 'link' ? (
                  <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder="粘贴飞书链接，可以一次贴多条（每行一条或用空格分开）" aria-label="飞书链接" className="max-h-40 min-h-16 text-sm" data-testid="feishu-links" />
                ) : (
                  <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="输入标题里的关键词" aria-label="搜索关键词" />
                )}
                <Button type="submit" variant="outline" disabled={looking || !text.trim()}>
                  {looking ? <Loader2 className="size-4 animate-spin" /> : tab === 'link' ? '识别' : '搜索'}
                </Button>
              </form>
              <ul className="space-y-0.5">
                {found.map((it) => <ItemRow key={keyOf(it)} item={it} checked={picked.has(keyOf(it))} onToggle={() => toggle(it, [])} />)}
              </ul>
            </>
          )}
          <div className="sticky bottom-0 -mb-1 flex items-center justify-between gap-3 border-t border-border bg-background pb-1 pt-3">
            <span className="text-xs text-muted-foreground">{picked.size ? `已选 ${picked.size} 项` : '勾选要读的文档、表格或整个文件夹'}</span>
            <Button disabled={!picked.size || running} onClick={() => void run()} data-testid="feishu-run">
              {running ? <Loader2 className="size-4 animate-spin" /> : null}
              读进知识库
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function ItemRow({ item, checked, onToggle, children }: { item: FeishuItem; checked: boolean; onToggle: () => void; children?: ReactNode }) {
  const Icon = item.shape === 'table' ? Table2 : item.shape === 'doc' ? FileText : Folder;
  return (
    <li>
      <div className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-sm hover:bg-muted">
        {children}
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
          <input type="checkbox" checked={checked} onChange={onToggle} className="size-3.5 shrink-0" aria-label={`选中 ${item.title}`} />
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{item.title}</span>
          {item.hasChild && checked && <span className="shrink-0 text-xs text-muted-foreground">含里面的全部</span>}
        </label>
      </div>
    </li>
  );
}

function Spaces({ picked, toggle, onProblem }: { picked: Map<string, Pick>; toggle: (i: FeishuItem, trail: string[]) => void; onProblem: (p: FeishuProblem) => void }) {
  const browse = useServerFn(browseFeishu);
  const spaces = useQuery({
    queryKey: ['feishu-spaces'],
    queryFn: async () => {
      const r = await browse({ data: { what: 'spaces' } });
      if (!r.ok) { onProblem(r.problem); return []; }
      return r.value.spaces;
    },
    staleTime: 60_000,
  });
  if (spaces.isLoading) return <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取你的知识库…</p>;
  if (!spaces.data?.length) return <p className="py-6 text-sm text-muted-foreground">没有读到知识库。可以改用「贴链接」或「搜标题」。</p>;
  return (
    <ul className="space-y-0.5" data-testid="feishu-spaces">
      {spaces.data.map((sp) => <Branch key={sp.id} space={sp.id} parent="" title={sp.name} trail={[sp.name]} picked={picked} toggle={toggle} onProblem={onProblem} />)}
    </ul>
  );
}

function Branch({ space, parent, title, trail, picked, toggle, onProblem }: { space: string; parent: string; title: string; trail: string[]; picked: Map<string, Pick>; toggle: (i: FeishuItem, trail: string[]) => void; onProblem: (p: FeishuProblem) => void }) {
  const browse = useServerFn(browseFeishu);
  const [open, setOpen] = useState(false);
  const kids = useQuery({
    queryKey: ['feishu-nodes', space, parent],
    enabled: open,
    staleTime: 60_000,
    queryFn: async () => {
      const r = await browse({ data: { what: 'nodes', space, parent } });
      if (!r.ok) { onProblem(r.problem); return []; }
      return r.value.items;
    },
  });
  const arrow = (
    <button type="button" aria-expanded={open} aria-label={`${open ? '收起' : '展开'} ${title}`} onClick={() => setOpen(!open)} className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted">
      <ChevronRight className={`size-3.5 transition-transform ${open ? 'rotate-90' : ''}`} />
    </button>
  );
  const list = open && (
    kids.isLoading ? <p className="py-1 pl-7 text-xs text-muted-foreground">正在读取…</p>
      : kids.data?.length ? (
        <ul className="ml-3 border-l border-border pl-2">
          {kids.data.map((it) => it.hasChild
            ? <BranchItem key={keyOf(it)} item={it} space={space} trail={trail} picked={picked} toggle={toggle} onProblem={onProblem} />
            : <ItemRow key={keyOf(it)} item={it} checked={picked.has(keyOf(it))} onToggle={() => toggle(it, trail)}><span className="w-4.5 shrink-0" /></ItemRow>)}
        </ul>
      ) : <p className="py-1 pl-7 text-xs text-muted-foreground">这里是空的</p>
  );
  return (
    <li>
      <div className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-sm font-medium hover:bg-muted">
        {arrow}
        <button type="button" className="min-w-0 flex-1 truncate text-left" onClick={() => setOpen(!open)}>{title}</button>
      </div>
      {list}
    </li>
  );
}

function BranchItem({ item, space, trail, picked, toggle, onProblem }: { item: FeishuItem; space: string; trail: string[]; picked: Map<string, Pick>; toggle: (i: FeishuItem, trail: string[]) => void; onProblem: (p: FeishuProblem) => void }) {
  const browse = useServerFn(browseFeishu);
  const [open, setOpen] = useState(false);
  const kids = useQuery({
    queryKey: ['feishu-nodes', space, item.token],
    enabled: open,
    staleTime: 60_000,
    queryFn: async () => {
      const r = await browse({ data: { what: 'nodes', space, parent: item.token } });
      if (!r.ok) { onProblem(r.problem); return []; }
      return r.value.items;
    },
  });
  const next = [...trail, item.title];
  return (
    <>
      <ItemRow item={item} checked={picked.has(keyOf(item))} onToggle={() => toggle(item, trail)}>
        <button type="button" aria-expanded={open} aria-label={`${open ? '收起' : '展开'} ${item.title}`} onClick={() => setOpen(!open)} className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted">
          <ChevronRight className={`size-3.5 transition-transform ${open ? 'rotate-90' : ''}`} />
        </button>
      </ItemRow>
      {open && (
        kids.isLoading ? <p className="py-1 pl-9 text-xs text-muted-foreground">正在读取…</p> : (
          <ul className="ml-5 border-l border-border pl-2">
            {(kids.data ?? []).map((it) => it.hasChild
              ? <BranchItem key={keyOf(it)} item={it} space={space} trail={next} picked={picked} toggle={toggle} onProblem={onProblem} />
              : <ItemRow key={keyOf(it)} item={it} checked={picked.has(keyOf(it))} onToggle={() => toggle(it, next)}><span className="w-4.5 shrink-0" /></ItemRow>)}
          </ul>
        )
      )}
    </>
  );
}
