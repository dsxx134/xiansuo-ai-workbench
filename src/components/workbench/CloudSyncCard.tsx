import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Activity, ArrowDownToLine, ArrowUpFromLine, Cloud, Download, Link2, RefreshCw, Unlink, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { countPreviewChanges, type WorkspaceImportPreview } from "@/lib/workspace-bundle";
import {
  completeCloudSyncOAuthFn,
  disconnectCloudSyncFn,
  exportWorkspaceBundleZipFn,
  getCloudSyncStatusFn,
  getTelemetryStatusFn,
  importWorkspaceBundleZipFn,
  previewBidirectionalSyncFn,
  previewCloudSyncPullFn,
  previewCloudSyncPushFn,
  previewWorkspaceBundleZipFn,
  recordTelemetryEventFn,
  runBidirectionalSyncFn,
  runCloudSyncPullFn,
  runCloudSyncPushFn,
  setCloudAutoSyncFn,
  setCloudSyncUrlFn,
  setTelemetryEnabledFn,
  startCloudSyncOAuthFn,
} from "@/lib/workspace-bundle.functions";
import { useWorkbench } from "@/lib/workbench-store";

type PendingConfirm =
  | { kind: "zip"; preview: WorkspaceImportPreview; zipBase64: string; filename: string }
  | { kind: "push"; preview: WorkspaceImportPreview }
  | { kind: "pull"; preview: WorkspaceImportPreview }
  | { kind: "bidirectional"; pull: WorkspaceImportPreview; push: WorkspaceImportPreview };

function formatCategoryStat(label: string, s: WorkspaceImportPreview["materials"]): string | null {
  const parts: string[] = [];
  if (s.added) parts.push(`新增 ${s.added}${s.renamed ? `（含冲突副本 ${s.renamed}）` : ""}`);
  if (s.updated) parts.push(`状态/版本更新 ${s.updated}`);
  if (s.deleted) parts.push(`清理 ${s.deleted}`);
  if (!parts.length) return null;
  return `${label}：${parts.join("、")}${s.skipped ? `（已一致 ${s.skipped}）` : ""}`;
}

function formatPreviewLines(p: WorkspaceImportPreview): string[] {
  const rows: string[] = [];
  for (const line of [
    formatCategoryStat("知识库与业务资料", p.materials),
    formatCategoryStat("业务 SOP", p.playbooks),
    formatCategoryStat("Skill", p.skills),
    formatCategoryStat("记忆与偏好", p.memories),
    formatCategoryStat("任务清单", p.tasks),
    formatCategoryStat("历史成果", p.results),
    formatCategoryStat("知识冲突裁决", p.conflicts),
  ]) {
    if (line) rows.push(line);
  }
  if (p.foldersAdded) rows.push(`新增知识库目录：${p.foldersAdded} 个`);
  return rows.length ? rows : ["两边状态已完全一致，无需变更。"];
}

function formatTime(iso: string | null): string {
  if (!iso) return "尚未执行";
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function CloudSyncCard() {
  const wb = useWorkbench();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);

  const getSyncStatus = useServerFn(getCloudSyncStatusFn);
  const saveUrl = useServerFn(setCloudSyncUrlFn);
  const startOAuth = useServerFn(startCloudSyncOAuthFn);
  const completeOAuth = useServerFn(completeCloudSyncOAuthFn);
  const disconnect = useServerFn(disconnectCloudSyncFn);
  const previewPush = useServerFn(previewCloudSyncPushFn);
  const runPush = useServerFn(runCloudSyncPushFn);
  const previewPull = useServerFn(previewCloudSyncPullFn);
  const runPull = useServerFn(runCloudSyncPullFn);
  const setAutoSync = useServerFn(setCloudAutoSyncFn);
  const previewBi = useServerFn(previewBidirectionalSyncFn);
  const runBi = useServerFn(runBidirectionalSyncFn);
  const exportZip = useServerFn(exportWorkspaceBundleZipFn);
  const previewZip = useServerFn(previewWorkspaceBundleZipFn);
  const importZip = useServerFn(importWorkspaceBundleZipFn);
  const getTelemetry = useServerFn(getTelemetryStatusFn);
  const setTelemetry = useServerFn(setTelemetryEnabledFn);
  const recordEv = useServerFn(recordTelemetryEventFn);

  const syncQ = useQuery({ queryKey: ["cloud-sync-status"], queryFn: () => getSyncStatus(), staleTime: 10_000 });
  const telQ = useQuery({ queryKey: ["telemetry-status"], queryFn: () => getTelemetry(), staleTime: 30_000 });

  const [urlInput, setUrlInput] = useState("");
  const [busy, setBusy] = useState("");
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [manualInput, setManualInput] = useState("");

  useEffect(() => {
    if (syncQ.data?.cloudUrl && !urlInput) setUrlInput(syncQ.data.cloudUrl);
  }, [syncQ.data?.cloudUrl, urlInput]);

  useEffect(() => {
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
    };
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin === window.location.origin && ev.data?.type === "xiansuo-cloud-sync-done") {
        refresh();
        toast.success("已连上云端同步，现在可以一键推送或拉取");
      }
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", refresh);
    };
  }, [qc]);

  const handleExportZip = async () => {
    setBusy("export");
    try {
      const res = await exportZip();
      const raw = atob(res.zipBase64);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) arr[i] = raw.charCodeAt(i);
      const blob = new Blob([arr], { type: "application/zip" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = res.filename;
      a.click();
      URL.revokeObjectURL(a.href);
      void recordEv({ data: { event: "bundle.export_ok", ok: true } }).catch(() => undefined);
      toast.success(`已导出整库包（${res.counts.materials} 资料 · ${res.counts.playbooks} SOP · ${res.counts.tasks} 任务）`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "导出失败");
    } finally {
      setBusy("");
    }
  };

  const handlePickZip = async (file: File) => {
    setBusy("preview-zip");
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const zipBase64 = bytesToBase64(buf);
      const preview = await previewZip({ data: { zipBase64 } });
      setPending({ kind: "zip", preview, zipBase64, filename: file.name });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "读取整库包失败");
    } finally {
      setBusy("");
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleConnectOAuth = async () => {
    setBusy("oauth");
    try {
      const res = await startOAuth({ data: { cloudUrl: urlInput.trim() || undefined } });
      window.open(res.authUrl, "_blank", "noopener");
      setShowManual(true);
      toast.info("已打开云端登录页，点「同意连接」后会自动回到本机；若被内置浏览器拦住，可复制授权链接粘贴到下方");
      void recordEv({ data: { event: "sync.oauth_start", ok: true } }).catch(() => undefined);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "发起云端授权失败");
    } finally {
      setBusy("");
    }
  };

  const handleCompleteManualOAuth = async () => {
    const raw = manualInput.trim();
    if (!raw) return;
    setBusy("oauth-manual");
    try {
      const res = await completeOAuth({ data: { callbackInput: raw } });
      setManualInput("");
      setShowManual(false);
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      toast.success(`已连上云端同步（${res.cloudUrl}），现在可以一键推送或拉取`);
      void recordEv({ data: { event: "sync.oauth_manual_ok", ok: true } }).catch(() => undefined);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "完成手动授权失败");
    } finally {
      setBusy("");
    }
  };

  const handleSaveUrl = async () => {
    setBusy("url");
    try {
      const next = await saveUrl({ data: { cloudUrl: urlInput } });
      setUrlInput(next.cloudUrl);
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      toast.success(`云端同步地址已设为 ${next.cloudUrl}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存地址失败");
    } finally {
      setBusy("");
    }
  };

  const handlePreviewPush = async () => {
    setBusy("preview-push");
    try {
      const preview = await previewPush();
      setPending({ kind: "push", preview });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "云端预检失败");
    } finally {
      setBusy("");
    }
  };

  const handlePreviewPull = async () => {
    setBusy("preview-pull");
    try {
      const preview = await previewPull();
      setPending({ kind: "pull", preview });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "读取云端预检失败");
    } finally {
      setBusy("");
    }
  };

  const handlePreviewBidirectional = async () => {
    setBusy("preview-bi");
    try {
      const preview = await previewBi();
      setPending({ kind: "bidirectional", pull: preview.pull, push: preview.push });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "双向预检失败");
    } finally {
      setBusy("");
    }
  };

  const handleConfirmPending = async () => {
    if (!pending) return;
    setBusy("apply");
    try {
      if (pending.kind === "zip") {
        const applied = await importZip({ data: { zipBase64: pending.zipBase64 } });
        toast.success(`整库包导入完成：新增 ${applied.totalAdded} 项，跳过重复 ${applied.totalSkipped} 项`);
        void recordEv({ data: { event: "bundle.import_ok", ok: true, meta: { count: applied.totalAdded } } }).catch(() => undefined);
        await wb.refresh();
      } else if (pending.kind === "bidirectional") {
        const res = await runBi({ data: { force: true, respectAutoFlag: false } });
        if (!res.ok) throw new Error(res.error ?? "双向同步失败");
        const pullN = res.pulled ? countPreviewChanges(res.pulled) : 0;
        const pushN = res.pushed ? countPreviewChanges(res.pushed) : 0;
        toast.success(
          pullN || pushN
            ? `双向对齐完成：本机更新 ${pullN} 项，云端更新 ${pushN} 项`
            : "本机与云端状态已完全一致",
        );
        void recordEv({ data: { event: "sync.bidirectional_ok", ok: true, meta: { count: pullN + pushN, mode: "bidirectional" } } }).catch(() => undefined);
        await Promise.all([
          wb.refresh(),
          qc.invalidateQueries({ queryKey: ["saved-skills"] }),
          qc.invalidateQueries({ queryKey: ["cloud-sync-status"] }),
        ]);
      } else if (pending.kind === "push") {
        const applied = await runPush();
        toast.success(
          `已同步到云端：新增 ${applied.totalAdded}、更新 ${applied.totalUpdated}、清理 ${applied.totalDeleted}`,
        );
        void recordEv({ data: { event: "sync.push_ok", ok: true, meta: { count: countPreviewChanges(applied) } } }).catch(() => undefined);
        await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      } else {
        const applied = await runPull();
        toast.success(
          `已从云端拉取到本机：新增 ${applied.totalAdded}、更新 ${applied.totalUpdated}、清理 ${applied.totalDeleted}`,
        );
        void recordEv({ data: { event: "sync.pull_ok", ok: true, meta: { count: countPreviewChanges(applied) } } }).catch(() => undefined);
        await Promise.all([
          wb.refresh(),
          qc.invalidateQueries({ queryKey: ["saved-skills"] }),
          qc.invalidateQueries({ queryKey: ["cloud-sync-status"] }),
        ]);
      }
      setPending(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "执行同步失败");
    } finally {
      setBusy("");
    }
  };

  const st = syncQ.data;
  const tel = telQ.data;

  return (
    <section className="space-y-4 rounded-2xl border border-border bg-card p-5" aria-label="多设备协同与整库迁移">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
          <Cloud className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">多设备同步与整库迁移</h2>
          <p className="text-sm text-muted-foreground">
            6 类核心业务资产（知识库、SOP 与版本、Skill、记忆偏好、任务与成果、冲突裁决）跨端状态自动收敛对齐；绝不含 API Key、登录会话或设备密钥。
          </p>
        </div>
      </div>

      {/* 本机版专属：云端 OAuth 同步 */}
      {st?.supported && (
        <div className="space-y-3 rounded-xl border border-border/80 bg-muted/30 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              <span>云端工作台 OAuth 同步</span>
              <span className={`rounded-full px-2 py-0.5 text-xs ${st.connected ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                {st.connected ? "已授权连接" : "未连接"}
              </span>
            </div>
            {st.connected && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!!busy}
                onClick={async () => {
                  await disconnect();
                  await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
                  toast.success("已断开本机云同步授权");
                }}
              >
                <Unlink className="size-3.5" />
                断开云端
              </Button>
            )}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder={st.defaultCloudUrl}
              aria-label="云端工作台地址"
              className="flex-1 bg-background"
            />
            <Button variant="outline" size="sm" disabled={!!busy || !urlInput.trim()} onClick={() => void handleSaveUrl()}>
              保存地址
            </Button>
          </div>

          {!st.connected ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" disabled={!!busy} onClick={() => void handleConnectOAuth()}>
                  <Link2 className="size-4" />
                  {busy === "oauth" ? "正在打开授权页…" : "微信登录并连接云端同步"}
                </Button>
                <span className="text-xs text-muted-foreground">
                  自动打开浏览器完成授权并回环接码（仅申请只增不删的同步权限，60 天自动续期）。
                </span>
              </div>
              {!showManual ? (
                <button
                  type="button"
                  onClick={() => setShowManual(true)}
                  className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                >
                  内置浏览器回跳没反应？手动粘贴授权链接
                </button>
              ) : (
                <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-background/80 p-2.5 sm:flex-row">
                  <Input
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                    placeholder="把云端页复制的一次性授权链接贴在这里（含 code 和 state）"
                    aria-label="手动粘贴授权链接"
                    className="h-8 flex-1 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-8 shrink-0"
                    disabled={!!busy || !manualInput.trim()}
                    onClick={() => void handleCompleteManualOAuth()}
                  >
                    {busy === "oauth-manual" ? "连接中…" : "完成连接"}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3 rounded-lg border border-border/70 bg-background/70 px-3 py-2.5">
                <label htmlFor="cloud-auto-sync" className="min-w-0">
                  <span className="block text-sm font-medium">自动双向状态同步</span>
                  <span className="block text-xs text-muted-foreground">
                    改动后 5 秒内自动先拉后推，每 60 秒后台核对更新；已确认的记忆、分类、SOP 版本与删除状态全端一致，绝不替人自动放行 AI 提议。
                  </span>
                </label>
                <Switch
                  id="cloud-auto-sync"
                  checked={st.autoSyncEnabled}
                  disabled={!!busy}
                  onCheckedChange={async (on) => {
                    await setAutoSync({ data: { enabled: on } });
                    await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
                    toast.success(on ? "已开启自动双向同步" : "已暂停自动双向同步（仍可手动点击对齐）");
                  }}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={!!busy} onClick={() => void handlePreviewBidirectional()}>
                  <RefreshCw className="size-4" />
                  {busy === "preview-bi" ? "对比双端状态中…" : "一键双向对齐"}
                </Button>
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void handlePreviewPush()}>
                  <ArrowUpFromLine className="size-4" />
                  {busy === "preview-push" ? "预检中…" : "仅推送到云端"}
                </Button>
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void handlePreviewPull()}>
                  <ArrowDownToLine className="size-4" />
                  {busy === "preview-pull" ? "预检中…" : "仅从云端拉取"}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                上次对齐：{formatTime(st.lastSyncAt)} · 推送：{formatTime(st.lastPushAt)} · 拉取：{formatTime(st.lastPullAt)}
              </p>
              {st.lastError && (
                <p className="text-xs text-amber-700 dark:text-amber-300">最近同步提示：{st.lastError}</p>
              )}
            </div>
          )}
        </div>
      )}

      {/* 通用：整库快照包导出 / 导入 */}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void handleExportZip()}>
          <Download className="size-4" />
          {busy === "export" ? "打包中…" : "导出全工作台包（.xiansuo.zip）"}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handlePickZip(f);
          }}
        />
        <Button variant="outline" size="sm" disabled={!!busy} onClick={() => fileRef.current?.click()}>
          <Upload className="size-4" />
          {busy === "preview-zip" ? "解析预览中…" : "从整库包导入恢复"}
        </Button>
      </div>

      {/* 变更预览确认框 */}
      {pending && (() => {
        const totalChanges =
          pending.kind === "bidirectional"
            ? countPreviewChanges(pending.pull) + countPreviewChanges(pending.push)
            : countPreviewChanges(pending.preview);
        return (
          <div className="space-y-3 rounded-xl border border-primary/40 bg-primary-soft/25 p-4 text-sm">
            <div className="font-medium">
              {pending.kind === "bidirectional"
                ? "确认双向状态对齐？（已确认状态单向推进不回退，并发改正文保留对比副本）"
                : pending.kind === "push"
                  ? "确认将本机状态同步到云端？（状态单向收敛，绝不把已确认退回待审）"
                  : pending.kind === "pull"
                    ? "确认从云端收敛状态到本机？（状态单向收敛，绝不把已确认退回待审）"
                    : `确认导入「${pending.filename}」？（离线整库包保守只增不删）`}
            </div>
            {pending.kind === "bidirectional" ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1 rounded-lg border border-border/60 bg-background/70 p-2.5">
                  <div className="text-xs font-medium">云端 → 本机</div>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    {formatPreviewLines(pending.pull).map((line) => (
                      <li key={`pull-${line}`}>{line}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1 rounded-lg border border-border/60 bg-background/70 p-2.5">
                  <div className="text-xs font-medium">本机 → 云端</div>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    {formatPreviewLines(pending.push).map((line) => (
                      <li key={`push-${line}`}>{line}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                {formatPreviewLines(pending.preview).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!!busy || totalChanges === 0} onClick={() => void handleConfirmPending()}>
                <RefreshCw className="size-3.5" />
                {busy === "apply" ? "同步中…" : totalChanges === 0 ? "无需变更（已完全一致）" : `确认同步（共 ${totalChanges} 项变更）`}
              </Button>
              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setPending(null)}>
                取消
              </Button>
            </div>
          </div>
        );
      })()}

      {/* 本机版专属：自动体验心跳透明开关 */}
      {tel?.supported && (
        <div className="flex items-start justify-between gap-4 border-t border-border/70 pt-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Activity className="size-4" />
            </span>
            <label htmlFor="telemetry-heartbeat" className="min-w-0">
              <span className="block text-sm font-medium">自动体验心跳统计</span>
              <span className="block text-xs text-muted-foreground">
                每 15 分钟自动定期上报脱敏交互轨迹（页面路径、功能成败码、耗时与资产计数），用于定位产品卡点；绝不上传资料正文、客户姓名、对话文本或密钥。
              </span>
              <span className="mt-1 block text-[11px] text-muted-foreground/80">
                匿名实例：{tel.installId.slice(0, 8)} · 待上报事件：{tel.queuedEvents} 条 · 上次心跳：{formatTime(tel.lastHeartbeatAt)}
              </span>
            </label>
          </div>
          <Switch
            id="telemetry-heartbeat"
            checked={tel.enabled}
            onCheckedChange={async (on) => {
              await setTelemetry({ data: { enabled: on } });
              await qc.invalidateQueries({ queryKey: ["telemetry-status"] });
              toast.success(on ? "已开启自动体验心跳" : "已关闭并清空本地心跳队列");
            }}
          />
        </div>
      )}
    </section>
  );
}
