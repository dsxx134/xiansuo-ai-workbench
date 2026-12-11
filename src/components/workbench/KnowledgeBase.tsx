import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ConfirmDelete } from './ConfirmDelete';
import { DocArea } from './DocArea';
import { KnowledgeToolbar, KnowledgeTrash } from './KnowledgeActions';
import { KnowledgeConflicts } from './KnowledgeConflicts';
import { LargeFileSplitDialog, type SplitInitialFile } from './LargeFileSplitDialog';
import { AiRenameDialog } from './AiRenameDialog';
import { detectAmbiguousTitleReason, isTaskOutputMaterial } from '@/lib/kb-naming';
import { PROTECTED_ROOT_FOLDERS } from '@/lib/kb-rename';
import { renameKnowledgeFileFn, renameKnowledgeFolderFn } from '@/lib/kb-rename.functions';
import { cleanEmptyFoldersFn } from '@/lib/workbench-audit.functions';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { getMaterialText, saveMaterialText } from '@/lib/workbench.functions';
import { isConflictError } from '@/lib/workspace-sync';
import { Link, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useQuery } from '@tanstack/react-query';
import { askDuplicates } from '@/lib/duplicate-ask';
import { findKnowledgeDuplicates } from '@/lib/knowledge-dedupe.functions';
import { Building2, Check, ChevronRight, Copy, ExternalLink, FileArchive, FilePlus2, FileSpreadsheet, FileText, Folder, FolderOpen, Loader2, Pencil, Plus, Scissors, Sparkles, Trash2, Upload, UserRound, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ImportButton } from '@/components/workbench/ImportButton';
import { INDEX_DIR, INDEX_NAME, KNOWLEDGE_ACCEPT, MAX_FILES, PRESET_CATEGORIES, UNSORTED, buildTree, isImageFileName, relateFolder, withFolders, withPresets, type TreeNode } from '@/lib/knowledge';
import { canUseDirectoryPicker, canWriteIndex, isEmbeddedFrame, openFromFiles, openFromInput, openFromZip, openWorkspace, writeIndex, type OpenedWorkspace, type ZipReport } from '@/lib/local-workspace';
import { ZIP_LIMITS_TEXT } from '@/lib/zip-import';
import { getMaterialRaw, moveKnowledge, settleKnowledge, setWorkspaceName, syncKnowledge } from '@/lib/workbench.functions';
import { getBackupStatusFn, restoreFromMirrorFn } from '@/lib/kb-backup.functions';
import { useAuth } from '@/lib/auth-context';
import { useWorkbench, type Material } from '@/lib/workbench-store';
import { useKnowledgeIntake } from '@/hooks/use-knowledge-intake';
import { connectorBySource, externalSourceLabel } from '@/lib/connectors/connector';

const BUSINESS = '我的业务'; const CLIENTS = '客户资料';
type IndexRow = { path: string; title: string; category: string };
// 索引只写回已授权的本地文件夹；写不了就不写，不再塞给人一个下载文件（分类本身已经存在账号里）。
async function saveIndex(rows: IndexRow[]) {
  if (!canWriteIndex()) return;
  await writeIndex(rows); toast.success(`索引已写进工作区的 ${INDEX_DIR}/${INDEX_NAME}`);
}
const indexRows = (files: Material[], useProposal: boolean): IndexRow[] => files.filter((f) => f.kind === 'knowledge').map((f) => ({ path: f.path, title: f.title, category: (useProposal ? f.proposed_category ?? f.category : f.category) || UNSORTED }));

// 本地工作区（放在知识库页）：选一个本地文件夹，里面的文字文件按原路径一一对应进知识库。
export function WorkspaceCard() {
  const wb = useWorkbench();
  const intake = useKnowledgeIntake();
  const sync = useServerFn(syncKnowledge); const rename = useServerFn(setWorkspaceName);
  const [working, setWorking] = useState('');
  const [opened, setOpened] = useState<{ skipped: number; hadIndex: boolean; writable: boolean; count: number; capped?: string; overCapPaths?: string[] } | null>(null);
  const [pickerFallback, setPickerFallback] = useState('');
  const dirRef = useRef<HTMLInputElement>(null);
  const filesRef = useRef<HTMLInputElement>(null);
  const zipRef = useRef<HTMLInputElement>(null);
  const [zipReport, setZipReport] = useState<(ZipReport & { name: string }) | null>(null);
  const [embeddedUrl, setEmbeddedUrl] = useState('');
  useEffect(() => { if (isEmbeddedFrame()) setEmbeddedUrl(window.location.href); }, []);
  const count = wb.materials.filter((m) => m.kind === 'knowledge').length;
  const bindDirInput = (el: HTMLInputElement | null) => {
    dirRef.current = el;
    if (el) { (el as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true; el.setAttribute('directory', ''); }
  };

  const local = wb.materials.filter((m) => m.kind === 'knowledge' && m.path);
  const rootFiles = (root: string) => local.filter((m) => m.source === root);
  const load = async (ws: OpenedWorkspace) => {
    setPickerFallback('');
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
    for (const f of ws.files) { if (batch.length >= 100 || size + f.content.length > 350_000) await flush(); batch.push(f); size += f.content.length; }
    await flush();
    if (rel.kind !== 'parent') await rename({ data: { workspace: ws.name } });
    await intake.commitIntake();
    setOpened({ skipped: ws.skipped, hadIndex: ws.hadIndex, writable: ws.writable, count: ws.files.length, ...(ws.capped ? { capped: ws.capped } : {}), ...(ws.overCapPaths?.length ? { overCapPaths: ws.overCapPaths } : {}) });
    toast.success(`已对应 ${ws.files.length} 份文件：新增 ${added}，更新 ${updated}`);
  };
  const run = async (label: string, work: () => Promise<void>) => { if (working) return; setWorking(label); try { await work(); } catch (e) { toast.error(e instanceof Error ? e.message : '没有完成，请重试'); } finally { setWorking(''); } };
  const open = () => {
    if (working) return;
    setPickerFallback('');
    // 跨站内嵌预览或不支持目录读写接口时，必须在点击回调里同步触发 input，否则浏览器会因丢失点击手势拦截弹窗。
    if (!canUseDirectoryPicker()) { dirRef.current?.click(); return; }
    void run('等你选择文件夹…', async () => {
      const res = await openWorkspace((label) => setWorking(label));
      if (res.kind === 'ok') { await load(res.ws); return; }
      if (res.kind === 'fallback') { setPickerFallback(res.reason); toast.error(res.reason); }
    });
  };
  const fromInput = (files: File[]) => {
    if (!files.length) { toast.info('这个文件夹里没有可读的文件'); return; }
    void run('正在读取文件夹…', async () => { await load(await openFromInput(files, (label) => setWorking(label))); });
  };
  const fromFiles = (files: File[]) => {
    if (!files.length) return;
    void run('正在读取文件…', async () => {
      const imgs = files.filter((f) => isImageFileName(f.name) || f.type.startsWith('image/'));
      const docs = files.filter((f) => !imgs.includes(f));
      if (docs.length) {
        const ws = await openFromFiles(docs, (label) => setWorking(label));
        if (ws.files.length) await load(ws);
        else if (!imgs.length) toast.error('这些文件没有读出可存入的文字，请确认格式（支持 HTML/PDF/PPTX/DOCX/XLSX/MD/TXT）');
        if (ws.overCapPaths?.length) {
          toast.info(`提示：${ws.overCapPaths.slice(0, 3).join('、')} 等文件超过 4 万字，暂仅存入开头 4 万字；如需整份切分请在知识库用大文件拆分`, { duration: 6000 });
        }
      }
      for (let i = 0; i < imgs.length; i += 1) {
        setWorking(`正在识别图片 ${i + 1}/${imgs.length}…`);
        await wb.addFile(imgs[i]!);
      }
    });
  };

  const fromZip = (file: File | undefined) => { if (file) void run('正在解开压缩包…', async () => { setZipReport(null); const { ws, report } = await openFromZip(file, (label) => setWorking(label)); setZipReport({ ...report, name: file.name }); await load(ws); }); };

  return (
    <section className="rounded-2xl border border-border bg-card p-5" aria-label="本地工作区">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><FolderOpen className="size-5" /></span>
          <div className="min-w-0"><h2 className="font-semibold">本地文件夹</h2><p className="truncate text-sm text-muted-foreground">{wb.kb.roots.length ? `已连接 ${wb.kb.roots.length} 个 · 共 ${count} 份文件` : '还没有连接文件夹'}</p></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={!!working} onClick={() => (wb.userId ? zipRef.current?.click() : wb.askLogin('登录后才能上传资料'))}><FileArchive className="size-4" />上传压缩包</Button>
          <Button variant="outline" disabled={!!working} onClick={() => (wb.userId ? filesRef.current?.click() : wb.askLogin('登录后才能上传资料'))}><Upload className="size-4" />上传多个文件</Button>
          <Button disabled={!!working} onClick={() => (wb.userId ? open() : wb.askLogin('登录后才能连接本地文件夹'))}>{working ? <><Loader2 className="size-4 animate-spin" />{working}</> : wb.kb.roots.length ? '再连接一个文件夹' : '连接本地文件夹'}</Button>
        </div>
      </div>
      {embeddedUrl && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/70 px-3 py-2 text-xs text-muted-foreground">
          <span>当前在内嵌预览窗口：可直接选文件夹读取、批量上传文件或上传压缩包；若浏览器限制选文件夹或需自动写回本地索引，请在新标签页打开。</span>
          <a href={embeddedUrl} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"><ExternalLink className="size-3" />在新标签页打开</a>
        </div>
      )}
      {pickerFallback && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-attention/50 bg-attention-soft px-3 py-2 text-xs text-attention-foreground" role="alert">
          <span>{pickerFallback}</span>
          <Button type="button" size="sm" variant="outline" className="bg-card" disabled={!!working} onClick={() => dirRef.current?.click()}>改用普通方式选择文件夹</Button>
        </div>
      )}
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
      <input ref={bindDirInput} type="file" multiple aria-label="选择工作区文件夹" className="sr-only" {...{ webkitdirectory: '' }} onChange={(e) => { const list = Array.from(e.target.files ?? []); e.currentTarget.value = ''; fromInput(list); }} />
      <input ref={filesRef} type="file" multiple accept={KNOWLEDGE_ACCEPT} aria-label="选择多个文档或图片" className="sr-only" onChange={(e) => { const list = Array.from(e.target.files ?? []); e.currentTarget.value = ''; fromFiles(list); }} />
      <input ref={zipRef} type="file" accept=".zip,application/zip" aria-label="选择压缩包" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ''; fromZip(f); }} />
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
      {opened && <p className="mt-3 rounded-xl bg-muted p-3 text-xs text-muted-foreground">这次读到 {opened.count} 份文档{opened.skipped ? `，另有 ${opened.skipped} 个文件跳过（图片请在「上传多个文件」单选、旧版 .doc/.ppt/.xls 请先另存为新版、超过 20 MB 或空白文件）` : ''}。{opened.capped ? `${opened.capped}。` : ''}{opened.overCapPaths?.length ? `有 ${opened.overCapPaths.length} 份超过 4 万字，已暂时收了开头。` : ''}{opened.hadIndex ? '已沿用工作区里的索引。' : '工作区里还没有索引文件。'}{opened.writable ? '固化后会把索引写回这个文件夹。' : '分类会保存在你的账号里，不需要另外保存文件。'}</p>}
      <p className="mt-3 text-xs leading-relaxed text-muted-foreground">支持格式：HTML、PDF、PPTX、DOCX、XLSX、MD、TXT、CSV、JSON，以及产品海报等 PNG/JPG/WebP 图片。本地文件夹最多 {MAX_FILES} 份，单份不超过 20 MB。上传压缩包：{ZIP_LIMITS_TEXT}。</p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">只读取并保存文字，不上传文件本身，也不移动或改动本地文件；接入的是可写的本地文件夹时，确认分类后只会往里写一个索引文件（{INDEX_DIR}/{INDEX_NAME}）。</p>
      {count > 0 && canWriteIndex() && <Button className="mt-3" size="sm" variant="outline" disabled={!!working} onClick={() => void run('正在保存索引…', () => saveIndex(indexRows(wb.materials, false)))}>保存索引到本地</Button>}
    </section>
  );
}

// 知识库这棵树：预置的一级分类在前，你填写的业务资料、客户资料和本地文件都归在里面。
// 多选删除知识库文件：进入“选择”后每份文件前出现勾选框。
const PickFiles = createContext<{ on: boolean; picked: Set<string>; toggle: (id: string) => void }>({ on: false, picked: new Set(), toggle: () => undefined });
const subtreeFiles = (n: TreeNode<Material>): Material[] => [...n.items.filter((f) => f.kind === 'knowledge'), ...n.children.flatMap(subtreeFiles)];

export function KnowledgeTree({ onEdit, onAdd }: { onEdit: (m: Material) => void; onAdd: (kind: 'business' | 'client') => void }) {
  const wb = useWorkbench();
  const intake = useKnowledgeIntake();
  const { mode } = useAuth();
  const move = useServerFn(moveKnowledge); const settle = useServerFn(settleKnowledge);
  const fetchBackupStatus = useServerFn(getBackupStatusFn); const restoreMirror = useServerFn(restoreFromMirrorFn);
  const [working, setWorking] = useState('');
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [openTrash, setOpenTrash] = useState(false);
  const [prefillCategory, setPrefillCategory] = useState<string | null>(null);
  const [splitFile, setSplitFile] = useState<SplitInitialFile | null>(null);
  const [renameFolderScope, setRenameFolderScope] = useState<string | null>(null);
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const files = wb.materials.filter((m) => m.kind === 'knowledge');
  const reviewing = files.some((f) => f.proposed_category !== null);
  const categoryOf = (m: Material) => m.kind === 'business' ? `${BUSINESS}/${m.category || '其他'}` : m.kind === 'client' ? CLIENTS : (reviewing ? m.proposed_category ?? m.category : m.category) || UNSORTED;
  const tree = withPresets(withFolders(buildTree(wb.materials, categoryOf), wb.kb.folders));
  const categories = [...new Set(files.map(categoryOf))].sort((a, b) => a.localeCompare(b, 'zh'));
  const changed = files.filter((f) => f.proposed_category !== null && f.proposed_category !== (f.category || UNSORTED)).length;
  const findDups = useServerFn(findKnowledgeDuplicates);
  // 知识库里的文件一有增减或改动就重新查一遍重复。
  const dups = useQuery({ queryKey: ['kb-duplicates', wb.userId, files.length, files.reduce((m, f) => (f.updated_at > m ? f.updated_at : m), '')], queryFn: () => findDups({ data: {} }), enabled: !!wb.userId && files.length > 1, staleTime: 60_000 });
  const backupStatus = useQuery({ queryKey: ['kb-backup-status', wb.userId, wb.materials.length], queryFn: () => fetchBackupStatus(), enabled: mode === 'local' && !!wb.userId && files.length === 0 && !wb.demoMode, staleTime: 15_000 });
  const busy = !!working || wb.assistant.busy;
  const run = async (label: string, work: () => Promise<void>) => { if (busy) return; setWorking(label); try { await work(); } catch (e) { toast.error(e instanceof Error ? e.message : '没有完成，请重试'); } finally { setWorking(''); } };
  const restoreFromBackup = () => run('正在从仓外备份找回…', async () => {
    const res = await restoreMirror({ data: { strategy: 'skip_existing' } });
    await intake.commitIntake();
    toast.success(res.added > 0 ? `已从仓外备份找回 ${res.added} 份资料` : '知识库已经是最新的');
  });
  const accept = () => run('正在固化…', async () => { const rows = indexRows(wb.materials, true); await settle({ data: { accept: true } }); await intake.commitIntake(); toast.success('分类结构已固化'); await saveIndex(rows).catch(() => { /* 本地写不进去不打扰：分类已存在账号里 */ }); });
  const discard = () => run('正在放弃…', async () => { await settle({ data: { accept: false } }); await intake.commitIntake(); });
  const moveTo = (id: string, category: string) => run('正在调整…', async () => { await move({ data: { id, category, proposal: reviewing } }); await intake.commitIntake(); });
  const actions = (name: string): ReactNode => name === BUSINESS
    ? <Button size="sm" variant="ghost" onClick={() => onAdd('business')}><Plus className="size-3.5" />添加</Button>
    : name === CLIENTS ? <><ImportButton variant="ghost"><FileSpreadsheet className="size-3.5" />导入表格</ImportButton><Button size="sm" variant="ghost" onClick={() => onAdd('client')}><Plus className="size-3.5" />添加</Button></> : null;

  return (
    <section className="mt-6" aria-label="知识库结构">
      {!wb.demoMode && <KnowledgeToolbar disabled={busy} openTrash={openTrash} onToggleTrash={() => setOpenTrash((v) => !v)} prefillCategory={prefillCategory} onPrefillConsumed={() => setPrefillCategory(null)} />}
      {openTrash && !wb.demoMode && <KnowledgeTrash items={wb.trashedMaterials} disabled={busy} />}
      {reviewing ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm text-attention-foreground" role="status">
          <span><span className="font-medium">这是 AI 提的分类方案，还没有生效。</span>{changed ? ` ${changed} 份文件的位置会变。` : ''}不合适的，点文件旁的“移到”自己改。</span>
          <span className="flex gap-2"><Button size="sm" disabled={busy} onClick={() => void accept()}><Check className="size-3.5" />就这么定</Button><Button size="sm" variant="outline" className="bg-card" disabled={busy} onClick={() => void discard()}><X className="size-3.5" />不采用</Button></span>
        </div>
      ) : files.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>{wb.kb.fixedAt ? `分类于 ${wb.kb.fixedAt.slice(0, 10)} 固化` : `${files.length} 份本地文件还没有整理过分类`}</span>
          <Button size="sm" variant={wb.kb.fixedAt ? 'outline' : 'default'} disabled={busy} onClick={() => void wb.ask('knowledge', '请把全部文件整理成多层分类，优先放进预置分类。')}>{wb.assistant.busy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}{wb.kb.fixedAt ? '让 AI 重新整理' : '让 AI 整理一遍'}</Button>
        </div>
      )}
      {files.length === 0 && !wb.demoMode && backupStatus.data?.isLocal && backupStatus.data.mirrorDiskCount > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-primary/30 bg-primary-soft/50 p-4 text-sm" role="status" data-testid="mirror-restore-banner">
          <div className="min-w-0 flex-1">
            <p className="font-medium text-foreground">在电脑仓外备份里找到 {backupStatus.data.mirrorDiskCount} 份历史资料</p>
            <p className="mt-0.5 text-xs text-muted-foreground">哪怕代码仓库刚重新拉取或清空过库，也能一键去重找回（不改动原本素材文件夹）。</p>
          </div>
          <Button size="sm" disabled={busy} onClick={() => void restoreFromBackup()}>一键找回全部资料</Button>
        </div>
      )}
      <KnowledgeConflicts />
      {!!dups.data?.length && !wb.demoMode && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft p-4 text-sm text-attention-foreground" role="status" data-testid="duplicate-banner">
          <span><span className="font-medium">发现 {dups.data.length} 组重复的资料。</span>每组已经帮你挑了建议留下的那份，你看一眼再定。</span>
          <Button size="sm" disabled={busy} onClick={() => void askDuplicates(dups.data ?? []).then(() => dups.refetch())}><Copy className="size-3.5" />看看留哪个</Button>
        </div>
      )}
      <datalist id="kb-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
      {files.length > 0 && !reviewing && !wb.demoMode && <div className="mb-2 flex items-center justify-end gap-2 text-xs">
        {picking ? <>
          <ConfirmDelete title={`把这 ${picked.size} 份文件移入回收站？`} action="移入回收站" trigger={<Button size="sm" variant="destructive" disabled={!picked.size || busy}><Trash2 className="size-3.5" />移入回收站（{picked.size}）</Button>}
            onConfirm={async () => { const n = picked.size; const ok = await wb.removeMaterials([...picked]); if (ok) { setPicked(new Set()); setPicking(false); toast.success(`已移入回收站（${n} 份），可随时恢复`); } return ok; }}>
            <p>会移入知识库回收站，随时可以恢复或彻底清空。</p><p>会保留：你电脑上的原文件、用过这些文件的任务和成果。</p>
          </ConfirmDelete>
          <Button size="sm" variant="ghost" onClick={() => { setPicking(false); setPicked(new Set()); }}>取消</Button>
        </> : <Button size="sm" variant="ghost" onClick={() => setPicking(true)}>选择文件</Button>}
      </div>}
      <PickFiles.Provider value={{ on: picking, picked, toggle }}>
      <div className="space-y-2">
        {tree.children.map((n) => <Branch key={n.path} node={n} depth={0} reviewing={reviewing} disabled={busy || wb.demoMode} actions={actions} onMove={moveTo} onEdit={onEdit} onCreateFile={(cat) => { setPrefillCategory(cat); window.scrollTo({ top: 0, behavior: 'smooth' }); }} onSplitFile={setSplitFile} onAiRenameFolder={setRenameFolderScope} />)}
      </div>
      </PickFiles.Provider>
      {splitFile && (
        <LargeFileSplitDialog
          open
          onOpenChange={(o) => { if (!o) setSplitFile(null); }}
          initialFile={splitFile}
        />
      )}
      {renameFolderScope !== null && (
        <AiRenameDialog
          open
          folder={renameFolderScope}
          onOpenChange={(o) => { if (!o) setRenameFolderScope(null); }}
          onApplied={() => saveIndex(indexRows(wb.materials, false)).catch(() => undefined)}
        />
      )}
    </section>
  );
}

function Branch({ node, depth, reviewing, disabled, actions, onMove, onEdit, onCreateFile, onSplitFile, onAiRenameFolder }: { node: TreeNode<Material>; depth: number; reviewing: boolean; disabled: boolean; actions: (name: string) => ReactNode; onMove: (id: string, category: string) => void; onEdit: (m: Material) => void; onCreateFile: (category: string) => void; onSplitFile: (f: SplitInitialFile) => void; onAiRenameFolder: (folder: string) => void }) {
  // 有内容的分类默认展开；你自己点过开合后以你的为准。
  const [toggled, setOpen] = useState<boolean | null>(null);
  const [shown, setShown] = useState(100);
  const open = toggled ?? (depth > 0 || node.count > 0 || node.children.length > 0);
  const top = depth === 0;
  const wb = useWorkbench();
  const intake = useKnowledgeIntake();
  const renameFolderFn = useServerFn(renameKnowledgeFolderFn);
  const cleanEmptyFn = useServerFn(cleanEmptyFoldersFn);
  const [renamingFolder, setRenamingFolder] = useState(false);
  const [folderDraft, setFolderDraft] = useState(node.path);
  const [savingFolder, setSavingFolder] = useState(false);
  const [cleaningEmpty, setCleaningEmpty] = useState(false);
  const [folderConflict, setFolderConflict] = useState<{ targetPath: string; existingCount: number } | null>(null);

  const inside = subtreeFiles(node);
  const own = (c: string) => c === node.path || c.startsWith(`${node.path}/`);
  const isProtected = PROTECTED_ROOT_FOLDERS.has(node.path) || node.path.startsWith(`${BUSINESS}/`);
  const isPresetRoot = (PRESET_CATEGORIES as readonly string[]).includes(node.path);
  const isEmptyRemovableFolder =
    !reviewing &&
    !disabled &&
    !isProtected &&
    !isPresetRoot &&
    node.count === 0 &&
    node.children.length === 0 &&
    wb.kb.folders.includes(node.path);
  const deletable = !reviewing && !disabled && !isProtected && !isEmptyRemovableFolder && (inside.length > 0 || wb.kb.folders.some(own));
  const canAddKnowledgeFile = !disabled && !isProtected && node.path !== CLIENTS;

  const removeEmptyFolder = async () => {
    if (cleaningEmpty) return;
    setCleaningEmpty(true);
    try {
      const res = await cleanEmptyFn({ data: { paths: [node.path] } });
      await wb.refresh();
      toast.success(res.removed.length ? `已清理空文件夹「${node.path}」` : '这个目录已经不是空目录，未做改动');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '清理空文件夹失败');
    } finally {
      setCleaningEmpty(false);
    }
  };

  const submitFolderRename = async (allowMerge = false) => {
    const nextPath = folderDraft.trim();
    if (!nextPath || nextPath === node.path) {
      setRenamingFolder(false);
      setFolderConflict(null);
      return;
    }
    setSavingFolder(true);
    try {
      const res = await renameFolderFn({ data: { oldPath: node.path, newPath: nextPath, allowMerge } });
      if (!res.ok && res.conflict) {
        setFolderConflict({ targetPath: res.targetPath, existingCount: res.existingCount });
        return;
      }
      if (res.ok) {
        await intake.commitIntake();
        await saveIndex(indexRows(wb.materials, false)).catch(() => undefined);
        toast.success(`文件夹已改名为「${res.newPath}」`);
        setRenamingFolder(false);
        setFolderConflict(null);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '文件夹改名失败');
    } finally {
      setSavingFolder(false);
    }
  };

  return (
    <div className={top ? 'rounded-2xl border border-border bg-card p-2' : 'pl-4'}>
      <div className="flex items-center gap-1">
        {renamingFolder ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5"
            onSubmit={(e) => { e.preventDefault(); void submitFolderRename(false); }}
          >
            <Folder className="size-4 shrink-0 text-primary" />
            <Input
              autoFocus
              value={folderDraft}
              maxLength={130}
              disabled={savingFolder}
              aria-label={`重命名文件夹 ${node.path}`}
              onChange={(e) => { setFolderDraft(e.target.value); setFolderConflict(null); }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setRenamingFolder(false);
                  setFolderConflict(null);
                }
              }}
              className="h-7 min-w-36 flex-1 text-xs"
            />
            <Button type="submit" size="sm" variant="outline" className="h-7 text-xs" disabled={savingFolder || !folderDraft.trim()}>
              {savingFolder ? '保存中…' : '确定'}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={savingFolder} onClick={() => { setRenamingFolder(false); setFolderConflict(null); }}>
              取消
            </Button>
          </form>
        ) : (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-sm hover:bg-muted">
            <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} /><Folder className={`size-4 shrink-0 ${node.count ? 'text-primary' : 'text-muted-foreground'}`} />
            <span className={`min-w-0 truncate ${top ? 'font-semibold' : 'font-medium'} ${node.count ? '' : 'text-muted-foreground'}`}>{node.name}</span><span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground">{node.count}</span>
            {isEmptyRemovableFolder && (
              <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-200">
                空目录
              </span>
            )}
          </button>
        )}
        {top && actions(node.name)}
        {isEmptyRemovableFolder && !renamingFolder && (
          <button
            type="button"
            disabled={cleaningEmpty}
            data-testid={`clean-empty-folder-${node.path}`}
            onClick={() => void removeEmptyFolder()}
            className="shrink-0 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-200"
          >
            {cleaningEmpty ? '清理中…' : '清理空目录'}
          </button>
        )}
        {!reviewing && !disabled && inside.length > 0 && !isProtected && (
          <button type="button" title={`让 AI 给「${node.path}」里的资料起名`} aria-label={`AI 命名 ${node.path}`} onClick={() => onAiRenameFolder(node.path)} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><Sparkles className="size-3.5" /></button>
        )}
        {!reviewing && !disabled && !isProtected && !renamingFolder && (
          <button type="button" title={`重命名文件夹「${node.path}」`} aria-label={`重命名文件夹「${node.path}」`} onClick={() => { setFolderDraft(node.path); setFolderConflict(null); setRenamingFolder(true); }} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><Pencil className="size-3.5" /></button>
        )}
        {canAddKnowledgeFile && (
          <button type="button" title={`在「${node.path}」下新建文件`} aria-label={`在「${node.path}」下新建文件`} onClick={() => onCreateFile(node.path === UNSORTED ? '' : node.path)} className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-primary"><FilePlus2 className="size-3.5" /></button>
        )}
        {deletable && <ConfirmDelete title={`删除分类「${node.path}」？`} action="移入回收站" trigger={<button type="button" title="删除这个分类" aria-label={`删除分类「${node.path}」`} className="shrink-0 rounded-md p-1 text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button>}
          onConfirm={async () => { const ok = node.path === UNSORTED ? await wb.removeMaterials(inside.map((f) => f.id)) : await wb.removeCategory(node.path); if (ok) toast.success('已移入回收站，可随时恢复'); return ok; }}>
          <p>这个分类{node.children.length ? '和它下面各层' : ''}里的 {inside.length} 份知识库文件会移入回收站，可随时恢复。</p>
          <p>会保留：你电脑上的原文件、用过这些文件的任务和成果。</p>
        </ConfirmDelete>}
      </div>
      {folderConflict && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-attention/50 bg-attention-soft p-2.5 text-xs text-attention-foreground" role="status">
          <span>目标文件夹「{folderConflict.targetPath}」已存在（含 {folderConflict.existingCount} 项），要合并到一起还是换个名字？</span>
          <span className="flex gap-2">
            <Button type="button" size="sm" disabled={savingFolder} onClick={() => void submitFolderRename(true)}>合并到目标文件夹</Button>
            <Button type="button" size="sm" variant="outline" className="bg-card" disabled={savingFolder} onClick={() => setFolderConflict(null)}>换个名字</Button>
          </span>
        </div>
      )}
      {open && <>
        {node.children.map((c) => <Branch key={c.path} node={c} depth={depth + 1} reviewing={reviewing} disabled={disabled} actions={actions} onMove={onMove} onEdit={onEdit} onCreateFile={onCreateFile} onSplitFile={onSplitFile} onAiRenameFolder={onAiRenameFolder} />)}
        <ul className="pl-6">{node.items.slice(0, shown).map((f) => f.kind === 'knowledge' ? <FileRow key={f.id} file={f} reviewing={reviewing} disabled={disabled} onMove={onMove} onSplitFile={onSplitFile} /> : <MaterialRow key={f.id} m={f} onEdit={() => onEdit(f)} />)}</ul>
        {node.items.length > shown && <div className="pl-8 pt-1"><Button type="button" size="sm" variant="ghost" onClick={() => setShown((n) => n + 100)}>再显示 100 份（还有 {node.items.length - shown} 份）</Button></div>}
        {top && !node.count && <p className="px-8 pb-1 text-xs text-muted-foreground">{node.name === BUSINESS ? '先写三条：卖什么、客户付费前常问什么、一个真实案例。' : node.name === CLIENTS ? '导入你收集的诊断表，或手动添加一位。' : '还没有资料归到这里。'}</p>}
      </>}
    </div>
  );
}

function FileRow({ file, reviewing, disabled, onMove, onSplitFile }: { file: Material; reviewing: boolean; disabled: boolean; onMove: (id: string, category: string) => void; onSplitFile: (f: SplitInitialFile) => void }) {
  const wb = useWorkbench();
  const intake = useKnowledgeIntake();
  const pick = useContext(PickFiles);
  const readText = useServerFn(getMaterialText); const writeText = useServerFn(saveMaterialText);
  const renameFileFn = useServerFn(renameKnowledgeFileFn);
  const [renamingFile, setRenamingFile] = useState(false);
  const [titleDraft, setTitleDraft] = useState(file.title);
  const [savingTitle, setSavingTitle] = useState(false);

  const commitFileRename = async () => {
    const next = titleDraft.trim();
    if (!next || next === file.title) {
      setRenamingFile(false);
      return;
    }
    setSavingTitle(true);
    try {
      await renameFileFn({ data: { id: file.id, title: next } });
      await intake.commitIntake();
      await saveIndex(indexRows(wb.materials, false)).catch(() => undefined);
      toast.success('已改名（不改动电脑原文件）');
      setRenamingFile(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '改名失败');
    } finally {
      setSavingTitle(false);
    }
  };
  const [doc, setDoc] = useState<{ title: string; category: string; text: string; draft: string; updatedAt: string; editing: boolean; saving: boolean } | null>(null);
  const openDoc = async (startEditing = false) => {
    try {
      const r = await readText({ data: { id: file.id } });
      setDoc({ title: file.title, category: file.category || '', text: r.content, draft: r.content, updatedAt: r.updated_at, editing: startEditing && !wb.demoMode, saving: false });
    } catch (e) { toast.error(e instanceof Error ? e.message : '没有打开'); }
  };
  const triggerSplit = async () => {
    try {
      const r = await readText({ data: { id: file.id } });
      onSplitFile({ name: file.title, text: r.content, materialId: file.id });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '没有读取到文件正文');
    }
  };
  const saveDoc = async () => {
    if (!doc || !doc.draft.trim() || !doc.title.trim()) return;
    setDoc({ ...doc, saving: true });
    try {
      await writeText({ data: { id: file.id, title: doc.title.trim(), category: doc.category.trim(), content: doc.draft, expectedUpdatedAt: doc.updatedAt } });
      await intake.commitIntake();
      setDoc(null);
      toast.success('已保存');
    } catch (e) {
      if (isConflictError(e)) {
        await wb.refresh().catch(() => undefined);
        setDoc(null);
        toast.error(`${e instanceof Error ? e.message : '文件已在其他页面更新'}（已为你刷新最新内容，请重新打开）`);
      } else {
        setDoc({ ...doc, saving: false });
        toast.error(e instanceof Error ? e.message : '没有保存成功');
      }
    }
  };
  const [moving, setMoving] = useState(false);
  const [target, setTarget] = useState('');
  const [syncing, setSyncing] = useState(false);
  const extDesc = connectorBySource(file.source);
  const extLabel = externalSourceLabel(file.source);
  const canResync = !!extDesc?.supportsIncremental;
  const doResync = async () => {
    setSyncing(true);
    try {
      await intake.resyncMaterial(file.id, extLabel);
    } finally {
      setSyncing(false);
    }
  };
  const was = file.category || UNSORTED;
  const moved = reviewing && file.proposed_category !== null && file.proposed_category !== was;
  const isTaskOutput = isTaskOutputMaterial({ source: file.source, taskId: file.task_id });
  const originTask = file.task_id ? wb.tasks.find((t) => t.id === file.task_id) : undefined;
  const ambiguousTitleReason = detectAmbiguousTitleReason({
    title: file.title,
    source: file.source,
    taskId: file.task_id,
    category: file.category,
  });
  const fileDate = (file.updated_at || '').slice(0, 10);
  const humanSource = file.source.startsWith('task-output:')
    ? '任务成果'
    : file.source || '手动新建';
  return (
    <li className={`rounded-lg px-1.5 py-1 text-sm hover:bg-muted ${moved ? 'ring-1 ring-attention/60' : ''}`}>
      <div className="flex items-start gap-1.5">
        {pick.on ? <input type="checkbox" aria-label={`选中 ${file.title}`} checked={pick.picked.has(file.id)} onChange={() => pick.toggle(file.id)} className="mt-0.5 size-3.5 shrink-0" /> : <FileText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
        <div className="min-w-0 flex-1">
          {renamingFile ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => { e.preventDefault(); void commitFileRename(); }}
            >
              <Input
                autoFocus
                value={titleDraft}
                maxLength={120}
                disabled={savingTitle}
                aria-label={`重命名 ${file.title}`}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setRenamingFile(false);
                  }
                }}
                onBlur={() => { if (!savingTitle) void commitFileRename(); }}
                className="h-7 min-w-36 flex-1 text-xs"
              />
            </form>
          ) : (
            <button type="button" title="打开阅读" onClick={() => void openDoc(false)} className="block max-w-full truncate text-left hover:text-primary hover:underline">{wb.mask(file.title)}</button>
          )}
          {doc && <Dialog open onOpenChange={(o) => { if (!o && !doc.saving) setDoc(null); }}>
            <DialogContent className="flex max-h-[88vh] max-w-3xl flex-col">
              <DialogHeader>
                <DialogTitle>{doc.editing ? '编辑知识库文件' : wb.mask(doc.title)}</DialogTitle>
                <DialogDescription>{extLabel ? `从${extLabel}同步来的。在这里改的只是工作台里的这一份，不会写回原平台${canResync ? '；点「重新同步」时以原平台最新为准' : ''}。` : file.path ? `${file.source} / ${file.path}。在这里改的只是工作台里的这一份，不会写回你电脑上的文件；重新读取这个文件夹时，以电脑上的为准。` : (file.source || '手动新建')}</DialogDescription>
              </DialogHeader>
              {doc.editing && (
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="text-xs text-muted-foreground">文件标题<Input className="mt-1" aria-label="编辑文件标题" value={doc.title} maxLength={120} onChange={(e) => setDoc((d) => (d ? { ...d, title: e.target.value } : d))} /></label>
                  <label className="text-xs text-muted-foreground">归档文件夹<Input list="kb-categories" className="mt-1" aria-label="编辑文件分类" value={doc.category} maxLength={130} placeholder="留空放未分类" onChange={(e) => setDoc((d) => (d ? { ...d, category: e.target.value } : d))} /></label>
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-y-auto"><DocArea value={doc.editing ? doc.text : wb.mask(doc.text)} editable={doc.editing} onChange={(draft) => setDoc((d) => (d ? { ...d, draft } : d))} label="文件内容" /></div>
              <div className="flex justify-end gap-2">
                {doc.editing ? <><Button variant="ghost" disabled={doc.saving} onClick={() => setDoc({ ...doc, title: file.title, category: file.category || '', draft: doc.text, editing: false })}>取消</Button><Button disabled={doc.saving || !doc.draft.trim() || !doc.title.trim()} onClick={() => void saveDoc()}>{doc.saving ? '正在保存…' : '保存'}</Button></>
                  : !wb.demoMode && <>
                    <Button variant="ghost" onClick={() => { const full = doc.text; setDoc(null); onSplitFile({ name: file.title, text: full, materialId: file.id }); }}><Scissors className="size-3.5" />对话拆分</Button>
                    <Button variant="outline" onClick={() => setDoc({ ...doc, editing: true })}><Pencil className="size-3.5" />编辑</Button>
                  </>}
              </div>
            </DialogContent>
          </Dialog>}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            {extLabel ? (
              <span className="truncate">
                <span className="mr-1 rounded bg-primary-soft px-1 text-primary">{extLabel}</span>
                更新于 {fileDate}
              </span>
            ) : isTaskOutput ? (
              <>
                <span className="shrink-0">
                  {file.source.startsWith('任务成果：') ? file.source : '任务成果'}
                </span>
                {fileDate && <span className="shrink-0 tabular-nums">· {fileDate}</span>}
                {file.task_id && (
                  <Link
                    to="/tasks/$id"
                    params={{ id: file.task_id }}
                    className="max-w-56 truncate font-medium text-primary hover:underline"
                    title={originTask ? `打开原任务：${wb.mask(originTask.title)}` : '打开原任务查看上下文'}
                  >
                    · 来自「{originTask ? wb.mask(originTask.title) : '原任务'}」
                  </Link>
                )}
              </>
            ) : (
              <span className="truncate">{file.path || humanSource}</span>
            )}
            {ambiguousTitleReason && !wb.demoMode && (
              <button
                type="button"
                title={`${ambiguousTitleReason}（点击直接改名）`}
                data-testid="kb-ambiguous-title-badge"
                onClick={() => { setTitleDraft(file.title); setRenamingFile(true); }}
                className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 hover:bg-amber-500/25 dark:text-amber-200"
              >
                缺日期/场次
              </button>
            )}
            {moved && <span className="shrink-0">· 原来在「{was}」</span>}
          </div>
        </div>
        {!moving && (
          <span className="flex shrink-0 gap-2 text-xs text-muted-foreground">
            {!wb.demoMode && <button type="button" disabled={disabled} aria-label={`编辑 ${file.title}`} className="hover:text-primary" onClick={() => void openDoc(true)}>编辑</button>}
            {!wb.demoMode && <button type="button" disabled={disabled} aria-label={`重命名 ${file.title}`} className="hover:text-primary" onClick={() => { setTitleDraft(file.title); setRenamingFile(true); }}>重命名</button>}
            {!wb.demoMode && <button type="button" disabled={disabled} aria-label={`对话拆分 ${file.title}`} className="hover:text-primary" onClick={() => void triggerSplit()}>拆分</button>}
            {canResync && !wb.demoMode && <button type="button" disabled={disabled || syncing} className="hover:text-primary" onClick={() => void doResync()}>{syncing ? '同步中…' : '重新同步'}</button>}
            <button type="button" disabled={disabled} className="hover:text-primary" onClick={() => { setTarget(''); setMoving(true); }}>移到</button>
            {!reviewing && (
              <ConfirmDelete title={`把「${wb.mask(file.title)}」移入回收站？`} action="移入回收站" trigger={<button type="button" disabled={disabled} className="hover:text-destructive">移除</button>}
                onConfirm={async () => { const ok = await wb.removeMaterial(file.id); if (ok) toast.success('已移入回收站，可随时恢复'); return ok; }}>
                <p>会移入知识库回收站，随时可以恢复或彻底删除。</p>
                <p>会保留：你电脑上的原文件、用过这份文件的任务和成果。</p>
              </ConfirmDelete>
            )}
          </span>
        )}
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
            <ConfirmDelete title={`把「${name}」移入回收站？`} action="移入回收站" trigger={<button type="button" className="text-muted-foreground hover:text-destructive">删除这份资料</button>}
              onConfirm={async () => { const ok = await wb.removeMaterial(m.id); if (ok) toast.success('已移入回收站，可随时恢复'); return ok; }}>
              <p>会移入回收站，随时可以恢复或彻底删除。</p>
              <p>会保留：已经做出的任务成果。</p>
            </ConfirmDelete>
          </div>
          {raw === null && <p className="mt-2 text-xs text-muted-foreground">这份资料是手动填写的，没有导入时的原始回答。</p>}
          {raw && <dl className="mt-3 space-y-2 rounded-lg bg-muted p-3 text-xs">{Object.entries(raw).map(([k, v]) => <div key={k}><dt className="text-muted-foreground">{k}</dt><dd className="whitespace-pre-wrap">{v}</dd></div>)}</dl>}
        </div>
      )}
    </li>
  );
}
