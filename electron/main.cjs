const { app, BrowserWindow, Menu, dialog, net, safeStorage, shell } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Readable, pipeline } = require("node:stream");
const { pathToFileURL } = require("node:url");
const {
  readJsonSafe,
  runMigrations,
  sanitizeEnv,
  saveVerifiedModelConfig,
  startEmbeddedPostgres,
  testModelConnection,
  writeJsonPrivate,
} = require("./runtime.cjs");

sanitizeEnv();

const PORT = 20000 + ([...app.getName()].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % 12000);
const HOST = `127.0.0.1:${PORT}`;
const DIST = path.join(__dirname, "dist");
const SERVER = ["index.mjs", "index.js"].map((f) => path.join(DIST, "server", f)).find((f) => fs.existsSync(f));
const CLIENT = SERVER ? path.join(DIST, "client") : DIST;
const SQL_DIR = path.join(__dirname, "sql");
const SETUP_HTML = path.join(__dirname, "setup.html");

let appServer;
let embeddedDb = null;
let runtimeReady = false;
let keychainReady = false;
let desktopCfg = null;

function desktopConfigPath() { return path.join(app.getPath("userData"), "desktop-config.json"); }
function defaultDataDir() { return path.join(app.getPath("userData"), "workbench-data"); }

function initKeychainSecret() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return;
    const binPath = path.join(app.getPath("userData"), "keychain.bin");
    if (fs.existsSync(binPath)) {
      process.env.XIANSHUO_SECRET_KEY = safeStorage.decryptString(fs.readFileSync(binPath));
    } else {
      const fresh = crypto.randomBytes(32).toString("hex");
      fs.mkdirSync(path.dirname(binPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(binPath, safeStorage.encryptString(fresh), { mode: 0o600 });
      process.env.XIANSHUO_SECRET_KEY = fresh;
    }
    keychainReady = true;
  } catch {
    keychainReady = false;
  }
}

async function bootDatabase(cfg) {
  if (embeddedDb) { await embeddedDb.stop(); embeddedDb = null; }
  const dataDir = cfg.dataDir || defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let connectionString = "";
  if (cfg.dbMode === "external") {
    if (!cfg.externalDatabaseUrl) throw new Error("请填写外部 PostgreSQL 连接地址。");
    connectionString = cfg.externalDatabaseUrl;
    process.env.PG_POOL_MAX = "10";
  } else {
    embeddedDb = await startEmbeddedPostgres(dataDir);
    connectionString = embeddedDb.connectionString;
    process.env.PG_POOL_MAX = "1";
  }
  await runMigrations(connectionString, SQL_DIR);
  process.env.AUTH_MODE = "local";
  process.env.DATABASE_URL = connectionString;
  process.env.XIANSHUO_DATA_DIR = dataDir;
  runtimeReady = true;
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function fileResponse(file, range) {
  const { size } = fs.statSync(file);
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range ?? "") ?? [];
  const start = from ? Number(from) : Math.max(size - Number(to || size), 0);
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  const partial = Boolean(from || to) && start <= end;
  const response = await net.fetch(pathToFileURL(file).href, partial ? { headers: { range: `bytes=${start}-${end}` } } : undefined);
  const type = response.headers.get("content-type") ?? "application/octet-stream";
  const headers = { "content-type": type, "accept-ranges": "bytes", "content-length": String(partial ? end - start + 1 : size) };
  if (partial) headers["content-range"] = `bytes ${start}-${end}/${size}`;
  return new Response(response.body, { status: partial ? 206 : 200, headers });
}

async function handleSetup(req, url) {
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  if (url.pathname === "/__setup" && req.method === "GET") {
    return new Response(fs.readFileSync(SETUP_HTML, "utf8"), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (url.pathname === "/__setup/state" && req.method === "GET") {
    return json({ dataDir: desktopCfg.dataDir, dbMode: desktopCfg.dbMode, initialized: Boolean(desktopCfg.initialized), hasKeychain: keychainReady });
  }
  if (url.pathname === "/__setup/pick-dir" && req.method === "POST") {
    const picked = await dialog.showOpenDialog({ title: "选择本机数据目录", defaultPath: desktopCfg.dataDir, properties: ["openDirectory", "createDirectory"] });
    return json({ dataDir: picked.canceled ? null : picked.filePaths[0] });
  }
  if (url.pathname === "/__setup/init-db" && req.method === "POST") {
    try {
      const body = await readBodyJson(req);
      const next = {
        initialized: false,
        dataDir: String(body.dataDir || "").trim() || defaultDataDir(),
        dbMode: body.dbMode === "external" ? "external" : "embedded",
        ...(body.dbMode === "external" ? { externalDatabaseUrl: String(body.externalDatabaseUrl || "").trim() } : {}),
      };
      await bootDatabase(next);
      desktopCfg = next;
      return json({ ok: true });
    } catch (err) {
      return json({ error: err.message || "数据库初始化失败" }, 400);
    }
  }
  if (url.pathname === "/__setup/test-model" && req.method === "POST") {
    try { return json(await testModelConnection(await readBodyJson(req))); }
    catch (err) { return json({ error: err.message || "连接测试失败" }, 400); }
  }
  if (url.pathname === "/__setup/finish" && req.method === "POST") {
    try {
      if (!runtimeReady) throw new Error("请先完成第 2 步数据库初始化。");
      const body = await readBodyJson(req);
      if (body.saveModel) await saveVerifiedModelConfig(desktopCfg.dataDir, body, body.testToken);
      desktopCfg = { ...desktopCfg, initialized: true };
      await writeJsonPrivate(desktopConfigPath(), desktopCfg);
      return json({ ok: true, redirect: "/" });
    } catch (err) {
      return json({ error: err.message || "保存失败" }, 400);
    }
  }
  return new Response("Not Found", { status: 404 });
}

async function respond(req) {
  const url = new URL(req.url, `http://${HOST}`);
  if (url.pathname === "/__setup" || url.pathname.startsWith("/__setup/")) return handleSetup(req, url);
  if (!runtimeReady) return new Response(null, { status: 302, headers: { location: "/__setup" } });

  const file = path.join(CLIENT, decodeURIComponent(url.pathname));
  if (file.startsWith(CLIENT + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    return fileResponse(file, req.headers.range);
  }
  if (!SERVER) return fileResponse(path.join(CLIENT, "index.html"));
  appServer ??= (await import(pathToFileURL(SERVER).href)).default;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) headers.set(name, String(value));
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const request = new Request(url, { method: req.method, headers, body });
  const response = await appServer.fetch(request, {}, { waitUntil() {}, passThroughOnException() {} });
  const responseHeaders = new Headers(response.headers);
  for (const name of ["content-encoding", "content-length", "transfer-encoding"]) responseHeaders.delete(name);
  return new Response(response.body, { status: response.status, headers: responseHeaders });
}

const server = http.createServer(async (req, res) => {
  const site = req.headers["sec-fetch-site"];
  const navigation = req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
  if (req.headers.host !== HOST || (site && site !== "same-origin" && site !== "none" && !navigation)) return res.writeHead(403).end();
  try {
    const response = await respond(req);
    const headers = Object.fromEntries(response.headers);
    const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    if (cookies.length) headers["set-cookie"] = cookies;
    res.writeHead(response.status, headers);
    if (response.body) pipeline(Readable.fromWeb(response.body), res, () => {});
    else res.end();
  } catch (error) {
    console.error(error);
    res.writeHead(500).end(String(error));
  }
});

function createWindow(startPath) {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: "线索 AI 工作台（本机版）",
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  const menu = Menu.buildFromTemplate([
    {
      label: "线索 AI 工作台",
      submenu: [
        { label: "首页", click: () => win.loadURL(`http://${HOST}/`) },
        { label: "设置 · 模型与密钥", click: () => win.loadURL(`http://${HOST}/settings`) },
        { label: "重新打开配置向导", click: () => win.loadURL(`http://${HOST}/__setup`) },
        { type: "separator" },
        { role: "quit", label: "退出" },
      ],
    },
    { role: "editMenu", label: "编辑" },
    { role: "viewMenu", label: "视图" },
  ]);
  Menu.setApplicationMenu(menu);
  win.loadURL(`http://${HOST}${startPath}`);
}

app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    const own = `${new URL(contents.getURL()).origin}/`;
    if (url === "about:blank" || url.startsWith(own) || url.startsWith(`blob:${own}`)) return { action: "allow" };
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
});

if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  const [win] = BrowserWindow.getAllWindows();
  if (win?.isMinimized()) win.restore();
  win?.focus();
});
app.on("before-quit", () => { if (embeddedDb) void embeddedDb.stop(); });
app.on("window-all-closed", () => app.quit());

app.whenReady().then(async () => {
  initKeychainSecret();
  desktopCfg = readJsonSafe(desktopConfigPath(), { initialized: false, dataDir: defaultDataDir(), dbMode: "embedded" });
  let startPath = "/__setup";
  if (desktopCfg.initialized) {
    try {
      await bootDatabase(desktopCfg);
      startPath = "/";
    } catch (err) {
      startPath = `/__setup?error=${encodeURIComponent(`上次配置的数据库启动失败：${err.message}`)}`;
    }
  }
  server.once("error", (error) => {
    dialog.showErrorBox("线索 AI 工作台", `无法启动本机服务：端口 ${PORT} 被占用（${error.code}）。`);
    app.quit();
  });
  server.listen(PORT, "127.0.0.1", () => createWindow(startPath));
});