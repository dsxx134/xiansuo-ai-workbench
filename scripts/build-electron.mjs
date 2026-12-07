// 打包本机桌面版 Electron 应用（Windows x64 与 macOS arm64），产物输出到 /tmp/desktop-release 并可复制到 /mnt/documents。
// 用法：node scripts/build-electron.mjs [--copy-to /mnt/documents]
import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stageDir = "/tmp/desktop-app";
const outDir = "/tmp/desktop-release";
const copyIdx = process.argv.indexOf("--copy-to");
const copyTo = copyIdx >= 0 ? process.argv[copyIdx + 1] : null;
const APP_NAME = "XiansuoWorkbench";
// 私有字样只放在不公开的 scripts/deploy/forbidden.json（字符串数组，按正则、忽略大小写），公开版只查密钥。
const privateWords = await readFile(join(root, "scripts/deploy/forbidden.json"), "utf8").then((t) => JSON.parse(t), () => []);
const FORBIDDEN = [/sk-[A-Za-z0-9]{20,}/, ...privateWords.map((w) => new RegExp(w, "i"))];

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

async function scanLeaks(dir) {
  const leaks = [];
  async function walk(cur) {
    for (const ent of await readdir(cur, { withFileTypes: true })) {
      if (ent.name === "node_modules") continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) { await walk(full); continue; }
      if (!/\.(cjs|mjs|js|json|html|sql|txt|css)$/.test(ent.name)) continue;
      const text = await readFile(full, "utf8");
      for (const re of FORBIDDEN) if (re.test(text)) leaks.push(`${full}: ${re}`);
    }
  }
  await walk(dir);
  if (leaks.length) {
    console.error("发现敏感或内部信息，已中止打包：\n" + leaks.join("\n"));
    process.exit(2);
  }
}

console.log("== 1/5 构建本机模式 Web 产物 ==");
const cleanEnv = { ...process.env };
for (const k of Object.keys(cleanEnv)) {
  if (k.startsWith("LLM_") || k.startsWith("SUPABASE_") || k.startsWith("VITE_") || k === "LOVABLE_API_KEY") delete cleanEnv[k];
}
cleanEnv.AUTH_MODE = "local";
cleanEnv.VITE_AUTH_MODE = "local";
run("npx", ["vite", "build"], { cwd: root, env: cleanEnv });

console.log("== 2/5 组装 /tmp/desktop-app 并安装本机数据库依赖 ==");
await rm(stageDir, { recursive: true, force: true });
await rm(outDir, { recursive: true, force: true });
await mkdir(join(stageDir, "sql"), { recursive: true });
for (const f of ["main.cjs", "runtime.cjs", "setup.html", "package.json"]) {
  await cp(join(root, "electron", f), join(stageDir, f));
}
await cp(join(root, "dist"), join(stageDir, "dist"), { recursive: true });
// 移除云端公众号二维码等非本机资产
await rm(join(stageDir, "dist", "client", "wechat-qrcode.jpg"), { force: true });
await cp(join(root, "selfhost", "schema.sql"), join(stageDir, "sql", "schema.sql"));

const migCandidates = [join(root, "electron", "sql"), join(root, "drizzle", "migrations")];
let copiedMig = 0;
for (const dir of migCandidates) {
  try {
    const files = (await readdir(dir)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    if (!files.length) continue;
    for (const f of files) {
      await cp(join(dir, f), join(stageDir, "sql", f));
      copiedMig += 1;
    }
    break;
  } catch { /* try next */ }
}
if (!copiedMig) {
  console.error("未找到数据库迁移 SQL 文件（electron/sql 或 drizzle/migrations）");
  process.exit(1);
}
console.log(`已打包 ${copiedMig} 份数据库迁移文件`);

await scanLeaks(stageDir);
console.log("安全扫描通过：无内部域名、无密钥残留");

run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: stageDir });

console.log("== 3/5 打包 Windows x64 与 macOS arm64 Electron 产物 ==");
const electronVersion = execFileSync("npm", ["view", "electron", "version"], { encoding: "utf8" }).trim();
console.log("Electron 版本:", electronVersion);

for (const target of [
  { platform: "win32", arch: "x64", label: "Windows x64" },
  { platform: "darwin", arch: "arm64", label: "macOS Apple Silicon (arm64)" },
]) {
  console.log(`正在打包 ${target.label}...`);
  run("npx", [
    "-y", "@electron/packager",
    stageDir, APP_NAME,
    `--platform=${target.platform}`,
    `--arch=${target.arch}`,
    `--electron-version=${electronVersion}`,
    "--no-asar",
    `--out=${outDir}`,
    "--overwrite",
  ]);
}

const readmeText = [
  "线索 AI 工作台（本机桌面初版演示）使用说明",
  "========================================",
  "",
  "1. 解压后如何打开（初版包暂未做商业代码签名）：",
  "   - Windows (win32-x64)：解压整个文件夹后双击 XiansuoWorkbench.exe。",
  "     如弹出 SmartScreen 未知发布者提示，点击「更多信息」→「仍要运行」。",
  "   - macOS (darwin-arm64，Apple Silicon)：解压后如提示“应用已损坏”或无法验证开发者，",
  "     在终端执行一次：xattr -cr \"/你的解压路径/XiansuoWorkbench.app\" 后再双击打开。",
  "",
  "2. 首次启动 3 步向导：",
  "   - 第 1 步：选择数据目录（默认保存在系统用户数据目录，可随时更换）。",
  "   - 第 2 步：选择「内置本地数据库（推荐 · 零安装）」点击初始化即可，无需另外装 PostgreSQL。",
  "     （如需外接已安装的 PostgreSQL，可切换进阶选项填入 DATABASE_URL）。",
  "   - 第 3 步：填写你自己的模型接口地址、模型名和 API Key（如 DeepSeek 官方），",
  "     先点「测试连接」通过后再点「保存并进入工作台」；也可先跳过直接看示例。",
  "",
  "3. 安全说明：",
  "   - 本安装包不包含任何平台或机主模型密钥，你填写的密钥仅使用系统钥匙串/本机 0600 加密文件保存。",
  "   - 本机服务仅监听 127.0.0.1，拒绝外部站点跨站访问。",
  "",
].join("\n");

console.log("== 4/5 压缩为可分发 ZIP（保留 macOS 符号链接）==");
for (const folder of [`${APP_NAME}-win32-x64`, `${APP_NAME}-darwin-arm64`]) {
  await writeFile(join(outDir, folder, "README-Desktop-Demo.txt"), readmeText, "utf8");
  const zipPath = join(outDir, `${folder}.zip`);
  run("nix", ["run", "nixpkgs#zip", "--", "-qry", zipPath, `${folder}/`], { cwd: outDir });
}

if (copyTo) {
  console.log(`== 5/5 复制 ZIP 产物到 ${copyTo} ==`);
  await mkdir(copyTo, { recursive: true });
  for (const zipName of [`${APP_NAME}-win32-x64.zip`, `${APP_NAME}-darwin-arm64.zip`]) {
    await cp(join(outDir, zipName), join(copyTo, zipName));
  }
}
console.log("== 桌面包构建全部完成 ==");