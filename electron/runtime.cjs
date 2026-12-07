// 桌面版共享本机运行时：嵌入式 PGlite / 外接 PostgreSQL 初始化与迁移、模型连接测试与加密保存。
// 与 src/lib/local-model-config.server.ts 保持完全一致的 AES-256-GCM 密文格式与 0600 文件权限。
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const pg = require("pg");

const TOKEN_TTL_MS = 10 * 60 * 1000;
const tokenMap = new Map();

function sanitizeEnv() {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("LLM_") || key.startsWith("SUPABASE_") || key === "LOVABLE_API_KEY") {
      delete process.env[key];
    }
  }
}

function normalizeBaseUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("请填写模型接口地址（Base URL）。");
  let parsed;
  try { parsed = new URL(trimmed); } catch { throw new Error("接口地址格式不对，请填写完整的 http:// 或 https:// 地址。"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("接口地址仅支持 http:// 或 https://。");
  if (parsed.username || parsed.password) throw new Error("请把密钥填在下方密钥输入框，不要写在接口地址里。");
  return trimmed;
}

function classifyHttpError(status, detail) {
  const text = String(detail || "").slice(0, 600);
  if (status === 401 || status === 403) return { code: "invalid_key", message: "密钥无效或没有访问权限，请核对 API Key。" };
  if (status === 402 || /insufficient|balance|quota|credit|billing|欠费|余额不足/i.test(text)) return { code: "insufficient_balance", message: "账号余额不足或额度已用完，请充值后再试。" };
  if (status === 429) return { code: "rate_limited", message: "请求频率触发限流，请稍等片刻再试。" };
  if (status === 404 || /model.*not.*found|does not exist|invalid.*model|unknown model/i.test(text)) return { code: "model_not_found", message: "接口找不到这个模型名，请核对模型名称与接口地址。" };
  if (status === 400 || status === 422) return { code: "bad_request", message: "模型接口拒绝了这次请求，请核对接口地址与模型名是否正确。" };
  return { code: "unknown", message: `模型服务返回异常（HTTP ${status}），请稍后再试。` };
}

function fingerprint(input) {
  return crypto.createHash("sha256").update(`${input.provider}\0${input.baseUrl}\0${input.model}\0${input.apiKey}`).digest("hex");
}

async function testModelConnection(raw) {
  const provider = ["deepseek", "openai_compat", "custom"].includes(raw?.provider) ? raw.provider : "custom";
  const baseUrl = normalizeBaseUrl(raw?.baseUrl);
  const model = String(raw?.model || "").trim();
  const apiKey = String(raw?.apiKey || "").trim();
  if (!model) throw new Error("请填写模型名称。");
  if (!apiKey) throw new Error("请填写 API Key。");

  const started = Date.now();
  let response;
  try {
    response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, stream: false, max_tokens: 4, temperature: 0, messages: [{ role: "user", content: "ping" }] }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, code: "unreachable", message: "连不上这个接口地址，请检查网址、网络或代理设置。", status: null };
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return { ok: false, ...classifyHttpError(response.status, detail), status: response.status };
  }
  const latencyMs = Date.now() - started;
  const testToken = crypto.randomBytes(24).toString("base64url");
  tokenMap.set(testToken, { fp: fingerprint({ provider, baseUrl, model, apiKey }), exp: Date.now() + TOKEN_TTL_MS });
  return { ok: true, latencyMs, testToken, message: `连接成功（${latencyMs}ms），可以保存并进入工作台。` };
}

async function getEncryptionKey(dataDir) {
  const envKey = (process.env.XIANSHUO_SECRET_KEY || "").trim();
  if (envKey.length >= 32) {
    return crypto.createHash("sha256").update(`keychain:${envKey}`).digest();
  }
  const keyPath = path.join(dataDir, ".model-key");
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  try {
    const raw = (await fsp.readFile(keyPath, "utf8")).trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  } catch { /* 首次创建 */ }
  const fresh = crypto.randomBytes(32);
  await fsp.writeFile(keyPath, fresh.toString("hex"), { mode: 0o600 });
  await fsp.chmod(keyPath, 0o600).catch(() => undefined);
  return fresh;
}

async function saveVerifiedModelConfig(dataDir, raw, testToken) {
  const provider = ["deepseek", "openai_compat", "custom"].includes(raw?.provider) ? raw.provider : "custom";
  const baseUrl = normalizeBaseUrl(raw?.baseUrl);
  const model = String(raw?.model || "").trim();
  const apiKey = String(raw?.apiKey || "").trim();
  if (!model || !apiKey) throw new Error("请完整填写模型名称与 API Key。");

  const entry = tokenMap.get(String(testToken || ""));
  if (!entry || entry.exp < Date.now() || entry.fp !== fingerprint({ provider, baseUrl, model, apiKey })) {
    throw new Error("请先点击「测试连接」并通过后再保存。");
  }
  tokenMap.delete(testToken);

  const key = await getEncryptionKey(dataDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  const record = {
    version: 1,
    provider,
    baseUrl,
    model,
    keyLast4: apiKey.length >= 4 ? apiKey.slice(-4) : "",
    keyIv: iv.toString("base64"),
    keyTag: cipher.getAuthTag().toString("base64"),
    keyCipher: encrypted.toString("base64"),
    updatedAt: new Date().toISOString(),
  };
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = path.join(dataDir, "model-config.json");
  await fsp.writeFile(target, JSON.stringify(record, null, 2), { mode: 0o600 });
  await fsp.chmod(target, 0o600).catch(() => undefined);
  return { ok: true, keyLast4: record.keyLast4 };
}

async function runMigrations(connectionString, sqlDir) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const schemaPath = path.join(sqlDir, "schema.sql");
    await client.query(await fsp.readFile(schemaPath, "utf8"));
    const done = new Set((await client.query("SELECT name FROM public.selfhost_migrations")).rows.map((r) => r.name));
    const files = (await fsp.readdir(sqlDir)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = (await fsp.readFile(path.join(sqlDir, file), "utf8")).replaceAll("--> statement-breakpoint", "");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.selfhost_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(`迁移 ${file} 执行失败：${err.message}`);
      }
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function startEmbeddedPostgres(dataDir) {
  const pgDataDir = path.join(dataDir, "pgdata");
  await fsp.mkdir(pgDataDir, { recursive: true, mode: 0o700 });
  const { PGlite } = await import("@electric-sql/pglite");
  const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
  const db = await PGlite.create(pgDataDir);
  const socketServer = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1" });
  await socketServer.start();
  const addr = socketServer.server?.address();
  const port = typeof addr === "object" && addr ? addr.port : 5432;
  const connectionString = `postgres://postgres@127.0.0.1:${port}/postgres`;
  return {
    connectionString,
    async stop() {
      await socketServer.stop().catch(() => undefined);
      await db.close().catch(() => undefined);
    },
  };
}

function readJsonSafe(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return fallback; }
}

async function writeJsonPrivate(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fsp.writeFile(filePath, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fsp.chmod(filePath, 0o600).catch(() => undefined);
}

module.exports = {
  sanitizeEnv,
  testModelConnection,
  saveVerifiedModelConfig,
  runMigrations,
  startEmbeddedPostgres,
  readJsonSafe,
  writeJsonPrivate,
};