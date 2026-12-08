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
const COLLAB_PROMPT = `每次连接本工作台干活时，必须严格走完以下三步闭环：
1. 动手前先读：查 list_skills、list_sops、list_tuning_notes 和 search_knowledge，按我已有的资料、Skill 规矩和偏好来做，不瞎猜。
2. 出了定稿立刻存：任务步骤用 submit_step_output 交回；独立产出（文案、公告、方案、链接汇总等）立刻用 create_knowledge_file / update_knowledge_file 存进知识库对应目录。
3. 每步有产出或收到我改稿/纠偏后，强制反问一次 WHY（“我为什么要这么写 / 为什么机主这么改？”）：先用 list_skills 和 list_tuning_notes 查重，再调用 propose_tuning_note 把可复用的规矩、写法或避坑点提议成待确认记录（target 选 skill / preference / sop / knowledge，rationale 写清 WHY，said 保留我的原话），留给我自己在工作台一键采纳固化；绝不未经确认直接覆盖我已有的 Skill 或代点确认。`;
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
      <div className="mt-4 border-t border-border pt-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">强制协作提示词（建议粘进 Agent 全局规则）</h3>
            <p className="text-xs text-muted-foreground">让外部 Agent 每次交完产出后主动存进知识库，并反问一次 WHY 沉淀进 Skill 或记忆偏好。</p>
          </div>
          <Button size="sm" variant="outline" aria-label="复制协作提示词" onClick={() => void copy(COLLAB_PROMPT, "prompt")}>{copied === "prompt" ? <Check className="size-4" /> : <Copy className="size-4" />}</Button>
        </div>
        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-xl bg-muted p-3 text-xs leading-relaxed text-foreground" data-testid="agent-collab-prompt">{COLLAB_PROMPT}</pre>
      </div>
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
