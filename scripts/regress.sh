#!/usr/bin/env bash
# 发布前必跑的回归：规则测试 + 三段浏览器实操（模拟模型，不花钱、不需要验证码）。
# 用法：E2E_PG_URL=postgres://用户@127.0.0.1:端口/postgres bash scripts/regress.sh
#   E2E_PG_URL       一台可以建库的 PostgreSQL；脚本新建一个一次性的库，跑完删掉。
#   REGRESS_STAGES   只跑其中几段，默认 "1 2 3 4"。改界面时常用：REGRESS_STAGES="2" 只跑主线。
#   REGRESS_KEEP=1   失败后保留一次性的库和日志，方便查。
# 段落：1 规则测试（含逐表隔离） 2 本机单人主线 3 公众号登录 + 外部 Agent 4 内嵌预览（无 Cookie）与双账号隔离
# 任一段失败：打印那一段应用日志的末尾并以非 0 退出；浏览器脚本自己会打印失败时的页面结构。
set -euo pipefail
cd "$(dirname "$0")/.."
: "${E2E_PG_URL:?请设置 E2E_PG_URL（可以建库的 PostgreSQL 地址）}"
STAGES=" ${REGRESS_STAGES:-1 2 3 4} "
APP_PORT="${E2E_APP_PORT:-8090}"; MODEL_PORT="${MOCK_MODEL_PORT:-8791}"; LOGIN_PORT="${MOCK_LOGIN_PORT:-8792}"
LOGS="${E2E_LOG_DIR:-/tmp/e2e-logs}"; mkdir -p "$LOGS"
DB="wb_e2e_$(date +%s)"; BASE="${E2E_PG_URL%/*}"; QUERY=""; case "$E2E_PG_URL" in *\?*) QUERY="?${E2E_PG_URL#*\?}";; esac
DB_URL="${BASE}/${DB}${QUERY}"
SECRET=regress-only-0123456789abcdef0123456789
MODEL_ENV=(LLM_BASE_URL="http://127.0.0.1:${MODEL_PORT}/v1" LLM_API_KEY=mock LLM_MODEL=mock)
PIDS=(); APP_PID=""; APP_LOG=""; STARTED=$(date +%s); NOW="准备"; DONE=()

want() { case "$STAGES" in *" $1 "*) return 0;; *) return 1;; esac; }
port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
need_port() { port_free "$1" || { echo "端口 $1 被占用：先停掉占用它的程序，或换端口（E2E_APP_PORT / MOCK_MODEL_PORT / MOCK_LOGIN_PORT）"; exit 1; }; }
# 起一个后台程序并记下它，退出时统一收掉。
spawn() { local log="$1"; shift; env "$@" > "$log" 2>&1 & PIDS+=("$!"); LAST_PID=$!; }
# 等体检接口真的通了才往下走；起不来就把日志末尾打出来，不让后面的浏览器脚本去撞一个没起来的服务。
wait_up() {
  local url="$1" pid="$2" log="$3"
  for _ in $(seq 1 90); do
    curl -sf "$url" >/dev/null 2>&1 && return 0
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  echo "服务没起来：$url"; tail -n 30 "$log" || true; exit 1
}
start_app() { # start_app <端口> <日志> <环境变量…>
  local port="$1" log="$2"; shift 2
  need_port "$port"
  spawn "$log" DATABASE_URL="$DB_URL" "${MODEL_ENV[@]}" "$@" npx vite dev --port "$port" --strictPort
  APP_PID=$LAST_PID; APP_LOG="$log"
  wait_up "http://localhost:${port}/api/public/health" "$APP_PID" "$log"
}
stop_app() {
  [ -n "$APP_PID" ] || return 0
  kill "$APP_PID" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$APP_PID" 2>/dev/null || true; APP_PID=""
}
stage() { NOW="$1"; echo; echo "== $1 =="; STAGE_AT=$(date +%s); }
passed() { DONE+=("$NOW（$(( $(date +%s) - STAGE_AT )) 秒）"); }
cleanup() {
  local code=$?
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  if [ "$code" -ne 0 ]; then
    echo; echo "!! 回归失败在：$NOW"
    [ -n "$APP_LOG" ] && [ -f "$APP_LOG" ] && { echo "-- 应用日志末尾（$APP_LOG）--"; tail -n 25 "$APP_LOG" || true; }
    echo "日志目录：$LOGS"
  fi
  if [ "$code" -ne 0 ] && [ "${REGRESS_KEEP:-}" = "1" ]; then echo "保留了一次性的库：$DB"
  else psql "$E2E_PG_URL" -qc "DROP DATABASE IF EXISTS ${DB} WITH (FORCE)" >/dev/null 2>&1 || true; fi
  exit "$code"
}
trap cleanup EXIT

psql "$E2E_PG_URL" -qc "CREATE DATABASE ${DB}"
DATABASE_URL="$DB_URL" node scripts/selfhost-migrate.mjs >/dev/null

if want 1; then
  stage "1 规则测试（含数据库隔离、Schema 对齐与开源导出体检）"
  node scripts/check-schema-parity.mjs
  if [ -f scripts/public-export.mjs ]; then
    PUB_TMP="/tmp/xiansuo-regress-pub-$$"
    node scripts/public-export.mjs "$PUB_TMP" >/dev/null
    rm -rf "$PUB_TMP"
  fi
  SELFHOST_TEST_DATABASE_URL="$DB_URL" npx vitest run --maxWorkers=2
  passed
fi

if want 2 || want 3 || want 4; then
  need_port "$MODEL_PORT"
  spawn "$LOGS/model.log" MOCK_MODEL_PORT="$MODEL_PORT" node e2e/mock-model.mjs
fi

if want 2; then
  stage "2 浏览器主线（本机单人模式 + 模拟模型）"
  start_app "$APP_PORT" "$LOGS/app-local.log" AUTH_MODE=local VITE_AUTH_MODE=local
  E2E_BASE_URL="http://localhost:${APP_PORT}" E2E_OUT="$LOGS/shots" python3 e2e/main_flow.py
  # 本机单人模式：外部 Agent 不用授权，直接能列出工具。
  MCP="http://localhost:${APP_PORT}/mcp"; MCP_H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
  curl -sf -X POST "$MCP" "${MCP_H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q create_task || { echo "本机 /mcp 列不出工具"; exit 1; }
  # 浏览器里别的网站冒充不了机主：带着别处来源的请求读不到任何数据；不带来源的命令行客户端照常可用。
  CALL='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tasks","arguments":{}}}'
  curl -s -X POST "$MCP" "${MCP_H[@]}" -d "$CALL" | grep -q '"text":"\[' || { echo "本机 /mcp 正常调用失败"; exit 1; }
  curl -s -X POST "$MCP" "${MCP_H[@]}" -H 'sec-fetch-site: cross-site' -d "$CALL" | grep -Eq '没有认出你的身份|not allowed|Blocked request' || { echo "别的网站的请求没有被拒绝"; exit 1; }
  curl -s -X POST "$MCP" "${MCP_H[@]}" -H 'host: evil.example' -d "$CALL" | grep -Eq '没有认出你的身份|not allowed|Blocked request' || { echo "经别的域名进来的请求没有被拒绝"; exit 1; }
  echo "本机模式：/mcp 可直接使用；别的网站和别的域名调不动"
  stop_app; passed
fi

# 第 3、4 段只在带公众号登录代码的私有版里跑；公开版没有这部分，自动跳过。
HAS_WECHAT=0; [ -f src/cloud/oauth-server.server.ts ] && grep -q SignJWT src/cloud/oauth-server.server.ts && HAS_WECHAT=1
if [ "$HAS_WECHAT" = 1 ] && { want 3 || want 4; }; then
  need_port "$LOGIN_PORT"
  spawn "$LOGS/login.log" MOCK_LOGIN_PORT="$LOGIN_PORT" node e2e/mock-login.mjs
  WECHAT_ENV=(AUTH_MODE=wechat VITE_AUTH_MODE=wechat SESSION_SECRET="$SECRET" WECHAT_LOGIN_URL="http://127.0.0.1:${LOGIN_PORT}/login")
  if want 3 && [ -f e2e/agent_flow.py ]; then
    stage "3 外部 Agent 接入（公众号登录方式 + 模拟登录服务）"
    PORT=$((APP_PORT + 1))
    start_app "$PORT" "$LOGS/app-agent.log" "${WECHAT_ENV[@]}" VITE_PUBLIC_URL="http://localhost:${PORT}"
    E2E_BASE_URL="http://localhost:${PORT}" python3 e2e/agent_flow.py
    stop_app; passed
  fi
  if want 4 && [ -f e2e/preview_iframe_flow.py ]; then
    stage "4 内嵌预览（拦截 Cookie）全流程与双账号隔离"
    PORT=$((APP_PORT + 2))
    start_app "$PORT" "$LOGS/app-preview.log" "${WECHAT_ENV[@]}" VITE_PUBLIC_URL="http://localhost:${PORT}" PREVIEW_SESSION_HOSTS="localhost:${PORT}"
    E2E_BASE_URL="http://localhost:${PORT}" E2E_DB_URL="$DB_URL" E2E_OUT="$LOGS/shots" python3 e2e/preview_iframe_flow.py
    stop_app; passed
  fi
fi

NOW="收尾"
echo; echo "== 回归通过（共 $(( $(date +%s) - STARTED )) 秒）=="
for d in "${DONE[@]:-}"; do [ -n "$d" ] && echo "  ✓ $d"; done
[ "${#DONE[@]}" -gt 0 ] || { echo "一段都没跑：检查 REGRESS_STAGES"; exit 1; }
