#!/usr/bin/env bash
# 发布前必跑的回归：单元测试 + 本机单人模式下的浏览器主线（模拟模型，不花钱、不需要验证码）。
# 用法：E2E_PG_URL=postgres://用户@127.0.0.1:端口/postgres bash scripts/regress.sh
# E2E_PG_URL 指向一台可以建库的 PostgreSQL；脚本会新建一个一次性的库，跑完删掉。
set -euo pipefail
cd "$(dirname "$0")/.."
: "${E2E_PG_URL:?请设置 E2E_PG_URL（可以建库的 PostgreSQL 地址）}"
APP_PORT="${E2E_APP_PORT:-8090}"; MODEL_PORT="${MOCK_MODEL_PORT:-8791}"
DB="wb_e2e_$(date +%s)"; BASE="${E2E_PG_URL%/*}"; QUERY=""; case "$E2E_PG_URL" in *\?*) QUERY="?${E2E_PG_URL#*\?}";; esac
DB_URL="${BASE}/${DB}${QUERY}"
psql "$E2E_PG_URL" -qc "CREATE DATABASE ${DB}"
cleanup() { kill "${APP_PID:-}" "${MODEL_PID:-}" "${LOGIN_PID:-}" 2>/dev/null || true; psql "$E2E_PG_URL" -qc "DROP DATABASE IF EXISTS ${DB} WITH (FORCE)" || true; }
trap cleanup EXIT
DATABASE_URL="$DB_URL" node scripts/selfhost-migrate.mjs >/dev/null

echo "== 1/3 单元测试（含数据库隔离与删除）=="
SELFHOST_TEST_DATABASE_URL="$DB_URL" npx vitest run --maxWorkers=2

echo "== 2/3 浏览器主线（本机单人模式 + 模拟模型）=="
MOCK_MODEL_PORT="$MODEL_PORT" node e2e/mock-model.mjs > /tmp/e2e-model.log 2>&1 & MODEL_PID=$!
AUTH_MODE=local VITE_AUTH_MODE=local DATABASE_URL="$DB_URL" LLM_BASE_URL="http://127.0.0.1:${MODEL_PORT}/v1" LLM_API_KEY=mock LLM_MODEL=mock \
  npx vite dev --port "$APP_PORT" --strictPort > /tmp/e2e-app.log 2>&1 & APP_PID=$!
for _ in $(seq 1 60); do curl -sf "http://localhost:${APP_PORT}/api/public/health" >/dev/null && break; sleep 1; done
E2E_BASE_URL="http://localhost:${APP_PORT}" python3 e2e/main_flow.py
# 本机单人模式：外部 Agent 不用授权，直接能列出工具。
curl -sf -X POST "http://localhost:${APP_PORT}/mcp" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q create_task
echo "本机模式的 /mcp 可直接使用"
# 浏览器里别的网站冒充不了机主：带着别处来源的请求读不到任何数据；不带来源的命令行客户端照常可用。
CALL='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tasks","arguments":{}}}'
MCP_H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
curl -s -X POST "http://localhost:${APP_PORT}/mcp" "${MCP_H[@]}" -d "$CALL" | grep -q '"text":"\[' || { echo "本机 /mcp 正常调用失败"; exit 1; }
curl -s -X POST "http://localhost:${APP_PORT}/mcp" "${MCP_H[@]}" -H 'sec-fetch-site: cross-site' -d "$CALL" | grep -Eq '没有认出你的身份|not allowed|Blocked request' || { echo "别的网站的请求没有被拒绝"; exit 1; }
curl -s -X POST "http://localhost:${APP_PORT}/mcp" "${MCP_H[@]}" -H 'host: evil.example' -d "$CALL" | grep -Eq '没有认出你的身份|not allowed|Blocked request' || { echo "经别的域名进来的请求没有被拒绝"; exit 1; }
echo "本机模式：别的网站和别的域名调不动 /mcp"
kill "$APP_PID" 2>/dev/null || true

if [ -f e2e/agent_flow.py ] && [ -f src/cloud/oauth-server.server.ts ] && grep -q SignJWT src/cloud/oauth-server.server.ts; then
  echo "== 3/3 外部 Agent 接入（公众号登录方式 + 模拟登录服务）=="
  AGENT_PORT=$((APP_PORT + 1)); LOGIN_PORT="${MOCK_LOGIN_PORT:-8792}"
  MOCK_LOGIN_PORT="$LOGIN_PORT" node e2e/mock-login.mjs > /tmp/e2e-login.log 2>&1 & LOGIN_PID=$!
  AUTH_MODE=wechat VITE_AUTH_MODE=wechat VITE_PUBLIC_URL="http://localhost:${AGENT_PORT}" SESSION_SECRET=regress-only-0123456789abcdef0123456789 WECHAT_LOGIN_URL="http://127.0.0.1:${LOGIN_PORT}/login" \
    DATABASE_URL="$DB_URL" LLM_BASE_URL="http://127.0.0.1:${MODEL_PORT}/v1" LLM_API_KEY=mock LLM_MODEL=mock npx vite dev --port "$AGENT_PORT" --strictPort > /tmp/e2e-agent-app.log 2>&1 & APP_PID=$!
  for _ in $(seq 1 60); do curl -sf "http://localhost:${AGENT_PORT}/api/public/health" >/dev/null && break; sleep 1; done
  E2E_BASE_URL="http://localhost:${AGENT_PORT}" python3 e2e/agent_flow.py
  kill "$APP_PID" 2>/dev/null || true

  if [ -f e2e/preview_iframe_flow.py ]; then
    echo "== 4/4 内嵌预览 iframe 拦截 Cookie 全流程与双账号隔离 =="
    PREVIEW_PORT=$((APP_PORT + 2))
    AUTH_MODE=wechat VITE_AUTH_MODE=wechat VITE_PUBLIC_URL="http://localhost:${PREVIEW_PORT}" PREVIEW_SESSION_HOSTS="localhost:${PREVIEW_PORT}" SESSION_SECRET=regress-only-0123456789abcdef0123456789 WECHAT_LOGIN_URL="http://127.0.0.1:${LOGIN_PORT}/login" \
      DATABASE_URL="$DB_URL" LLM_BASE_URL="http://127.0.0.1:${MODEL_PORT}/v1" LLM_API_KEY=mock LLM_MODEL=mock npx vite dev --port "$PREVIEW_PORT" --strictPort > /tmp/e2e-preview-app.log 2>&1 & APP_PID=$!
    for _ in $(seq 1 60); do curl -sf "http://localhost:${PREVIEW_PORT}/api/public/health" >/dev/null && break; sleep 1; done
    E2E_BASE_URL="http://localhost:${PREVIEW_PORT}" E2E_DB_URL="$DB_URL" python3 e2e/preview_iframe_flow.py
  fi
fi
echo "== 回归全部通过 =="
