// 本机版专属“模型配置”卡片：仅在 AUTH_MODE=local 时展示。
// 用户填写接口地址、模型名与密钥 → 先点「测试连接」通过 → 解锁「保存配置」；界面只展示密钥末 4 位。
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, Eye, EyeOff, KeyRound, Loader2, ShieldCheck, Trash2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDelete } from "./ConfirmDelete";
import { useAuth } from "@/lib/auth-context";
import { MODEL_PRESETS, type LocalModelProvider, type LocalModelStatus, type ModelTestResult } from "@/lib/local-model-config";
import { clearLocalModelFn, getLocalModelStatusFn, saveLocalModelFn, testLocalModelFn } from "@/lib/local-settings.functions";

export function useLocalModelStatus() {
  const { mode, user } = useAuth();
  const fetchStatus = useServerFn(getLocalModelStatusFn);
  return useQuery<LocalModelStatus>({
    queryKey: ["local-model-status"],
    queryFn: () => fetchStatus(),
    enabled: mode === "local" && Boolean(user),
    staleTime: 30_000,
  });
}

export function LocalModelCard() {
  const { mode } = useAuth();
  const qc = useQueryClient();
  const { data: status, isLoading } = useLocalModelStatus();
  const testModel = useServerFn(testLocalModelFn);
  const saveModel = useServerFn(saveLocalModelFn);
  const clearModel = useServerFn(clearLocalModelFn);

  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<LocalModelProvider>("deepseek");
  const [baseUrl, setBaseUrl] = useState(MODEL_PRESETS[0]!.baseUrl);
  const [model, setModel] = useState(MODEL_PRESETS[0]!.defaultModel);
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);

  useEffect(() => {
    if (!status) return;
    if (!status.configured) setEditing(true);
    if (status.configured && !editing) {
      setProvider(status.provider);
      setBaseUrl(status.baseUrl);
      setModel(status.model);
    }
  }, [status, editing]);

  if (mode !== "local") return null;

  const preset = MODEL_PRESETS.find((p) => p.id === provider) ?? MODEL_PRESETS[0]!;
  const invalidateTest = () => setTestResult(null);

  const pickPreset = (next: LocalModelProvider) => {
    const p = MODEL_PRESETS.find((x) => x.id === next) ?? MODEL_PRESETS[0]!;
    setProvider(next);
    if (p.baseUrl) setBaseUrl(p.baseUrl);
    if (p.defaultModel) setModel(p.defaultModel);
    invalidateTest();
  };

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testModel({ data: { provider, baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim() } });
      setTestResult(res);
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "测试连接失败，请核对填写内容。";
      setTestResult({ ok: false, code: "bad_request", message: msg, status: null });
      toast.error(msg);
    } finally {
      setTesting(false);
    }
  };

  const runSave = async () => {
    if (!testResult?.ok) return;
    setSaving(true);
    try {
      const next = await saveModel({
        data: { provider, baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim(), testToken: testResult.testToken },
      });
      qc.setQueryData(["local-model-status"], next);
      setApiKey("");
      setShowKey(false);
      setTestResult(null);
      setEditing(false);
      toast.success("模型密钥已加密保存到本机");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存失败，请重新测试连接后再保存。");
    } finally {
      setSaving(false);
    }
  };

  const runClear = async () => {
    try {
      const next = await clearModel();
      qc.setQueryData(["local-model-status"], next);
      setApiKey("");
      setTestResult(null);
      setEditing(!next.configured);
      toast.success("已清除本机保存的模型密钥");
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "清除失败");
      return false;
    }
  };

  const canTest = Boolean(baseUrl.trim() && model.trim() && apiKey.trim()) && !testing && !saving;
  const canSave = Boolean(testResult?.ok) && !testing && !saving;
  const providerLabel = MODEL_PRESETS.find((p) => p.id === status?.provider)?.label ?? "自定义端点";

  return (
    <section id="model-config" className="rounded-2xl border border-border bg-card p-5" aria-label="模型配置" data-testid="local-model-card">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><KeyRound className="size-5" /></span>
          <div className="min-w-0">
            <h2 className="font-semibold">模型与密钥（本机）</h2>
            <p className="text-sm text-muted-foreground">使用你自己的模型 API Key，仅加密保存在本机，不会上传到任何服务器。</p>
          </div>
        </div>
        {!isLoading && status?.configured && !editing && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success-soft px-2.5 py-1 text-xs font-medium text-success">
            <ShieldCheck className="size-3.5" />已配置
          </span>
        )}
      </div>

      {isLoading ? (
        <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取本机模型状态…</p>
      ) : status?.configured && !editing ? (
        <div className="mt-4 rounded-xl border border-border bg-muted/40 p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{providerLabel} · <span className="font-mono text-xs">{status.model}</span></p>
              <p className="truncate text-xs text-muted-foreground">接口：{status.baseUrl}</p>
              <p className="text-xs text-muted-foreground">
                密钥：****{status.keyLast4 || "****"} · {status.storageNote}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => { setProvider(status.provider); setBaseUrl(status.baseUrl); setModel(status.model); setApiKey(""); setTestResult(null); setEditing(true); }}>更换配置</Button>
              {status.source === "file" && (
                <ConfirmDelete title="清除本机保存的模型密钥？" action="确认清除" onConfirm={runClear}
                  trigger={<Button size="sm" variant="outline" className="text-destructive"><Trash2 className="size-3.5" />清除</Button>}>
                  <p>会删掉：本机保存的模型密钥文件。清除后 AI 步骤将暂停，直到你重新配置。</p>
                  <p>会保留：你的全部任务、成果、SOP 和知识库资料。</p>
                </ConfirmDelete>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="选择服务商预设">
            {MODEL_PRESETS.map((p) => (
              <button key={p.id} type="button" role="radio" aria-checked={provider === p.id} onClick={() => pickPreset(p.id)}
                className={`rounded-full border px-3 py-1 text-sm transition-colors ${provider === p.id ? "border-primary bg-primary text-primary-foreground" : "border-border hover:border-primary"}`}>
                {p.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{preset.hint}</p>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">接口地址（Base URL）</span>
              <Input value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); invalidateTest(); }} placeholder="https://api.deepseek.com/v1" autoComplete="off" />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">模型名称</span>
              <Input value={model} onChange={(e) => { setModel(e.target.value); invalidateTest(); }} placeholder="deepseek-chat" autoComplete="off" />
            </label>
          </div>

          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">API Key</span>
            <div className="relative">
              <Input type={showKey ? "text" : "password"} value={apiKey} onChange={(e) => { setApiKey(e.target.value); invalidateTest(); }}
                placeholder="sk-..." className="pr-10" autoComplete="new-password" />
              <button type="button" aria-label={showKey ? "隐藏密钥" : "显示密钥"} onClick={() => setShowKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
          </label>

          {testResult && (
            <div role="status" className={`flex items-start gap-2 rounded-xl border p-3 text-sm ${testResult.ok ? "border-success/40 bg-success-soft text-success" : "border-attention/50 bg-attention-soft text-attention-foreground"}`}>
              {testResult.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <XCircle className="mt-0.5 size-4 shrink-0" />}
              <p className="min-w-0 flex-1">{testResult.message}</p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={!canTest} onClick={() => void runTest()}>
              {testing && <Loader2 className="size-4 animate-spin" />}测试连接
            </Button>
            <Button type="button" disabled={!canSave} onClick={() => void runSave()}>
              {saving && <Loader2 className="size-4 animate-spin" />}保存配置
            </Button>
            {status?.configured && (
              <Button type="button" variant="ghost" onClick={() => { setEditing(false); setApiKey(""); setTestResult(null); }}>取消</Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">安全规则：需先点击「测试连接」通过后才能保存；测试失败不会自动重试；保存后界面不再展示明文密钥。</p>
        </div>
      )}
    </section>
  );
}