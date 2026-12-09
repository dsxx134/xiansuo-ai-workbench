// 知识库页「知识库持久化与备份」专卡：
// 1. 本机模式展示代码仓外固定数据目录、仓外可读 Markdown 自动镜像开关/路径编辑与一键从镜像找回；
// 2. 全模式通用：一键导出全量知识库 ZIP，以及浏览器端解包预览后的去重恢复。
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import {
  CheckCircle2,
  Download,
  FolderSync,
  HardDrive,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  exportKnowledgeBackupFn,
  getBackupStatusFn,
  importBackupBatchFn,
  restoreFromMirrorFn,
  syncMirrorNowFn,
  updateMirrorConfigFn,
  type BackupStatus,
} from '@/lib/kb-backup.functions';
import { parseBackupZip, type BackupMaterialItem, type BackupRestoreStrategy } from '@/lib/kb-backup';
import { useWorkbench } from '@/lib/workbench-store';

interface ZipPreview {
  name: string;
  exportedAt: string | null;
  items: BackupMaterialItem[];
  folders: string[];
  skipped: number;
}

function downloadBase64Zip(filename: string, zipBase64: string) {
  const bin = atob(zipBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function KnowledgeBackupCard() {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const getStatus = useServerFn(getBackupStatusFn);
  const saveMirror = useServerFn(updateMirrorConfigFn);
  const syncNow = useServerFn(syncMirrorNowFn);
  const restoreMirror = useServerFn(restoreFromMirrorFn);
  const exportZip = useServerFn(exportKnowledgeBackupFn);
  const importBatch = useServerFn(importBackupBatchFn);

  const zipInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState('');
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState('');
  const [preview, setPreview] = useState<ZipPreview | null>(null);
  const [strategy, setStrategy] = useState<BackupRestoreStrategy>('skip_existing');

  const { data: status } = useQuery<BackupStatus>({
    queryKey: ['kb-backup-status', wb.userId, wb.materials.length],
    queryFn: () => getStatus(),
    enabled: Boolean(wb.userId),
    staleTime: 15_000,
  });

  const refreshStatus = async () => {
    await qc.invalidateQueries({ queryKey: ['kb-backup-status'] });
  };

  const toggleMirror = async (nextEnabled: boolean) => {
    if (!status || busy) return;
    setBusy(nextEnabled ? '正在开启并同步备份镜像…' : '正在保存设置…');
    try {
      const res = await saveMirror({ data: { enabled: nextEnabled, dir: status.mirrorDir || status.defaultMirrorDir } });
      await wb.refresh();
      await refreshStatus();
      toast.success(
        res.enabled
          ? `已开启仓外镜像，并同步 ${res.diskCount} 份资料`
          : '已暂停自动镜像（已有备份文件仍留在原目录）',
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setBusy('');
    }
  };

  const saveMirrorPath = async () => {
    if (!status || busy) return;
    setBusy('正在校验并同步镜像目录…');
    try {
      const res = await saveMirror({ data: { enabled: true, dir: dirDraft.trim() || status.defaultMirrorDir } });
      setEditingDir(false);
      await wb.refresh();
      await refreshStatus();
      toast.success(`备份目录已更新到 ${res.dir}（已同步 ${res.diskCount} 份）`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '路径保存失败');
    } finally {
      setBusy('');
    }
  };

  const handleSyncNow = async () => {
    if (busy) return;
    setBusy('正在同步到仓外备份…');
    try {
      const res = await syncNow();
      await wb.refresh();
      await refreshStatus();
      toast.success(`同步完成：共 ${res.count} 份资料（本次写入 ${res.written} 份）`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '同步失败，请重试');
    } finally {
      setBusy('');
    }
  };

  const handleRestoreMirror = async (mode: BackupRestoreStrategy = 'skip_existing') => {
    if (busy) return;
    setBusy('正在从仓外镜像找回资料…');
    try {
      const res = await restoreMirror({ data: { strategy: mode } });
      await wb.refresh();
      await refreshStatus();
      toast.success(
        res.added > 0
          ? `已找回 ${res.added} 份资料${res.skipped ? `（跳过已有 ${res.skipped} 份）` : ''}`
          : `没有需要补回的新内容（跳过已有 ${res.skipped} 份${res.conflicts ? `，另有 ${res.conflicts} 份存在版本差异` : ''}）`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '找回失败，请重试');
    } finally {
      setBusy('');
    }
  };

  const handleExportZip = async () => {
    if (busy) return;
    setBusy('正在打包知识库备份…');
    try {
      const res = await exportZip();
      downloadBase64Zip(res.filename, res.zipBase64);
      toast.success(`已导出 ${res.count} 份资料到 ${res.filename}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导出失败，请重试');
    } finally {
      setBusy('');
    }
  };

  const handlePickZip = async (file: File | undefined) => {
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = parseBackupZip(bytes);
      if (!parsed.items.length) {
        toast.error('这个压缩包里没有找到可恢复的知识库资料');
        return;
      }
      setStrategy('skip_existing');
      setPreview({
        name: file.name,
        exportedAt: parsed.exportedAt,
        items: parsed.items,
        folders: parsed.folders,
        skipped: parsed.skipped,
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '读取备份压缩包失败');
    }
  };

  const handleConfirmZipRestore = async () => {
    if (!preview || busy) return;
    setBusy('正在恢复知识库资料…');
    try {
      let added = 0;
      let skipped = 0;
      let conflicts = 0;
      for (let i = 0; i < preview.items.length; i += 80) {
        const chunk = preview.items.slice(i, i + 80);
        const res = await importBatch({
          data: {
            items: chunk,
            folders: i === 0 ? preview.folders : [],
            strategy,
          },
        });
        added += res.added;
        skipped += res.skipped;
        conflicts += res.conflicts;
      }
      setPreview(null);
      await wb.refresh();
      await refreshStatus();
      toast.success(
        `恢复完成：新增 ${added} 份${skipped ? `，跳过相同 ${skipped} 份` : ''}${conflicts && strategy === 'skip_existing' ? `，保留原件 ${conflicts} 份` : ''}`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '恢复没有完成，请重试');
    } finally {
      setBusy('');
    }
  };

  const suggestMirrorRecovery = Boolean(
    status?.isLocal
      && status.mirrorDiskCount > 0
      && (status.materialCount === 0 || status.mirrorDiskCount > status.materialCount),
  );

  return (
    <section className="rounded-2xl border border-border bg-card p-5" aria-label="知识库持久化与备份">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <ShieldCheck className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold">知识库持久化与备份</h2>
              {status?.isLocal && status.mirrorEnabled && (
                <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-xs text-success">
                  <CheckCircle2 className="size-3" />双保险已开启
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              知识库数据留在代码仓库之外；重新拉取项目、重装或换电脑都能无损找回。
            </p>
          </div>
        </div>
      </div>

      {status?.isLocal && (
        <div className="mt-4 space-y-3 rounded-xl border border-border/80 bg-muted/35 p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <HardDrive className="size-3.5 text-primary" />本机固定数据目录
            </span>
            <span className="rounded-full bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
              位于代码仓外，重拉代码不丢失
            </span>
          </div>
          <p className="break-all rounded-lg bg-card px-3 py-2 font-mono text-xs text-muted-foreground">
            {status.dataDir}
          </p>

          <div className="border-t border-border/60 pt-3">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="kb-mirror-enabled" className="min-w-0 cursor-pointer">
                <span className="flex items-center gap-1.5 font-medium">
                  <FolderSync className="size-4 text-primary" />
                  仓外可读 Markdown 镜像
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  资料每次变更后自动保存纯文字副本到此目录，绝不改动你原本素材文件夹里的文件。
                </span>
              </label>
              <Switch
                id="kb-mirror-enabled"
                checked={status.mirrorEnabled}
                disabled={Boolean(busy)}
                onCheckedChange={(on) => void toggleMirror(on)}
              />
            </div>

            {!editingDir ? (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card px-3 py-2 text-xs">
                <span className="min-w-0 flex-1 break-all font-mono text-muted-foreground">
                  {status.mirrorDir}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    setDirDraft(status.mirrorDir || status.defaultMirrorDir);
                    setEditingDir(true);
                  }}
                >
                  <Pencil className="size-3.5" />修改路径
                </Button>
              </div>
            ) : (
              <form
                className="mt-2.5 space-y-2 rounded-lg border border-border bg-card p-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveMirrorPath();
                }}
              >
                <Input
                  aria-label="仓外备份镜像目录"
                  value={dirDraft}
                  onChange={(e) => setDirDraft(e.target.value)}
                  placeholder={status.defaultMirrorDir}
                />
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>需放在代码仓库之外（例如 {status.defaultMirrorDir}）</span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(busy)}
                      onClick={() => setEditingDir(false)}
                    >
                      取消
                    </Button>
                    <Button type="submit" size="sm" disabled={Boolean(busy)}>
                      保存路径
                    </Button>
                  </div>
                </div>
              </form>
            )}

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                磁盘已存 {status.mirrorDiskCount} 份
                {status.mirrorSyncedAt ? ` · 上次同步 ${status.mirrorSyncedAt.slice(0, 16).replace('T', ' ')}` : ''}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={Boolean(busy) || !status.mirrorEnabled}
                  onClick={() => void handleSyncNow()}
                >
                  <RefreshCw className="size-3.5" />立即同步
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={Boolean(busy) || status.mirrorDiskCount === 0}
                  onClick={() => void handleRestoreMirror('skip_existing')}
                >
                  <RotateCcw className="size-3.5" />从镜像找回
                </Button>
              </div>
            </div>
          </div>

          {suggestMirrorRecovery && (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary-soft/60 p-3 text-xs"
              role="status"
            >
              <span className="min-w-0 flex-1 text-foreground">
                检测到仓外备份中有 <span className="font-semibold">{status.mirrorDiskCount}</span> 份资料（当前工作台{' '}
                {status.materialCount} 份），可安全去重找回。
              </span>
              <Button
                type="button"
                size="sm"
                disabled={Boolean(busy)}
                onClick={() => void handleRestoreMirror('skip_existing')}
              >
                {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                一键从镜像找回
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-muted-foreground">
          当前共有 {status?.materialCount ?? wb.materials.length} 份知识库与业务资料，可随时打包带走或跨设备恢复。
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={Boolean(busy)} onClick={() => void handleExportZip()}>
            {busy.includes('打包') ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
            导出全部知识库（ZIP）
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={Boolean(busy)}
            onClick={() => zipInputRef.current?.click()}
          >
            <Upload className="size-4" />从备份 ZIP 恢复
          </Button>
        </div>
      </div>

      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        aria-label="选择知识库备份压缩包"
        className="sr-only"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.currentTarget.value = '';
          void handlePickZip(f);
        }}
      />

      {preview && (
        <div className="mt-4 space-y-3 rounded-xl border border-primary/30 bg-primary-soft/35 p-4 text-sm" role="region" aria-label="备份恢复预览">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">「{preview.name}」</span>
            <span className="text-xs text-muted-foreground">
              {preview.exportedAt ? `导出于 ${preview.exportedAt.slice(0, 10)}` : '标准文字目录压缩包'}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            共解析出 <span className="font-medium text-foreground">{preview.items.length}</span> 份资料、
            {preview.folders.length} 个目录{preview.skipped ? `（跳过 ${preview.skipped} 个空或非文字条目）` : ''}。
          </p>
          <div className="flex flex-wrap gap-4 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                name="kb-restore-strategy"
                checked={strategy === 'skip_existing'}
                onChange={() => setStrategy('skip_existing')}
              />
              跳过已有相同资料（推荐，不重复不覆盖）
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                name="kb-restore-strategy"
                checked={strategy === 'keep_both'}
                onChange={() => setStrategy('keep_both')}
              />
              内容不同时保留两份
            </label>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setPreview(null)}>
              取消
            </Button>
            <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => void handleConfirmZipRestore()}>
              {busy ? <><Loader2 className="size-3.5 animate-spin" />{busy}</> : '确认恢复到知识库'}
            </Button>
          </div>
        </div>
      )}

      {busy && !preview && (
        <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Loader2 className="size-3.5 animate-spin text-primary" />
          {busy}
        </p>
      )}
    </section>
  );
}
