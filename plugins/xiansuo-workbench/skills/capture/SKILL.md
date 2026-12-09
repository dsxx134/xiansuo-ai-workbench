---
name: capture
description: 随手记沉淀快捷指令：把刚丢进来的语音文字、聊天截图、新业务口径、改稿要求或临时待办，一次拆解并通过 sync_workbench_delta 写进线索 AI 工作台。
---

# `/capture` — 随手记一键沉淀进工作台

把机主这段零散输入拆成结构化增量，一次入库，不留口头账：

1. **先查重与目录**：调用 `list_knowledge_folders`（必要时 `search_knowledge` / `list_tasks`）确认归属目录，避免建重复文件或重复任务。
2. **智能分拣并一次写入**：调用 `sync_workbench_delta`，按内容性质分流：
   - **新业务事实 / 客户口径 / 案例素材** → `knowledge_updates`（新建或追加到最贴合的目录）
   - **改稿要求 / 避坑规矩 / 夸奖样张** → `tuning_notes`（只写待审，写清原话与原因；正面夸奖标 `signal: "positive"`）
   - **临时想法 / 排期 / 待办** → `task_updates`（新建任务等机主确认，或补充到已有任务）
3. **极简汇报**：用 1 张小表格列出写入了什么（类型 | 标题/摘要 | 去向），绝不代人点确认、固化或删除。
