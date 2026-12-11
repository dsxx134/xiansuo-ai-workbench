// 统一知识库摄入与同步生命周期 Hook：
// 收口文档/图片上传、剪贴板贴图、超 4 万字待拆分暂存、Whisper 音频转写、外部同步与单行重同步，
// 并在每次入库后统一刷新工作台、失效 ['kb-duplicates'] 查询缓存并广播跨标签/云同步信号（notifyPeers）。
import { useCallback, useRef, useState, type ClipboardEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { toast } from 'sonner';
import {
  resyncExternalSourceFn,
  transcribeLocalAudioFn,
  type ExternalSaveResult,
} from '@/lib/connectors/external-sync.functions';
import { parseDocumentBytes } from '@/lib/doc-parser';
import { askDuplicates } from '@/lib/duplicate-ask';
import { isImageFile } from '@/lib/image-upload';
import { MAX_CHARS, cleanCategory, isImageFileName } from '@/lib/knowledge';
import { findKnowledgeDuplicates } from '@/lib/knowledge-dedupe.functions';
import { LARGE_FILE_MAX_BYTES } from '@/lib/large-file-split';
import { useWorkbench } from '@/lib/workbench-store';
import { WORKSPACE_SYNC_CHANNEL } from '@/lib/workspace-sync';
import { notifyLocalWorkspaceWrite } from './use-cloud-auto-sync';

export interface OverCapPending {
  id: string;
  name: string;
  title: string;
  totalChars: number;
  fullText: string;
}

export interface ExternalImportOutcome {
  results: ExternalSaveResult[];
  failed: { title: string; message: string }[];
}

export function useKnowledgeIntake() {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const dupFind = useServerFn(findKnowledgeDuplicates);
  const whisperFn = useServerFn(transcribeLocalAudioFn);
  const resyncFn = useServerFn(resyncExternalSourceFn);

  const tabIdRef = useRef(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`,
  );

  const [uploading, setUploading] = useState('');
  const [overCapList, setOverCapList] = useState<OverCapPending[]>([]);

  const notifyPeers = useCallback(() => {
    notifyLocalWorkspaceWrite();
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      const ch = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
      ch.postMessage({ type: 'changed', tabId: tabIdRef.current, at: Date.now() });
      ch.close();
    } catch {
      // ignore closed or restricted channel
    }
  }, []);

  const commitIntake = useCallback(
    async (opts?: { skipRefresh?: boolean; checkDuplicateIds?: string[] }) => {
      if (!opts?.skipRefresh) {
        await wb.refresh();
      }
      void qc.invalidateQueries({ queryKey: ['kb-duplicates'] });
      notifyPeers();
      if (opts?.checkDuplicateIds?.length) {
        const groups = await dupFind({ data: { ids: opts.checkDuplicateIds.slice(0, 50) } }).catch(() => []);
        if (groups.length) await askDuplicates(groups);
      }
    },
    [dupFind, notifyPeers, qc, wb],
  );

  const dismissOverCap = useCallback((id: string) => {
    setOverCapList((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const intakeFiles = useCallback(
    async (list: File[], opts?: { category?: string }) => {
      if (!list.length || uploading) return;
      if (!wb.userId) {
        wb.askLogin('登录后才能上传资料');
        return;
      }
      const targetCategory = cleanCategory(opts?.category ?? '');
      for (let i = 0; i < list.length; i += 1) {
        const file = list[i]!;
        setUploading(`正在读取 ${file.name}（${i + 1}/${list.length}）…`);
        try {
          if (isImageFile(file) || isImageFileName(file.name)) {
            await wb.addFile(file, { category: targetCategory });
            void qc.invalidateQueries({ queryKey: ['kb-duplicates'] });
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
            category: targetCategory,
            source: `上传文件：${file.name}`.slice(0, 200),
            path: file.name.slice(0, 300),
          });
          if (ok) {
            void qc.invalidateQueries({ queryKey: ['kb-duplicates'] });
            toast.success(`已读取「${file.name}」并存入知识库`);
          }
        } catch (e) {
          toast.error(e instanceof Error ? e.message : `「${file.name}」读取失败`);
        }
      }
      setUploading('');
    },
    [qc, uploading, wb],
  );

  const intakePastedImages = useCallback(
    (e: ClipboardEvent, opts?: { category?: string }) => {
      const imgs = Array.from(e.clipboardData.items)
        .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
        .map((it) => it.getAsFile())
        .filter((f): f is File => !!f);
      if (!imgs.length) return false;
      e.preventDefault();
      void intakeFiles(imgs, opts);
      return true;
    },
    [intakeFiles],
  );

  const saveTruncatedDoc = useCallback(
    async (item: OverCapPending) => {
      const ok = await wb.createKnowledgeFile({
        title: item.title,
        content: item.fullText.slice(0, MAX_CHARS),
        category: '',
        source: `上传文件（前4万字）：${item.name}`.slice(0, 200),
        path: item.name.slice(0, 300),
      });
      if (ok) {
        setOverCapList((prev) => prev.filter((x) => x.id !== item.id));
        void qc.invalidateQueries({ queryKey: ['kb-duplicates'] });
        toast.success(`已暂存「${item.title}」的开头 4 万字`);
      }
      return ok;
    },
    [qc, wb],
  );

  const transcribeAudio = useCallback(
    async (file: File, model: 'tiny' | 'base' | 'small'): Promise<ExternalSaveResult[] | null> => {
      if (file.size > 25 * 1024 * 1024) {
        toast.error('单个音频请控制在 25 MB 以内');
        return null;
      }
      try {
        const buf = new Uint8Array(await file.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 8192) {
          bin += String.fromCharCode(...buf.subarray(i, i + 8192));
        }
        const base64 = btoa(bin);
        const saved = await whisperFn({ data: { fileName: file.name, base64, model } });
        await commitIntake();
        toast.success(`已用本机 Whisper 转写「${file.name}」并入库`);
        return saved;
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '离线音频转写失败');
        return null;
      }
    },
    [commitIntake, whisperFn],
  );

  const syncExternalBatch = useCallback(
    async (
      work: () => Promise<ExternalImportOutcome>,
      opts?: { successMessage?: (count: number) => string; checkDuplicates?: boolean },
    ): Promise<ExternalImportOutcome> => {
      const res = await work();
      await commitIntake(
        opts?.checkDuplicates ? { checkDuplicateIds: res.results.map((r) => r.id) } : undefined,
      );
      if (res.results.length && opts?.successMessage) {
        toast.success(opts.successMessage(res.results.length));
      }
      return res;
    },
    [commitIntake],
  );

  const resyncMaterial = useCallback(
    async (materialId: string, extLabel?: string): Promise<boolean> => {
      try {
        const r = await resyncFn({ data: { id: materialId } });
        if (r.ok) {
          await commitIntake();
          toast.success(`已更新为${extLabel || '外部来源'}里的最新内容`);
          return true;
        }
        toast.error(`${r.problem.message}，工作台里这一份没有动`);
        return false;
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '没有同步成功');
        return false;
      }
    },
    [commitIntake, resyncFn],
  );

  return {
    uploading,
    overCapList,
    dismissOverCap,
    intakeFiles,
    intakePastedImages,
    saveTruncatedDoc,
    transcribeAudio,
    syncExternalBatch,
    resyncMaterial,
    commitIntake,
    notifyPeers,
  };
}
