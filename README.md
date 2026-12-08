# 线索 AI 工作台（本机单人版）

适合把业务资料和记录留在自己电脑上、自配 OpenAI 兼容模型接口的个人与小团队使用。本机模式不用登录，只给机主本人使用。

包含：通用业务执行底座（理解对齐 → 确认 → 逐步执行 → 人工把关 → 成果沉淀）、业务 SOP、知识库（支持多格式文档与仓外自动备份镜像）、Skill、右侧 AI 助手与外部 Agent MCP 接入。

## 需要准备

- **Node.js 22 或更新版本**
- **一个 OpenAI 兼容的 AI 接口**：接口地址、API Key、模型名三项（模型厂商官方接口、中转服务或本机桥接工具均可，支持 `/chat/completions` 流式输出与 JSON 输出）

## 最快上手（推荐：零装 PostgreSQL，内置数据库一键启动）

```bash
git clone https://github.com/dsxx134/xiansuo-ai-workbench.git
cd xiansuo-ai-workbench
npm install
cd electron && npm install && cd ..
npm run dev:local
```

启动后在浏览器打开 `http://127.0.0.1:3300`：

1. 进入左下角 **设置 → 模型配置**，填写接口地址、模型名和 API Key；
2. 点击 **测试连接** 通过后，再点击 **保存配置**（密钥加密保存在本机用户配置目录，不会写进代码仓库）。

> 数据库与配置默认保存在代码目录外的 `~/.config/xiansuo-workbench`（可通过环境变量 `XIANSHUO_DATA_DIR` 自定义），重新拉取源码也不会丢失数据。

## 后续升级

```bash
git pull
npm install
cd electron && npm install && cd ..
npm run dev:local
```

## 外接自有 PostgreSQL 生产部署

如果你已有 PostgreSQL 15+ 并希望以生产构建方式运行，请看 [docs/self-hosting.md](docs/self-hosting.md)。

## 使用边界与说明

- **仅监听本机 `127.0.0.1`**：本机模式无登录校验，请勿将其直接暴露到公网或局域网。
- **多格式文档解析**：知识库与任务补充支持 TXT / Markdown / PDF / Word / Excel / CSV / JSON / HTML 解析。
- **图片文字识别**：优先调用你已配置的多模态看图模型；macOS 额外支持本机系统免费 Vision OCR 兜底，Windows 传图需配置支持看图的模型。
- **外部 Agent 接入（MCP）**：工作台启动后，Claude Code、Codex 等客户端可直接连接 `http://127.0.0.1:3300/mcp` 读取任务、SOP、成果与知识库或发起待确认任务；发布、联系客户、花钱等关键操作仍只能由你本人在页面确认。
