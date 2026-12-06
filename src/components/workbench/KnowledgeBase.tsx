import { useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Building2, Check, ChevronRight, FileArchive, FileSpreadsheet, FileText, Folder, FolderOpen, Loader2, Plus, Sparkles, UserRound, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ImportButton } from '@/components/workbench/ImportButton';
import { INDEX_DIR, INDEX_NAME, UNSORTED, buildTree, relateFolder, withFolders, withPresets, type TreeNode } from '@/lib/knowledge';
import { canWriteIndex, downloadIndex, openFromInput, openFromZip, openWorkspace, writeIndex, type OpenedWorkspace, type ZipReport } from '@/lib/local-workspace';
import { ZIP_LIMITS_TEXT } from '@/lib/zip-import';
import { getMaterialRaw, moveKnowledge, settleKnowledge, setWorkspaceName, syncKnowledge } from '@/lib/workbench.functions';
import { useWorkbench, type Material } from '@/lib/workbench-store';

const BUSINESS = '我的业务'; const CLIENTS = '客户资料';
type IndexRow = { path: string; title: string; category: string };
async function saveIndex(rows: IndexRow[]) {
  if (canWriteIndex()) { await writeIndex(rows); toast.success(`索引已写进工作区的 ${INDEX_DIR}/${INDEX_NAME}`); }
  else { downloadIndex(rows); toast.info(`这次没有连着本地文件夹，索引已下载；请放进工作区的 ${INDEX_DIR} 文件夹里`); }
}
const indexRows = (files: Material[], useProposal: boolean): IndexRow[] => files.filter((f) => f.kind === 'knowledge').map((f) => ({ path: f.path, title: f.title, category: (useProposal ? f.proposed_category ?? f.category : f.category) || UNSORTED }));

// 本地工作区（放在设置页）：选一个本地文件夹，里面的文字文件按原路径一一对应进知识库。
export function WorkspaceCard() {
  const wb = useWorkbench();
  const sync = useServerFn(syncKnowledge); const rename = useServerFn(setWorkspaceName);
  const [working, setWorking] = useState('');
  const [opened, setOpened] = useState<{ skipped: number; hadIndex: boolean; writable: boolean; count: number } | null>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const zipRef = useRef<HTMLInputElement>(null);
  const [zipReport, setZipReport] = useState<(ZipReport & { name: string }) | null>(null);
  const count = wb.materials.filter((m) => m.kind === 'knowledge').length;

  const local = wb.materials.filter((m) => m.kind === 'knowledge' && m.path);
  const rootFiles = (root: string) => local.filter((m) => m.source === root);
  const load = async (ws: OpenedWorkspace) => {
    // 先看和已连接的文件夹是什么关系：里面的子文件夹不重复收；上一级则把原来那个并进来。
    const rel = relateFolder(ws.name, ws.files.map((f) => f.path), wb.kb.roots.map((root) => ({ root, paths: rootFiles(root).map((m) => m.path) })));
    if (rel.kind === 'inside') { toast.info(`「${ws.name}」已经包含在已连接的「${rel.root}」里，不用再连一次`); return; }
    if (!ws.files.length) {
      // 没有可读的文字文件也记下这个文件夹，让你看得到它连上了、为什么是 0 份。
      await rename({ data: { workspace: ws.name } }); await wb.refresh();
      setOpened({ skipped: ws.skipped, hadIndex: ws.hadIndex, writable: ws.writable, count: 0 });
      toast.error(`「${ws.name}」已连接，但里面没有读到文字文件（.md .txt .csv .json .html）`); return;
    }
    if (rel.kind === 'parent') { await rename({ data: { workspace: ws.name, merge: { root: rel.root, prefix: rel.prefix } } }); toast.info(`「${rel.root}」在「${ws.name}」里面，已合并成一个，原有的分类都保留`); }
    let added = 0; let updated = 0; let batch: OpenedWorkspace['files'] = []; let size = 0; let done = 0;
    const flush = async () => { if (!batch.length) return; const r = await sync({ data: { workspace: ws.name, files: batch } }); added += r.added; updated += r.updated; done += batch.length; setWorking(`正在对应文件 ${done}/${ws.files.length}…`); batch = []; size = 0; };
    for (const f of ws.files) { if (batch.length >= 25 || size + f.content.length > 250_000) await flush(); batch.push(f); size += f.content.length; }
    await flush();
    if (rel.kind !== 'parent') await rename({ data: { workspace: ws.name } });
    await wb.refresh();
    setOpened({ skipped: ws.skipped, hadIndex: ws.hadIndex, writable: ws.writable, count: ws.files.length });
    toast.success(`已对应 ${ws.files.length} 份文件：新增 ${added}，更新 ${updated}`);
  };
  const run = async (label: string, work: () => Promise<void>) => { if (working) return; setWorking(label); try { await work(); } catch (e) { toast.error(e instanceof Error ? e.message : '没有完成，请重试'); } finally { setWorking(''); } };
  const open = () => run('等你选择文件夹…', async () => { const ws = await openWorkspace(); if (ws) await load(ws); else dirRef.current?.click(); });
  const fromInput = (list: FileList | null) => { if (list?.length) void run('正在读取文件夹…', async () => { await load(await openFromInput(list)); if (dirRef.current) dirRef.current.value = ''; }); };

  const fromZip = (file: File | undefined) => { if (file) void run('正在解开压缩包…', async () => { setZipReport(null); try { const { ws, report } = await openFromZip(file); setZipReport({ ...report, name: file.name }); await load(ws); } finally { if (zipRef.current) zipRef.current.value = ''; } }); };

  return (
    <section className="rounded-2xl border border-border bg-card p-5" aria-label="本地工作区">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><FolderOpen className="size-5" /></span>
          <div className="min-w-0"><h2 className="font-semibold">本地文件夹</h2><p className="truncate text-sm text-muted-foreground">{wb.kb.roots.length ? `已连接 ${wb.kb.roots.length} 个 · 共 ${count} 份文件` : '还没有连接文件夹'}</p></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={!!working || !wb.userId} onClick={() => zipRef.current?.click()}><FileArchive className="size-4" />上传压缩包</Button>
          <Button disabled={!!working || !wb.userId} onClick={() => void open()}>{working ? <><Loader2 className="size-4 animate-spin" />{working}</> : wb.kb.roots.length ? '再连接一个文件夹' : '连接本地文件夹'}</Button>
        </div>
      </div>
      {wb.kb.roots.length > 0 && (
        <ul className="mt-4 divide-y divide-border rounded-xl border border-border text-sm" aria-label="已连接的文件夹">
          {wb.kb.roots.map((root) => { const files = rootFiles(root); return (
            <li key={root} className="flex items-center gap-3 px-3 py-2.5">
              <Folder className={`size-4 shrink-0 ${files.length ? 'text-primary' : 'text-muted-foreground'}`} />
              <span className="min-w-0 flex-1"><span className="block truncate font-medium">{root}</span><span className="block truncate text-xs text-muted-foreground">{files.length ? `${files.length} 份文件，例如 ${root}/${files[0]?.path}` : '没有读到文字文件'}</span></span>
              <span className="shrink-0 rounded-full bg-success-soft px-2 py-0.5 text-xs text-success">已连接</span>
            </li>
          ); })}
        </ul>
      )}
      {wb.kb.roots.length > 0 && <p className="mt-2 text-xs text-muted-foreground">想更新某个文件夹里的内容，再连接它一次就会同步。连接已连接文件夹里面的子文件夹不会重复收录；连接它的上一级会合并成一个。浏览器只告诉我们文件夹的名字，看不到它在电脑上的完整位置。</p>}
      <input ref={dirRef} type="file" multiple aria-label="选择工作区文件夹" className="hidden" {...{ webkitdirectory: '' }} onChange={(e) => fromInput(e.target.files)} />
      <input ref={zipRef} type="file" accept=".zip,application/zip" aria-label="选择压缩包" className="hidden" onChange={(e) => fromZip(e.target.files?.[0])} />
      {zipReport && (
        <div className="mt-3 rounded-xl border border-border p-3 text-sm" aria-label="压缩包导入结果">
          <p className="font-medium">「{zipReport.name}」：收了 {zipReport.total} 份文字文件{zipReport.skipped.length ? `，跳过 ${zipReport.skipped.length} 个` : ''}</p>
          {zipReport.truncated.length > 0 && <p className="mt-1 text-xs text-warning">有 {zipReport.truncated.length} 份内容太长，只收了开头：{zipReport.truncated.slice(0, 5).join('、')}{zipReport.truncated.length > 5 ? ' 等' : ''}</p>}
          {zipReport.skipped.length > 0 && (
            <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto text-xs text-muted-foreground" aria-label="跳过的文件">
              {zipReport.skipped.slice(0, 50).map((x) => <li key={x.path} className="flex gap-2"><span className="min-w-0 flex-1 truncate">{x.path}</span><span className="shrink-0">{x.reason}</span></li>)}
              {zipReport.skipped.length > 50 && <li>…还有 {zipReport.skipped.length - 50} 个</li>}
            </ul>
          )}
        </div>
      )}
      {opened && <p className="mt-3 rounded-xl bg-muted p-3 text-xs text-muted-foreground">这次读到 {opened.count} 份文字文件{opened.skipped ? `，另有 ${opened.skipped} 个文件没有读（图片、Word、PDF、表格软件文件、超过 400KB 或空文件）` : ''}。{opened.hadIndex ? '已沿用工作区里的索引。' : '工作区里还没有索引文件。'}{opened.writable ? '固化后会把索引写回这个文件夹。' : '当前窗口不能直接写本地文件，固化后索引会以下载的方式给你。'}</p>}
      <p className="mt-3 text-xs leading-relaxed text-muted-foreground">上传压缩包：{ZIP_LIMITS_TEXT}。压缩包在你的浏览器里解开，只把里面的文字保存到线索 AI 的服务器，压缩包本身不上传。</p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">只读取并保存文字，不上传文件本身，也不移动或改动本地文件；只会在你确认分类后写入一个索引文件（{INDEX_DIR}/{INDEX_NAME}）。</p>
      {count > 0 && <Button className="mt-3" size="sm" variant="outline" disabled={!!working} onClick={() => void run('正在保存索引…', () => saveIndex(indexRows(wb.materials, false)))}>保存索引到本地</Button>}
    </section>
  );
}

// 知识库这棵树：预置的一级分类在前，你填写的业务资料、客户资料和本地文件都归在里面。
export function KnowledgeTree({ onEdit, onAdd }: { onEdit: (m: Material) => void; onAdd: (kind: 'business' | 'client') => void }) {
  const wb = useWorkbench();
  const move = useServerFn(moveKnowledge); const settle = useServerFn(settleKnowledge);
  const [working, setWorking] = useState('');
  const files = wb.materials.filter((m) => m.kind === 'knowledge');
  const reviewing = files.some((f) => f.proposed_category !== null);
  const categoryOf = (m: Material) => m.kind === 'business' ? `${BUSINESS}/${m.category || '其他'}` : m.kind === 'client' ? CLIENTS : (reviewing ? m.proposed_category ?? m.category : m.category) || UNSORTED;
  const tree = withPresets(withFolders(buildTree(wb.materials, categoryOf), wb.kb.folders));
  const categories = [...new Set(files.map(categoryOf))].sort((a, b) => a.localeCompare(b, 'zh'));
  const changed = files.filter((f) => f.proposed_category !== null && f.proposed_category !== (f.category || UNSORTED)).length;
  const busy = !!working || wb.assistant.busy;
  const run = async (label: string, work: () => Promise<void>) => { if (busy) return; setWorking(label); try { await work(); } catch (e) { toast.error(e instanceof Error ? e.message : '没有完成，请重试'); } finally { setWorking(''); } };
  const accept = () => run('正在固化…', async () => { const rows = indexRows(wb.materials, true); await settle({ data: { accept: true } }); await wb.refresh(); toast.success('分类结构已固化'); await saveIndex(rows).catch(() => toast.error('结构已固化，但索引没有写进本地，可以到设置里点“保存索引到本地”')); });
  const discard = () => run('正在放弃…', async () => { await settle({ data: { accept: false } }); await wb.refresh(); });
  const moveTo = (id: string, category: string) => run('正在调整…', async () => { await move({ data: { id, category, proposal: reviewing } }); await wb.refresh(); });
  const actions = (name: string): ReactNode => name === BUSINESS
    ? <Button size="sm" variant="ghost" onClick={() => onAdd('business')}><Plus className="size-3.5" />添加</Button>
    : name === CLIENTS ? <><ImportButton variant="ghost"><FileSpreadsheet className="size-3.5" />导入表格</ImportButton><Button size="sm" variant="ghost" onClick={() => onAdd('client')}><Plus className="size-3.5" />添加</Button></> : null;

  return (
    <section className="mt-6" aria-label="知识库结构">
      {reviewing ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm text-attention-foreground" role="status">
          <span><span className="font-medium">这是 AI 提的分类方案，还没有生效。</span>{changed ? ` ${changed} 份文件的位置会变。` : ''}不合适的，在右边继续说，或点文件旁的“移到”。</span>
          <span className="flex gap-2"><Button size="sm" disabled={busy} onClick={() => void accept()}><Check className="size-3.5" />就这么定</Button><Button size="sm" variant="outline" className="bg-card" disabled={busy} onClick={() => void discard()}><X className="size-3.5" />不采用</Button></span>
        </div>
      ) : files.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>{wb.kb.fixedAt ? `分类于 ${wb.kb.fixedAt.slice(0, 10)} 固化` : `${files.length} 份本地文件还没有整理过分类`}</span>
          <Button size="sm" variant={wb.kb.fixedAt ? 'outline' : 'default'} disabled={busy} onClick={() => void wb.ask('knowledge', '请把全部文件整理成多层分类，优先放进预置分类。')}>{wb.assistant.busy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}{wb.kb.fixedAt ? '让 AI 重新整理' : '让 AI 整理一遍'}</Button>
        </div>
      )}
      <datalist id="kb-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
      <div className="space-y-2">
        {tree.children.map((n) => <Branch key={n.path} node={n} depth={0} reviewing={reviewing} disabled={busy || wb.demoMode} actions={actions} onMove={moveTo} onEdit={onEdit} />)}
      </div>
    </section>
  );
}

function Branch({ node, depth, reviewing, disabled, actions, onMove, onEdit }: { node: TreeNode<Material>; depth: number; reviewing: boolean; disabled: boolean; actions: (name: string) => ReactNode; onMove: (id: string, category: string) => void; onEdit: (m: Material) => void }) {
  // 有内容的分类默认展开；你自己点过开合后以你的为准。
  const [toggled, setOpen] = useState<boolean | null>(null);
  const open = toggled ?? (depth > 0 || node.count > 0 || node.children.length > 0);
  const top = depth === 0;
  return (
    <div className={top ? 'rounded-2xl border border-border bg-card p-2' : 'pl-4'}>
      <div className="flex items-center gap-1">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-sm hover:bg-muted">
          <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} /><Folder className={`size-4 shrink-0 ${node.count ? 'text-primary' : 'text-muted-foreground'}`} />
          <span className={`min-w-0 truncate ${top ? 'font-semibold' : 'font-medium'} ${node.count ? '' : 'text-muted-foreground'}`}>{node.name}</span><span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground">{node.count}</span>
        </button>
        {top && actions(node.name)}
      </div>
      {open && <>
        {node.children.map((c) => <Branch key={c.path} node={c} depth={depth + 1} reviewing={reviewing} disabled={disabled} actions={actions} onMove={onMove} onEdit={onEdit} />)}
        <ul className="pl-6">{node.items.map((f) => f.kind === 'knowledge' ? <FileRow key={f.id} file={f} reviewing={reviewing} disabled={disabled} onMove={onMove} /> : <MaterialRow key={f.id} m={f} onEdit={() => onEdit(f)} />)}</ul>
        {top && !node.count && <p className="px-8 pb-1 text-xs text-muted-foreground">{node.name === BUSINESS ? '先写三条：卖什么、客户付费前常问什么、一个真实案例。' : node.name === CLIENTS ? '导入你收集的诊断表，或手动添加一位。' : '还没有资料归到这里。'}</p>}
      </>}
    </div>
  );
}

function FileRow({ file, reviewing, disabled, onMove }: { file: Material; reviewing: boolean; disabled: boolean; onMove: (id: string, category: string) => void }) {
  const wb = useWorkbench();
  const [moving, setMoving] = useState(false);
  const [target, setTarget] = useState('');
  const was = file.category || UNSORTED;
  const moved = reviewing && file.proposed_category !== null && file.proposed_category !== was;
  return (
    <li className={`rounded-lg px-1.5 py-1 text-sm hover:bg-muted ${moved ? 'ring-1 ring-attention/60' : ''}`}>
      <div className="flex items-start gap-1.5">
        <FileText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate">{wb.mask(file.title)}</p>
          <p className="truncate text-xs text-muted-foreground">{file.path || file.source}{moved ? ` · 原来在「${was}」` : ''}</p>
        </div>
        {!moving && <span className="flex shrink-0 gap-2 text-xs text-muted-foreground"><button type="button" disabled={disabled} className="hover:text-primary" onClick={() => { setTarget(''); setMoving(true); }}>移到</button>{!reviewing && <button type="button" disabled={disabled} className="hover:text-destructive" onClick={() => { if (window.confirm(`把「${file.title}」从知识库移除？本地文件不受影响。`)) void wb.removeMaterial(file.id); }}>移除</button>}</span>}
      </div>
      {moving && (
        <form className="mt-1.5 flex gap-2 pl-5" onSubmit={(e) => { e.preventDefault(); if (target.trim()) { onMove(file.id, target); setMoving(false); } }}>
          <input list="kb-categories" autoFocus aria-label={`把 ${file.title} 移到哪个分类`} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="选已有分类，或输入新的，如 客户资料/大健康" className="min-w-0 flex-1 rounded border border-input bg-card px-2 py-1 text-xs" />
          <Button type="submit" size="sm" variant="outline" disabled={disabled || !target.trim()}>确定</Button><Button type="button" size="sm" variant="ghost" onClick={() => setMoving(false)}>取消</Button>
        </form>
      )}
    </li>
  );
}

// 你亲手填写的业务资料或一位客户。
function MaterialRow({ m, onEdit }: { m: Material; onEdit: () => void }) {
  const wb = useWorkbench();
  const navigate = useNavigate();
  const fetchRaw = useServerFn(getMaterialRaw);
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState<Record<string, string> | null | undefined>(undefined);
  const client = m.kind === 'client';
  const name = client && wb.demoMode ? m.alias || '客户' : m.title;
  const loadRaw = async () => { try { setRaw((await fetchRaw({ data: { id: m.id } })).raw); } catch { toast.error('没有读到原始回答'); } };
  return (
    <li className="rounded-lg px-1.5 py-1 text-sm hover:bg-muted">
      <div className="flex items-center gap-1.5">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
          {client ? <UserRound className="size-3.5 shrink-0 text-primary" /> : <Building2 className="size-3.5 shrink-0 text-primary" />}
          <span className="min-w-0 truncate">{name}</span>{client && m.alias && !wb.demoMode && <span className="shrink-0 text-xs text-muted-foreground">{m.alias}</span>}
        </button>
        <span className="flex shrink-0 gap-2 text-xs text-muted-foreground">
          {client && <button type="button" className="hover:text-primary" onClick={() => { wb.setComposer(`给「${m.title}」这位客户`); void navigate({ to: '/' }); }}>为他做一件事</button>}
          <button type="button" disabled={wb.demoMode} className="hover:text-primary disabled:opacity-40" onClick={onEdit}>修改</button>
        </span>
      </div>
      {open && (
        <div className="mt-1.5 rounded-lg bg-background p-3">
          <p className="whitespace-pre-wrap leading-relaxed">{wb.mask(m.content)}</p>
          <div className="mt-3 flex flex-wrap gap-3 text-xs">
            {client && raw === undefined && !wb.demoMode && <button className="text-primary" onClick={() => void loadRaw()}>查看导入时的原始回答</button>}
            <button className="text-muted-foreground hover:text-destructive" onClick={async () => { if (window.confirm(`删除「${name}」？已做出的成果不会被删除。`)) { if (await wb.removeMaterial(m.id)) toast.success('已删除'); } }}>删除这份资料</button>
          </div>
          {raw === null && <p className="mt-2 text-xs text-muted-foreground">这份资料是手动填写的，没有导入时的原始回答。</p>}
          {raw && <dl className="mt-3 space-y-2 rounded-lg bg-muted p-3 text-xs">{Object.entries(raw).map(([k, v]) => <div key={k}><dt className="text-muted-foreground">{k}</dt><dd className="whitespace-pre-wrap">{v}</dd></div>)}</dl>}
        </div>
      )}
    </li>
  );
}
