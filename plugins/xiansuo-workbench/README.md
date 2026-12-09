# 线索 AI 工作台 · Antigravity 原生插件（`xiansuo-workbench`）

将工作台行为规则、`xiansuo-workbench-commander` 技能与 4 个生命周期钩子打包为 Antigravity 原生插件：

- **`SessionStart`**：毫秒级读取本机热快照（活跃任务、待确认调优数、常用 SOP 与知识库目录），开场即带工作台现场。
- **`PreInvocation`**：每轮首调用检测机主输入；仅在命中业务/增量/偏好/排期信号时在近因区动态注入 3 行防漏写约束；纯底层改代码零打扰。
- **`PostToolUse`**：记录本轮是否成功调用过 `xiansuo-ai` 写入类 MCP 工具（如 `sync_workbench_delta`、`propose_tuning_note`、`create_knowledge_file` 等）。
- **`Stop`**：若本轮命中增量信号但既未调写入工具、回复末尾也未附带「工作台同步回执」，最多拦截 1 次拉回补写或明确声明无增量。

> MCP 服务地址（如本机 `http://localhost:3300/mcp` 或线上域名）仍由你自己的 `~/.gemini/config/mcp_config.json` 管理，与本插件生命周期解耦。

## 安装（macOS / Linux / Windows）

```bash
node scripts/install-agy-plugin.mjs --cleanup-legacy
```

启用或停用可在 Antigravity 设置页「Customizations / Plugins」一键切换。
