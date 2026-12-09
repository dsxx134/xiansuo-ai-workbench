---
name: xiansuo-workbench-commander
description: >-
  总控操作「线索 AI 一人公司工作台」（xiansuo-ai MCP 与本地/云端网页工作台）的权限规范与端到端执行手册。
  凡涉及操作工作台任意板块（任务清单、任务详情、业务 SOP、知识库、Skill）、同步增量口径或批量排期归类时必须先读本技能。
---

# 线索 AI 工作台总控规范与执行手册

## 一、权限与硬边界

1. **总控工作台操作权**：可直接通过 `xiansuo-ai` MCP（必要时配合浏览器操作当前工作台页面）端到端完成资料检索、草稿建卡、增量同步并回读验真，**禁止把本可代办的整理与建卡踢回给机主**。
2. **严禁直接绕过接口改库**：不手改迁移文件或直连数据库绕过引擎版本号检查。
3. **人工最终拍板红线**：以下动作绝不越权代点：
   - 确认任务理解或步骤完成；
   - 固化业务 SOP、采纳调优偏好、裁决知识库冲突、覆盖已有 Skill；
   - 永久删除任务/成果/资料；
   - 对外发布、联系客户或资金支出。

## 二、增量回写与闭环执行法

1. **先查后写**：用 `list_tasks` / `list_sops` / `list_knowledge` / `search_knowledge` / `list_tuning_notes` 对齐上下文，避免重复建卡或重复提议调优。
2. **优先单次聚合写入**：只要本轮包含机主新的业务口径、纠偏偏好、标杆样张或排期任务，调用 1 次 **`sync_workbench_delta`**（或 `post_workbench_reply` 内联 `deltas`）：
   - `knowledge_updates`：新建（`create`）或按文档 `id` 追加（`append`）；
   - `tuning_notes`：提议 `pending` 调优（写清 `target`、`rationale` 中的 WHY、`said` 中的机主原话；正向夸奖用 `signal="positive"` + `exemplar_snippet`）；
   - `task_updates`：新建待确认任务（`create`，首行 <= 40 字写清完整标题）或给现有任务补充上下文（`attach`）。
3. **显式回执 + 回读验真**：把 `sync_workbench_delta` 返回的 `receipt_markdown`（**工作台同步回执**）附在回复末尾；涉及网页批量操作时，再通过 `list_tasks` / 截图核对一致。

## 三、回报格式

- 简明大白话先给结论与唯一下一步，不堆砌原始 UUID，列表不超过 5 项；结尾附清晰的「工作台同步回执」。
