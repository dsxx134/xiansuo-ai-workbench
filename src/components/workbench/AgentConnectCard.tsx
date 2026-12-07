// 设置页“连接我的 Agent”：所有人同一个网址，复制一条命令到 Claude Code / Codex 等工具里即可；第一次连接时在浏览器里登录并点同意。
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, PlugZap } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDelete } from "./ConfirmDelete";
import { listAgentGrants, revokeAgentGrant } from "@/lib/agent-access.functions";
import { useAuth } from "@/lib/auth-context";
import { copyText } from "@/lib/clipboard";
import { MCP_PATH, PUBLIC_ORIGIN } from "@/lib/hosting";

const NAME = "workbench";
const TOOLS = [
  { id: "claude", label: "Claude Code", lines: (url: string) => [`claude mcp add --transport http ${NAME} ${url}`], after: "然后在 Claude Code 里输入 /mcp，选中它完成登录。" },
  { id: "codex", label: "Codex", lines: (url: string) => [`codex mcp add ${NAME} --url ${url}`, `codex mcp login ${NAME}`], after: "两条依次执行。" },
  { id: "other", label: "Cursor 等其它工具", lines: (url: string) => [JSON.stringify({ mcpServers: { [NAME]: { url } } }, null, 2)], after: "粘贴到该工具的 MCP 配置里（支持“远程 MCP + 浏览器登录”的工具都可以）。" },
] as const;

export function AgentConnectCard() {
  const { mode } = useAuth(); const qc = useQueryClient();
  const [url, setUrl] = useState(PUBLIC_ORIGIN ? PUBLIC_ORIGIN + MCP_PATH : "");
  useEffect(() => { if (!PUBLIC_ORIGIN) setUrl(window.location.origin + MCP_PATH); }, []);
  const [tool, setTool] = useState<(typeof TOOLS)[number]["id"]>("claude");
  const [copied, setCopied] = useState("");
  const fetchGrants = useServerFn(listAgentGrants); const revoke = useServerFn(revokeAgentGrant);
  const grants = useQuery({ queryKey: ["agent-grants"], queryFn: () => fetchGrants(), enabled: mode === "wechat" });
  const current = TOOLS.find((t) => t.id === tool) ?? TOOLS[0];
  const command = current.lines(url).join("\n");
  const copy = async (what: string, key: string) => {
    if (await copyText(what)) { setCopied(key); setTimeout(() => setCopied(""), 1500); }
    else toast.error("没复制上，请手动选中复制");
  };
  return (
    <section className="rounded-2xl border border-border bg-card p-5" aria-label="连接我的 Agent" data-testid="agent-connect">
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><PlugZap className="size-5" /></span>
        <div className="min-w-0"><h2 className="font-semibold">连接我的 Agent</h2><p className="text-sm text-muted-foreground">让 Claude Code、Codex 这类工具读你的任务、SOP、成果和知识库，也能替你新建一件事。确认、发布、花钱仍只能你本人在这里点。</p></div>
      </div>
      <div className="mt-4 flex items-center gap-2 rounded-xl bg-muted px-3 py-2 text-sm">
        <code className="min-w-0 flex-1 truncate" data-testid="agent-url">{url}</code>
        <Button size="sm" variant="ghost" aria-label="复制网址" onClick={() => void copy(url, "url")}>{copied === "url" ? <Check className="size-4" /> : <Copy className="size-4" />}</Button>
      </div>
      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="选择工具">
        {TOOLS.map((t) => <button key={t.id} role="tab" aria-selected={tool === t.id} onClick={() => setTool(t.id)} className={`rounded-full border px-3 py-1 text-sm ${tool === t.id ? "border-primary bg-primary text-primary-foreground" : "border-border hover:border-primary"}`}>{t.label}</button>)}
      </div>
      <div className="relative mt-3">
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-xl bg-foreground p-4 pr-14 text-xs leading-relaxed text-background" data-testid="agent-command">{command}</pre>
        <Button size="sm" variant="secondary" className="absolute right-2 top-2" aria-label="复制命令" onClick={() => void copy(command, "cmd")}>{copied === "cmd" ? <Check className="size-4" /> : <Copy className="size-4" />}</Button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{current.after} {mode === "local" ? "本机单人模式不用登录，连上就能用。" : mode === "wechat" ? "第一次连接会打开浏览器，用公众号验证码登录后点“同意连接”。" : "第一次连接会打开浏览器，登录后点同意。"}</p>
      {mode === "wechat" && (
        <div className="mt-4 border-t border-border pt-4">
          <h3 className="text-sm font-medium">已连接的工具</h3>
          {!grants.data?.length ? <p className="mt-1 text-sm text-muted-foreground">还没有。退出登录会同时断开全部工具。</p> : (
            <ul className="mt-2 space-y-2">
              {grants.data.map((g) => (
                <li key={g.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 text-sm">
                  <span className="min-w-0"><span className="block truncate font-medium">{g.name}</span><span className="block text-xs text-muted-foreground">最近使用 {new Date(g.lastUsedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span></span>
                  <ConfirmDelete title={`断开「${g.name}」？`} action="断开" trigger={<Button size="sm" variant="outline">断开</Button>}
                    onConfirm={async () => { await revoke({ data: { id: g.id } }); await qc.invalidateQueries({ queryKey: ["agent-grants"] }); toast.success("已断开"); return true; }}>
                    <p>会删掉：这个工具对你工作台的访问授权，它立刻不能再读取或新建任何东西。</p>
                    <p>会保留：你的任务、SOP、成果和知识库；之后可以重新连接。</p>
                  </ConfirmDelete>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
