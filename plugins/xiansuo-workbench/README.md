# 线索 AI 工作台 · Antigravity 原生插件（`xiansuo-workbench`）

将工作台行为规则、`xiansuo-workbench-commander` 技能与 4 个生命周期钩子打包为 Antigravity 原生插件：

- **`SessionStart`**：毫秒级读取本机热快照（活跃任务、待确认调优数、常用 SOP 与知识库目录），开场即带工作台现场。
- **`PreInvocation`**：每轮首调用检测机主输入；仅在命中业务/增量/偏好/排期信号时在近因区动态注入 3 行防漏写约束；纯底层改代码零打扰。
- **`PostToolUse`**：记录本轮是否成功调用过 `xiansuo-ai` 写入类 MCP 工具（如 `sync_workbench_delta`、`propose_tuning_note`、`create_knowledge_file` 等）。
- **`Stop`**：若本轮命中增量信号但既未调写入工具、回复末尾也未附带「工作台同步回执」，最多拦截 1 次拉回补写或明确声明无增量。
- **`scripts/xiansuo-mcp-proxy.mjs`**：零依赖跨平台 OAuth 2.1 + PKCE 自动跳转登录代理；遇到云端工作台 `401` 未授权时自动拉起浏览器登录页并监听本机回环回调换取凭证（0600 落盘、支持 `refresh_token` 重启无感续期，免手动找配置页或复制授权码）。

> MCP 服务地址（如本机 `http://localhost:3300/mcp` 或线上域名）仍保存在你自己的 `~/.gemini/config/mcp_config.json` 中，不写死在插件源码里。

## 安装（macOS / Linux / Windows）

```bash
# 仅安装插件（沿用你现有的 mcp_config.json）
node scripts/install-agy-plugin.mjs --cleanup-legacy

# 安装插件并启用自动 OAuth 跳转代理（把地址换成你的工作台 /mcp）
node scripts/install-agy-plugin.mjs --cleanup-legacy --mcp-url https://your-workbench.example.com/mcp
```

启用或停用可在 Antigravity 设置页「Customizations / Plugins」一键切换。
