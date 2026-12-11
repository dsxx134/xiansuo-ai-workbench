import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { PlugZap, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { clientCapabilities } from "@/lib/edition";

// Lovable Cloud 账号方式下，外部 Agent 工具第一次连接时的确认页（公众号登录方式用 /oauth/authorize）。
interface Details { client?: { name?: string } | null; redirect_url?: string; redirect_to?: string }
type Answer = { data: Details | null; error: { message: string } | null };
interface OAuthApi { getAuthorizationDetails(id: string): Promise<Answer>; approveAuthorization(id: string): Promise<Answer>; denyAuthorization(id: string): Promise<Answer> }
const oauth = () => (supabase.auth as unknown as { oauth: OAuthApi }).oauth;

export const Route = createFileRoute("/.lovable/oauth/consent")({
  ssr: false,
  validateSearch: (s: Record<string, unknown>) => ({ authorization_id: typeof s["authorization_id"] === "string" ? s["authorization_id"] : "" }),
  beforeLoad: async ({ search, location }) => {
    if (!clientCapabilities().isCloud) throw new Error("这个工作台不使用这种授权方式");
    if (!search.authorization_id) throw new Error("缺少授权编号，请回到 Agent 工具里重新发起连接");
    const { data } = await supabase.auth.getSession();
    if (!data.session) throw redirect({ to: "/auth", search: { next: location.pathname + location.searchStr } });
  },
  loader: async ({ location }) => {
    const id = new URLSearchParams(location.searchStr).get("authorization_id") ?? "";
    const { data, error } = await oauth().getAuthorizationDetails(id);
    if (error) throw new Error(error.message);
    const immediate = data?.redirect_url ?? data?.redirect_to;
    if (immediate && !data?.client) throw redirect({ href: immediate });
    return data;
  },
  head: () => ({ meta: [{ title: "连接 Agent · 线索 AI" }, { name: "robots", content: "noindex" }] }),
  component: Consent,
  errorComponent: ({ error }: { error: unknown }) => (
    <div role="alert" className="mx-auto mt-10 max-w-md rounded-2xl border border-border bg-card p-6"><h1 className="text-lg font-semibold">这次连接没有通过核对</h1><p className="mt-2 text-sm text-muted-foreground">{error instanceof Error ? error.message : "请回到 Agent 工具里重新发起连接。"}</p></div>
  ),
});

function Consent() {
  const details = Route.useLoaderData();
  const { authorization_id } = Route.useSearch();
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const name = details?.client?.name ?? "一个 Agent 工具";
  const decide = async (approve: boolean) => {
    setBusy(true); setError("");
    const { data, error } = approve ? await oauth().approveAuthorization(authorization_id) : await oauth().denyAuthorization(authorization_id);
    const target = data?.redirect_url ?? data?.redirect_to;
    if (error || !target) { setBusy(false); setError(error?.message ?? "没有拿到回跳地址，请回到 Agent 工具里重新发起连接。"); return; }
    window.location.href = target;
  };
  return (
    <div className="mx-auto mt-10 max-w-md rounded-2xl border border-border bg-card p-6" data-testid="agent-consent">
      <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-primary-soft text-primary"><PlugZap className="size-6" /></span>
      <h1 className="mt-4 text-center text-xl font-semibold">让「{name}」连接你的工作台？</h1>
      <ul className="mt-5 space-y-2 text-sm">
        <li className="flex gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>它可以：查看你的任务、SOP、成果、知识库与 Skill；新建待确认任务、认领并提交步骤草稿、起草试跑 SOP、整理知识库与提交待审调优建议。</span></li>
        <li className="flex gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>它不能：替你确认任何一步、固化 SOP 或采纳调优，也不能发布、联系客户、花钱或彻底删除数据。</span></li>
      </ul>
      {error && <p role="alert" className="mt-3 rounded-lg bg-muted p-3 text-sm">{error}</p>}
      <div className="mt-5 grid grid-cols-2 gap-3">
        <Button variant="outline" disabled={busy} onClick={() => void decide(false)}>拒绝</Button>
        <Button disabled={busy} onClick={() => void decide(true)}>同意连接</Button>
      </div>
    </div>
  );
}
