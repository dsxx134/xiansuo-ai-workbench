# 0001: Use Official Sidecar + MCP Session Takeover Instead of LLM API Proxy for Antigravity App

We chose to implement **Agent 会话接管** for **L1** (task understanding, step execution, single-card revision) and **L2** (right-side workbench & task chat) via the existing **Official Antigravity Sidecar (`agentapi`) + `xiansuo-ai` MCP** loop, with dynamic model pre-selection from `agy models` (defaulting to `gemini-4-neon-xhigh`), persisted asynchronously as `BridgeJob` entries with 1:1 **会话绑定**, while leaving **L3** high-frequency pure-JSON background helpers on the built-in model with graceful degradation when unconfigured.

## Considered Options

- **Wrap Antigravity App as an OpenAI-compatible `/v1/chat/completions` relay** behind `askJson`: rejected because turning a subscription desktop app into a headless completion proxy introduces policy/ban risk, strips Antigravity's native workspace reading and multi-step tool use, and blocks synchronously on long desktop sessions.
- **Trigger standalone fire-and-forget CLI invocations without conversation binding**: rejected because each step and follow-up message would lose context and spam desktop conversations.

## Consequences

- L1 + L2 work runs asynchronously as durable `BridgeJob` states (`queued` / `running` / `done` / `failed` / `cancelled`) so browser refreshes or mobile handoffs resume cleanly; human confirmation, SOP fixing, publishing, contacting clients, and spending remain exclusively human actions inside the workbench UI.
- Users always keep a one-click manual fallback (`本次改用内置 DeepSeek`) when the target device is offline or an external session times out (10 minutes).
- Accounts with **主 AI 引擎** set to Antigravity and zero built-in DeepSeek key can run L1 + L2 seamlessly while L3 helpers degrade gracefully.
