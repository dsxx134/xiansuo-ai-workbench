import { useEffect, useRef, useState } from 'react';
import { BookOpen, FilePlus2, FolderPlus, Loader2, RotateCcw, Scissors, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDelete } from './ConfirmDelete';
import { ExternalSyncDialog, type SplitTransferPayload } from './ExternalSyncDialog';
import { LargeFileSplitDialog, type SplitInitialFile } from './LargeFileSplitDialog';
import { AiRenameDialog } from './AiRenameDialog';
import { getExternalSyncStatusFn } from '@/lib/connectors/external-sync.functions';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { parseDocumentBytes } from '@/lib/doc-parser';
import { isImageFile } from '@/lib/image-upload';
import { KNOWLEDGE_ACCEPT, MAX_CHARS, UNSORTED, cleanCategory, isImageFileName } from '@/lib/knowledge';
import { LARGE_FILE_MAX_BYTES } from '@/lib/large-file-split';
import { useWorkbench, type Material } from '@/lib/workbench-store';

interface Suggestion { category: string; isNewFolder: boolean; reason: string; alternatives: string[] }
interface OverCapPending { id: string; name: string; title: string; totalChars: number; fullText: string }

// 知识库快捷工具栏：从零新建文件夹、新建文件（含 AI 归档建议）、回收站（恢复/彻底删除）。
export function KnowledgeToolbar({ disabled, openTrash, onToggleTrash, prefillCategory, onPrefillConsumed }: { disabled: boolean; openTrash: boolean; onToggleTrash: () => void; prefillCategory?: string | null; onPrefillConsumed?: () => void }) {
  const wb = useWorkbench();
  const [mode, setMode] = useState<'none' | 'folder' | 'file'>('none');
  const [folderPath, setFolderPath] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState('');
  const [overCapList, setOverCapList] = useState<OverCapPending[]>([]);
  const [syncOpen, setSyncOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitInitial, setSplitInitial] = useState<SplitInitialFile | null>(null);
  const [aiRenameOpen, setAiRenameOpen] = useState(false);
  const uploadRef = useRef<HTMLInputElement>(null);
  const fetchExtStatus = useServerFn(getExternalSyncStatusFn);
  const extSync = useQuery({
    queryKey: ['external-sync-available'],
    queryFn: () => fetchExtStatus(),
    enabled: !!wb.userId,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (prefillCategory === undefined || prefillCategory === null) return;
    setMode('file');
    setCategory(prefillCategory);
    setSuggestion(null);
    onPrefillConsumed?.();
  }, [prefillCategory, onPrefillConsumed]);

  const createFolder = async () => {
    const clean = cleanCategory(folderPath);
    if (!clean) { toast.error('请输入文件夹名字，比如 客户案例 或 内容素材/朋友圈'); return; }
    setSaving(true);
    const ok = await wb.addFolder(clean);
    setSaving(false);
    if (ok) { toast.success(`已新建文件夹「${clean}」`); setFolderPath(''); setMode('none'); }
  };

  const askPlacement = async () => {
    if (!content.trim()) { toast.error('先写一点文件内容，AI 才能帮你看放哪里'); return; }
    setSuggesting(true);
    const res = await wb.suggestKnowledgePlacement({ title: title.trim(), content: content.trim() });
    setSuggesting(false);
    if (res) setSuggestion(res);
  };

  const createFile = async () => {
    if (!title.trim() || !content.trim()) { toast.error('请把标题和内容填完整'); return; }
    setSaving(true);
    const ok = await wb.createKnowledgeFile({ title: title.trim(), content: content.trim(), category: category.trim() });
    setSaving(false);
    if (ok) {
      toast.success(`已保存到「${cleanCategory(category) || UNSORTED}」`);
      setTitle(''); setContent(''); setCategory(''); setSuggestion(null); setMode('none');
    }
  };

  const handleUploadPick = async (list: File[]) => {
    if (!list.length || uploading) return;
    if (!wb.userId) { wb.askLogin('登录后才能上传资料'); return; }
    for (let i = 0; i < list.length; i += 1) {
      const file = list[i]!;
      setUploading(`正在读取 ${file.name}（${i + 1}/${list.length}）…`);
      try {
        if (isImageFile(file) || isImageFileName(file.name)) {
          await wb.addFile(file, { category: cleanCategory(category) });
          continue;
        }
        if (file.size > LARGE_FILE_MAX_BYTES) {
          toast.error(`「${file.name}」超过 50 MB 上限，请先分割或缩小后再导入`);
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const parsed = await parseDocumentBytes(file.name, bytes);
        if (parsed.kind !== 'ok') {
          toast.error('message' in parsed ? parsed.message : `「${file.name}」没有读出文字`);
          continue;
        }
        const title = file.name.replace(/\.[^.]+$/, '').slice(0, 120) || '上传文档';
        if (parsed.overCap) {
          setOverCapList((prev) => [
            ...prev,
            {
              id: `${Date.now()}-${i}`,
              name: file.name,
              title,
              totalChars: parsed.totalChars,
              fullText: parsed.text,
            },
          ]);
          continue;
        }
        const ok = await wb.createKnowledgeFile({
          title,
          content: parsed.text,
          category: cleanCategory(category),
          source: `上传文件：${file.name}`.slice(0, 200),
          path: file.name.slice(0, 300),
        });
        if (ok) toast.success(`已读取「${file.name}」并存入知识库`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `「${file.name}」读取失败`);
      }
    }
    setUploading('');
  };

  const saveTruncated = async (item: OverCapPending) => {
    setSaving(true);
    const ok = await wb.createKnowledgeFile({
      title: item.title,
      content: item.fullText.slice(0, MAX_CHARS),
      category: '',
      source: `上传文件（前4万字）：${item.name}`.slice(0, 200),
      path: item.name.slice(0, 300),
    });
    setSaving(false);
    if (ok) {
      setOverCapList((prev) => prev.filter((x) => x.id !== item.id));
      toast.success(`已暂存「${item.title}」的开头 4 万字`);
    }
  };

  const onPasteImage = (e: React.ClipboardEvent) => {
    const imgs = Array.from(e.clipboardData.items)
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter((f): f is File => !!f);
    if (!imgs.length) return;
    e.preventDefault();
    void handleUploadPick(imgs);
  };

  return (
    <div className="mb-4 space-y-3" onPaste={onPasteImage}>
      <input
        ref={uploadRef}
        type="file"
        multiple
        accept={KNOWLEDGE_ACCEPT}
        aria-label="上传知识库文档或图片"
        className="sr-only"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.currentTarget.value = '';
          void handleUploadPick(files);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant={mode === 'file' ? 'default' : 'outline'} disabled={disabled || !!uploading} onClick={() => setMode(mode === 'file' ? 'none' : 'file')}>
          <FilePlus2 className="size-3.5" />新建文件
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled || !!uploading} onClick={() => uploadRef.current?.click()} data-testid="kb-upload-btn" title="直接上传产品海报 PNG/JPG、PDF、Word、PPT、Excel、Markdown 等源文件，也支持直接 Ctrl+V / Cmd+V 粘贴截图">
          {uploading ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
          {uploading ? uploading : '上传文档 / 图片'}
        </Button>
        <Button type="button" size="sm" variant={mode === 'folder' ? 'default' : 'outline'} disabled={disabled || !!uploading} onClick={() => setMode(mode === 'folder' ? 'none' : 'folder')}>
          <FolderPlus className="size-3.5" />新建文件夹
        </Button>
        {extSync.data?.available && (
          <Button type="button" size="sm" variant="outline" disabled={disabled || !!uploading} onClick={() => setSyncOpen(true)} data-testid="feishu-open">
            <BookOpen className="size-3.5" />
            从外部同步
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || !!uploading}
          onClick={() => { setSplitInitial(null); setSplitOpen(true); }}
          data-testid="kb-split-open"
        >
          <Scissors className="size-3.5" />
          拆超大文件
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || !!uploading}
          onClick={() => setAiRenameOpen(true)}
          data-testid="kb-ai-rename-open"
        >
          <Sparkles className="size-3.5" />
          AI 智能命名
        </Button>
        {syncOpen && (
          <ExternalSyncDialog
            open
            onOpenChange={setSyncOpen}
            onRequestSplit={(payload: SplitTransferPayload) => {
              setSplitInitial({ name: payload.title, text: payload.text, materialId: payload.materialId });
              setSplitOpen(true);
            }}
          />
        )}
        {splitOpen && (
          <LargeFileSplitDialog
            open
            onOpenChange={(o) => {
              setSplitOpen(o);
              if (!o) setSplitInitial(null);
            }}
            initialFile={splitInitial}
          />
        )}
        {aiRenameOpen && (
          <AiRenameDialog open onOpenChange={setAiRenameOpen} />
        )}
        <Button type="button" size="sm" variant={openTrash ? 'secondary' : 'ghost'} disabled={disabled || !!uploading} onClick={onToggleTrash} className="ml-auto">
          <Trash2 className="size-3.5" />回收站{wb.trashedMaterials.length > 0 ? `（${wb.trashedMaterials.length}）` : ''}
        </Button>
      </div>

      {overCapList.map((item) => (
        <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-attention/50 bg-attention-soft p-3.5 text-xs text-attention-foreground" role="status">
          <div className="min-w-0 flex-1">
            <p className="font-semibold">「{item.name}」约 {(item.totalChars / 10000).toFixed(1)} 万字，超过了单份 4 万字上限</p>
            <p className="mt-0.5">为免悄悄丢失后半段，完整原文已保留在当前窗口。你可以直接按主题「对话拆分」成多份子文件，或仅暂存前 4 万字。</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => {
                setOverCapList((prev) => prev.filter((x) => x.id !== item.id));
                setSplitInitial({ name: item.name, text: item.fullText });
                setSplitOpen(true);
              }}
            >
              <Scissors className="size-3.5" />
              进入对话拆分
            </Button>
            <Button type="button" size="sm" variant="outline" className="bg-card" disabled={saving} onClick={() => void saveTruncated(item)}>仅存前 4 万字</Button>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setOverCapList((prev) => prev.filter((x) => x.id !== item.id))}>
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      ))}

      {mode === 'folder' && (
        <form className="flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card p-3" onSubmit={(e) => { e.preventDefault(); void createFolder(); }}>
          <Input aria-label="新文件夹路径" value={folderPath} maxLength={130} onChange={(e) => setFolderPath(e.target.value)} placeholder="输入文件夹名，支持多层，如 内容素材/朋友圈 或 新项目" className="min-w-48 flex-1" />
          <Button type="submit" size="sm" disabled={saving || !folderPath.trim()}>{saving ? '正在创建…' : '创建文件夹'}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => { setMode('none'); setFolderPath(''); }}>取消</Button>
        </form>
      )}

      {mode === 'file' && (
        <section className="rounded-2xl border-2 border-primary/50 bg-card p-4" aria-label="新建知识库文件">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">新建知识库文件</h3>
            <Button type="button" size="sm" variant="outline" disabled={suggesting || saving || !content.trim()} onClick={() => void askPlacement()}>
              {suggesting ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}帮我看看放哪
            </Button>
          </div>
          <div className="mt-3 space-y-3">
            <Input aria-label="文件标题" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="文件标题，例如：朋友圈成交异议处理话术" />
            <Textarea aria-label="文件内容" value={content} maxLength={40000} onChange={(e) => setContent(e.target.value)} placeholder="写下或粘贴这条知识、笔记或素材内容…" className="min-h-32" />
            {suggestion && (
              <div className="rounded-xl border border-attention/50 bg-attention-soft p-3 text-xs text-attention-foreground" role="status" aria-label="AI 归档建议">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>AI 建议放到「<span className="font-semibold">{suggestion.category}</span>」{suggestion.isNewFolder ? '（新文件夹）' : ''}：{suggestion.reason}</span>
                  <Button type="button" size="sm" variant="outline" className="h-7 bg-card text-xs" onClick={() => setCategory(suggestion.category)}>采用这个位置</Button>
                </div>
                {suggestion.alternatives.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span>备选：</span>
                    {suggestion.alternatives.map((alt) => (
                      <button key={alt} type="button" onClick={() => setCategory(alt)} className="rounded-full border border-border bg-card px-2 py-0.5 text-foreground hover:border-primary">{alt}</button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Input list="kb-known-paths" aria-label="归档文件夹" value={category} maxLength={130} onChange={(e) => setCategory(e.target.value)} placeholder="放进哪个文件夹（留空放未分类，输入新名字自动新建）" className="min-w-56 flex-1" />
              <datalist id="kb-known-paths">{wb.kbPaths.map((p) => <option key={p} value={p} />)}</datalist>
              <Button type="button" size="sm" disabled={saving || !title.trim() || !content.trim()} onClick={() => void createFile()}>{saving ? '正在保存…' : '保存到知识库'}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => { setMode('none'); setSuggestion(null); }}>取消</Button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

// 知识库回收站：本人删的或外部 Agent 删的资料都会先到这里，随时恢复或彻底删除。
export function KnowledgeTrash({ items, disabled }: { items: Material[]; disabled: boolean }) {
  const wb = useWorkbench();
  const [busy, setBusy] = useState(false);
  const restore = async (ids: string[]) => {
    setBusy(true);
    const ok = await wb.restoreMaterials(ids);
    setBusy(false);
    if (ok) toast.success(`已恢复 ${ids.length} 份资料`);
  };
  return (
    <section className="mb-4 rounded-2xl border border-border bg-muted/40 p-4" aria-label="知识库回收站">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">回收站（{items.length}）</h3>
          <p className="text-xs text-muted-foreground">你或外部 Agent 删除的知识库资料都会先放这里，随时可恢复；不会动你电脑上的原文件。</p>
        </div>
        {items.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" className="bg-card" disabled={disabled || busy} onClick={() => void restore(items.map((x) => x.id))}>
              <RotateCcw className="size-3.5" />全部恢复
            </Button>
            <ConfirmDelete title={`彻底清空回收站里的 ${items.length} 份资料？`} action="清空回收站" trigger={<Button type="button" size="sm" variant="destructive" disabled={disabled || busy}>清空回收站</Button>}
              onConfirm={async () => { const ok = await wb.emptyTrash(); if (ok) toast.success('回收站已清空'); return ok; }}>
              <p>回收站里的 {items.length} 份记录会被彻底删除，不能再恢复。</p>
              <p>会保留：你电脑上的原文件，以及已经做出的任务成果。</p>
            </ConfirmDelete>
          </div>
        )}
      </div>
      {!items.length ? (
        <p className="mt-3 text-xs text-muted-foreground">回收站是空的。</p>
      ) : (
        <ul className="mt-3 max-h-72 divide-y divide-border overflow-y-auto rounded-xl border border-border bg-card text-sm">
          {items.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{wb.mask(m.title)}</p>
                <p className="truncate text-xs text-muted-foreground">{m.category || UNSORTED}{m.path ? ` · ${m.path}` : ''}{m.deleted_at ? ` · 删于 ${m.deleted_at.slice(0, 10)}` : ''}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-xs">
                <Button type="button" size="sm" variant="outline" disabled={disabled || busy} onClick={() => void restore([m.id])}><RotateCcw className="size-3" />恢复</Button>
                <ConfirmDelete title={`彻底删除「${wb.mask(m.title)}」？`} action="彻底删除" trigger={<Button type="button" size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={disabled || busy}>彻底删除</Button>}
                  onConfirm={async () => { const ok = await wb.purgeMaterials([m.id]); if (ok) toast.success('已彻底删除'); return ok; }}>
                  <p>彻底删除后不能再恢复。</p>
                  <p>会保留：你电脑上的原文件，以及已经做出的任务成果。</p>
                </ConfirmDelete>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}