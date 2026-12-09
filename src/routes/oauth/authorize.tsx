import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Check, Copy, PlugZap, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { WechatSignIn } from "@/cloud/WechatSignIn";
import { decideAuthorizeRequest, getAuthorizeRequest } from "@/lib/agent-access.functions";
import { useAuth } from "@/lib/auth-context";
import { copyText } from "@/lib/clipboard";

const text = (v: unknown) => (typeof v === "string" ? v : "");
// 外部 Agent 工具第一次连接时打开的页面：先登录，再由本人点“同意”。
export const Route = createFileRoute("/oauth/authorize")({
  ssr: false,
  validateSearch: (s: Record<string, unknown>) => ({
    client_id: text(s["client_id"]), redirect_uri: text(s["redirect_uri"]), response_type: text(s["response_type"]), code_challenge: text(s["code_challenge"]),
    code_challenge_method: text(s["code_challenge_method"]), state: text(s["state"]), resource: text(s["resource"]),
  }),
  head: () => ({ meta: [{ title: "连接 Agent · 线索 AI" }, { name: "robots", content: "noindex" }] }),
  component: AuthorizePage,
});

function AuthorizePage() {
  const params = Route.useSearch();
  const { user, ready } = useAuth();
  const describe = useServerFn(getAuthorizeRequest); const decide = useServerFn(decideAuthorizeRequest);
  const request = useQuery({ queryKey: ["oauth-authorize", params], queryFn: () => describe({ data: params }), retry: false });
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const [manualRedirect, setManualRedirect] = useState(""); const [showManual, setShowManual] = useState(false); const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!manualRedirect) return;
    const t = setTimeout(() => setShowManual(true), 1200);
    return () => clearTimeout(t);
  }, [manualRedirect]);
  const answer = async (approve: boolean) => {
    setBusy(true); setError(""); setManualRedirect(""); setShowManual(false);
    try {
      const r = await decide({ data: { params, approve } });
      if (approve && request.data?.ok && request.data.mode === "sync") setManualRedirect(r.redirect);
      window.location.href = r.redirect;
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error && !e.message.startsWith("[") ? e.message : "没有完成，请回到 Agent 工具里重新发起连接。");
    }
  };
  const box = "mx-auto mt-10 max-w-md rounded-2xl border border-border bg-card p-6";
  if (request.isPending || !ready) return <p className={`${box} text-sm text-muted-foreground`}>正在核对这次连接…</p>;
  if (request.isError || !request.data.ok) return <div className={box} role="alert"><h1 className="text-lg font-semibold">这次连接没有通过核对</h1><p className="mt-2 text-sm text-muted-foreground">{request.data && !request.data.ok ? request.data.message : "请回到 Agent 工具里重新发起连接。"}</p></div>;
  const name = request.data.clientName;
  const isSync = request.data.mode === "sync";
  return (
    <div className={box} data-testid="agent-consent">
      <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-primary-soft text-primary"><PlugZap className="size-6" /></span>
      <h1 className="mt-4 text-center text-xl font-semibold">{isSync ? `允许「${name}」与你的云端工作台同步？` : `让「${name}」连接你的工作台？`}</h1>
      {!user ? (
        <><p className="mt-2 text-center text-sm text-muted-foreground">先登录，确认是你本人。</p><WechatSignIn embedded onDone={() => undefined} /></>
      ) : (
        <>
          <ul className="mt-5 space-y-2 text-sm">
            {isSync ? (
              <>
                <li className="flex gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>它可以：推送本机 6 类业务资产（知识库、SOP、Skill、写作偏好、任务与成果）到你的云端账号，或从云端拉取到本机实现多设备协同。</span></li>
                <li className="flex gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>它不能：覆盖或删除云端已有内容（只增不删），也不含外部 Agent `/mcp` 写操作权限，且不会接触你的登录密码或本机 API Key。</span></li>
              </>
            ) : (
              <>
                <li className="flex gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>它可以：查看你的任务、SOP、成果、知识库与 Skill；新建待确认任务、认领并提交步骤草稿、起草试跑 SOP、整理知识库与提交待审调优建议。</span></li>
                <li className="flex gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>它不能：替你确认任何一步、固化 SOP 或采纳调优，也不能发布、联系客户、花钱或彻底删除数据。</span></li>
              </>
            )}
          </ul>
          <p className="mt-4 text-xs text-muted-foreground">同意后会回到 {request.data.target}。随时可以在“设置 → 连接我的 Agent”里断开。</p>
          {error && <p role="alert" className="mt-3 rounded-lg bg-muted p-3 text-sm">{error}</p>}
          {showManual && manualRedirect && (
            <div className="mt-4 space-y-2 rounded-xl border border-primary/35 bg-primary-soft/25 p-3.5 text-xs" data-testid="sync-manual-fallback">
              <p className="font-medium text-foreground">页面没有自动跳回本机？（IDE 内置浏览器通常会拦截回跳 localhost）</p>
              <p className="text-muted-foreground">点下方按钮复制一次性授权链接，回到本机设置页的「手动粘贴授权链接」粘贴即可完成连接（5 分钟内有效）：</p>
              <Button
                type="button"
                size="sm"
                className="w-full"
                onClick={async () => {
                  if (await copyText(manualRedirect)) {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }
                }}
              >
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                {copied ? "已复制授权链接，请回本机设置页粘贴" : "复制一次性授权链接"}
              </Button>
            </div>
          )}
          <div className="mt-5 grid grid-cols-2 gap-3">
            <Button variant="outline" disabled={busy} onClick={() => void answer(false)}>拒绝</Button>
            <Button disabled={busy} onClick={() => void answer(true)}>同意连接</Button>
          </div>
        </>
      )}
    </div>
  );
}
