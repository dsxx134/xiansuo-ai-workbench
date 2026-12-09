// 本机单人模式一键启动脚本：固定使用代码仓库外的用户数据目录（默认 ~/.config/xiansuo-workbench，可用 XIANSHUO_DATA_DIR 覆盖），
// 重新拉取/克隆代码仓库后再启动仍自动接回原来的数据库与模型配置。
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electronModules = join(root, 'electron/node_modules');
const pgliteEntry = join(electronModules, '@electric-sql/pglite/dist/index.js');
const socketEntry = join(electronModules, '@electric-sql/pglite-socket/dist/index.js');

if (!existsSync(pgliteEntry) || !existsSync(socketEntry)) {
  console.error('缺少本机嵌入式数据库依赖，请先在 electron 目录执行：cd electron && npm install');
  process.exit(1);
}

const dataRoot = process.env['XIANSHUO_DATA_DIR']?.trim()
  || join(process.env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config'), 'xiansuo-workbench');
const pgDir = join(dataRoot, 'dev-pgdata');
const pgPort = Number(process.env['PG_PORT'] || 55432);
const appPort = Number(process.env['PORT'] || 3300);

await mkdir(dataRoot, { recursive: true, mode: 0o700 });
await mkdir(pgDir, { recursive: true, mode: 0o700 });

const { PGlite } = await import(pathToFileURL(pgliteEntry).href);
const { PGLiteSocketServer } = await import(pathToFileURL(socketEntry).href);

const db = await PGlite.create(pgDir);
const socketServer = new PGLiteSocketServer({ db, port: pgPort, host: '127.0.0.1' });
await socketServer.start();
const databaseUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;

await new Promise((resolve, reject) => {
  const migrate = spawn(process.execPath, [join(root, 'scripts/selfhost-migrate.mjs')], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });
  migrate.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`数据库初始化退出码 ${code}`))));
  migrate.on('error', reject);
});

console.log(`PGLITE_READY ${databaseUrl} (dataDir=${dataRoot})`);

// Windows Node 22+ 禁止直接 spawn .cmd（会报 EINVAL），统一用 node 执行 vite.js。
const viteEntry = join(root, 'node_modules/vite/bin/vite.js');
const vite = spawn(process.execPath, [viteEntry, 'dev', '--port', String(appPort), '--strictPort'], {
  cwd: root,
  env: {
    ...process.env,
    PG_POOL_MAX: '1',
    AUTH_MODE: 'local',
    VITE_AUTH_MODE: 'local',
    DATABASE_URL: databaseUrl,
    XIANSHUO_DATA_DIR: dataRoot,
  },
  stdio: 'inherit',
});

let closing = false;
async function shutdown(signalCode = 0) {
  if (closing) return;
  closing = true;
  try {
    if (!vite.killed) vite.kill('SIGTERM');
  } catch { /* ignore */ }
  await socketServer.stop().catch(() => undefined);
  await db.close().catch(() => undefined);
  process.exit(signalCode);
}

vite.on('exit', (code) => {
  void shutdown(code ?? 0);
});
vite.on('error', (err) => {
  console.error('Vite 启动失败：', err);
  void shutdown(1);
});

process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });
