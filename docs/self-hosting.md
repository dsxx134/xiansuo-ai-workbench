# 在自己电脑上运行（本机单人版）

适合：想把数据留在自己电脑上、自己配 AI 接口的人。本机模式不用登录，只给机主一个人用。

## 需要准备

| 东西 | 说明 |
| --- | --- |
| Node.js 22 或更新 | 运行工作台 |
| PostgreSQL 15 或更新 | 存任务、SOP、成果、知识库文字 |
| 一个 OpenAI 兼容的 AI 接口 | 地址、密钥、模型名三样。模型厂商的接口、中转服务、把本机客户端桥接成接口的工具都可以，只要支持 `/chat/completions` 的流式输出 |

模型要求：能按要求输出 JSON。程序会校验每次输出，格式不对自动修正一次，再不对就暂停等你处理，不会反复重试烧额度。

## 步骤

```sh
git clone <本仓库地址> && cd xiansuo-ai-workbench
npm install
cp .env.example .env          # 按里面的说明填：本机模式、数据库地址、AI 接口

# 建库（库和账号先在 PostgreSQL 里建好；账号需要 CREATEROLE 权限，脚本要建几个内部角色）
node --env-file=.env scripts/selfhost-migrate.mjs

# 构建并启动（Windows 用 set 或 $env: 设置同名变量）
NITRO_PRESET=node-server npm run build
HOST=127.0.0.1 PORT=3300 node --env-file=.env .output/server/index.mjs
```

打开 http://127.0.0.1:3300 。检查是否正常：http://127.0.0.1:3300/api/public/health 应返回 `"ok":true,"mode":"local","db":"ok","model":"own"`。

## 必须知道的边界

- **只监听本机地址（127.0.0.1）。** 本机模式没有登录，任何能访问到这个端口的人都等于机主。不要把它放到公网或局域网上；多人使用需要云端版。
- **只认从本机地址打开的请求。** 用别的域名或局域网地址访问、或浏览器里别的网站发来的请求都会被拒绝。确实需要时在 `.env` 的 `LOCAL_ALLOWED_HOSTS` 里写明地址，并自己负责不让别人访问到。
- **数据只在你的 PostgreSQL 里。** 自己定期备份：`pg_dump -Fc 库名 > 备份文件`；恢复用 `pg_restore`。
- **AI 费用由你的接口方收取。** 每一步 AI 工作调用一次模型；失败不会自动重跑。
- **知识库只保存文字。** 支持 txt / md / csv / json / html；原始文件不上传、不保存。
- **发布、联系客户、花钱永远需要你本人确认**，配置关不掉。
- **升级**：`git pull && npm install`，再跑一次建库脚本和构建。建库脚本可以重复运行，只会执行新增的部分。

## 出问题时

日志每行一条 JSON，默认输出到运行窗口；在 `.env` 里设 `LOG_DIR` 会同时按天写文件。常见情况：

| 现象 | 看什么 |
| --- | --- |
| 页面提示“模型服务暂时连不上 / 没有完成” | 日志里的 `model.unreachable`、`model.http_error`（带状态码）；核对 AI 接口三项配置 |
| 体检接口 `db: down` | PostgreSQL 没启动或 `DATABASE_URL` 不对 |
| 保存失败 | 日志里的 `db.failed`（带是哪张表、哪种操作） |
| 一直停在“等你确认” | 不是故障：这一步需要你点确认或补充资料 |

## 让 Claude Code、Codex 这类 Agent 工具连上你的工作台

本机单人模式下不用登录。工作台跑起来后，到“设置 → 连接我的 Agent”复制一条命令即可，例如：

```bash
claude mcp add --transport http workbench http://localhost:3000/mcp
```

Agent 可以读你的任务、SOP、成果和知识库，也可以替你新建一件事；确认、开始、发布、删除仍只能你本人在工作台里点。只在自己电脑上用就不要把端口暴露到公网。
