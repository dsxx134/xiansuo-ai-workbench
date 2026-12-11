// 设置页「连接 MCP 工具」与已授权 MCP 客户端列表：管理外部入站 MCP 工具、一键复制接入命令与三步闭环协作提示词。
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDelete } from "./ConfirmDelete";
import { revokeAgentGrant } from "@/lib/agent-access.functions";
import { copyText } from "@/lib/clipboard";
import type { BridgeAgent, PublicBridgeDevice } from "@/lib/device-bridge";
import { MCP_PATH } from "@/lib/hosting";

const COLLAB_PROMPT = `每次连接本工作台干活时，必须严格走完以下三步闭环：
1. 动手前先读：查 list_skills、list_sops、list_tuning_notes 和 search_knowledge，按我已有的资料、Skill 规矩和偏好来做，不瞎猜。
2. 出了定稿或收到增量立刻存：任务步骤用 submit_step_output 交回；只要我提出任何新的业务口径、改稿偏好、排期或待办增量，优先调用一次 sync_workbench_delta（或随 post_workbench_reply 传 deltas）同时更新知识库（create/append）、提交待确认调优/样张与补充/新建任务。
3. 反问 WHY 并给回执：每次有产出或收到改稿/夸奖后反问 WHY，查重后把可复用规矩（或正向样张）提议成 pending 调优；涉及业务或增量的回合末尾必须附一段「工作台同步回执」（写清更新了哪条，或写明本轮无新增业务增量），绝不代点确认或覆盖已有 Skill。`;

interface McpToolGuide {
  id: string;
  label: string;
  command: (url: string) => string;
  note: string;
}

const TOOLS: readonly McpToolGuide[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: (url) => `claude mcp add --transport http workbench ${url}`,
    note: "然后在 Claude Code 里输入 /mcp 完成登录。",
  },
  {
    id: "codex",
    label: "Codex",
    command: (url) => `codex mcp add workbench --url ${url}\ncodex mcp login workbench`,
    note: "执行两行完成授权；本机单人模式仅需第一行。",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    command: (url) => `agy mcp add workbench --url ${url}`,
    note: "配合 Sidecar 接入后，工作台可直接拉起 Antigravity App 可见会话。",
  },
  {
    id: "other",
    label: "其它工具",
    command: (url) => JSON.stringify({ mcpServers: { workbench: { url } } }, null, 2),
    note: "把这段配置粘进 Cursor 等客户端的 MCP 配置。",
  },
];

const BIDIRECTIONAL_AGENT_IDS = new Set(["agy-app", "claude", "codex", "hermes", "agy", "deepseek"]);

export function grantMatchesAgent(grantName: string, agent: BridgeAgent): boolean {
  const g = grantName.toLowerCase();
  if (agent.id === "agy-app" || agent.id === "agy") return g.includes("antigravity") || g.includes("agy");
  if (agent.id === "claude") return g.includes("claude");
  if (agent.id === "codex") return g.includes("codex");
  if (agent.id === "hermes") return g.includes("hermes");
  if (agent.id === "deepseek") return g.includes("deepseek");
  return g.includes(agent.id.toLowerCase());
}

export { BIDIRECTIONAL_AGENT_IDS };

export function McpConnectSection({
  devices,
  grants,
  baseUrl,
  mode,
}: {
  devices: PublicBridgeDevice[];
  grants: { id: string; name: string }[];
  baseUrl: string;
  mode: string;
}) {
  const qc = useQueryClient();
  const revokeGrantFn = useServerFn(revokeAgentGrant);
  const [toolId, setToolId] = useState("claude");
  const [promptOpen, setPromptOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");

  const mcpUrl = `${baseUrl}${MCP_PATH}`;
  const activeTool = TOOLS.find((t) => t.id === toolId) ?? TOOLS[0]!;
  const mcpCommand = activeTool.command(mcpUrl);

  const copy = async (text: string, key: string) => {
    if (await copyText(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(""), 1600);
    } else {
      toast.error("没复制上，请手动选中复制");
    }
  };

  return (
    <>
      {mode === "wechat" && (
        <div className="mt-4 border-t border-border/70 pt-3.5">
          <p className="text-xs font-medium text-muted-foreground">已授权的 MCP 工具</p>
          {!grants.length ? (
            <p className="mt-1.5 text-xs text-muted-foreground">还没有已授权的 MCP 工具。</p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {grants.map((g) => {
                const matchedDev = devices.find((d) =>
                  d.agents.some((a) => a.available && grantMatchesAgent(g.name, a)),
                );
                return (
                  <li
                    key={g.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-background/60 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{g.name}</span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">MCP</span>
                      {matchedDev && (
                        <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] text-success">
                          双向（{matchedDev.name}）
                        </span>
                      )}
                    </div>
                    <ConfirmDelete
                      title={`断开「${g.name}」？`}
                      action="断开"
                      trigger={
                        <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs">
                          断开
                        </Button>
                      }
                      onConfirm={async () => {
                        await revokeGrantFn({ data: { id: g.id } });
                        await qc.invalidateQueries({ queryKey: ["agent-grants"] });
                        toast.success(`已断开「${g.name}」`);
                        return true;
                      }}
                    >
                      <p>断开后该工具会立刻失去读写工作台的权限，之后可随时重新连回。</p>
                    </ConfirmDelete>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      <div className="mt-4 space-y-2.5 border-t border-border/70 pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">连接 MCP 工具</span>
          <div className="flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs">
            <code className="min-w-0 truncate font-mono" data-testid="agent-url">
              {mcpUrl}
            </code>
            <button
              type="button"
              aria-label="复制 MCP 地址"
              onClick={() => void copy(mcpUrl, "mcp-url")}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              {copiedKey === "mcp-url" ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="选择连接工具">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === activeTool.id}
              onClick={() => setToolId(t.id)}
              className={`rounded-full px-3 py-1 text-xs transition-colors ${
                t.id === activeTool.id
                  ? "bg-primary text-primary-foreground"
                  : "border border-border bg-background text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="relative">
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-all rounded-xl bg-foreground p-3 pr-11 text-xs leading-relaxed text-background"
            data-testid="agent-command"
          >
            {mcpCommand}
          </pre>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="absolute right-1.5 top-1.5 h-7 w-7 p-0"
            aria-label="复制接入命令"
            onClick={() => void copy(mcpCommand, "mcp-cmd")}
          >
            {copiedKey === "mcp-cmd" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {activeTool.note}
            {mode !== "wechat" ? " 本机单人模式免登录直连。" : ""}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-[11px]"
              onClick={() => void copy(COLLAB_PROMPT, "collab-prompt")}
            >
              {copiedKey === "collab-prompt" ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copiedKey === "collab-prompt" ? "已复制" : "复制协作提示词"}
            </Button>
            <button
              type="button"
              onClick={() => setPromptOpen((v) => !v)}
              className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {promptOpen ? "收起" : "查看"}
            </button>
          </div>
        </div>

        {promptOpen && (
          <pre
            className="overflow-x-auto whitespace-pre-wrap rounded-xl bg-muted p-3 text-xs leading-relaxed text-foreground"
            data-testid="agent-collab-prompt"
          >
            {COLLAB_PROMPT}
          </pre>
        )}
      </div>
    </>
  );
}
