// 在完全隔离的临时 PGlite 库上运行数据库隔离测试（绝不触碰 ~/.config/xiansuo-workbench/dev-pgdata 或 55432 端口）。
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

const tempPgDir = await mkdtemp(join(tmpdir(), 'xiansuo-test-pg-'));
const testPort = Number(process.env['TEST_PG_PORT'] || 55439);
const databaseUrl = `postgres://postgres@127.0.0.1:${testPort}/postgres`;

const { PGlite } = await import(pathToFileURL(pgliteEntry).href);
const { PGLiteSocketServer } = await import(pathToFileURL(socketEntry).href);

const db = await PGlite.create(tempPgDir);
const socketServer = new PGLiteSocketServer({ db, port: testPort, host: '127.0.0.1' });
await socketServer.start();

function runStep(cmd, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: root,
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', reject);
  });
}

let exitCode = 1;
try {
  const migCode = await runStep(process.execPath, [join(root, 'scripts/selfhost-migrate.mjs')], {
    DATABASE_URL: databaseUrl,
  });
  if (migCode !== 0) throw new Error(`临时测试库迁移失败（退出码 ${migCode}）`);

  const vitestBin = join(root, 'node_modules/.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
  exitCode = await runStep(vitestBin, ['run', 'src/test/selfhost-db.test.ts', 'src/test/pglite-seams.test.ts', '--maxWorkers=1'], {
    SELFHOST_TEST_DATABASE_URL: databaseUrl,
    PG_POOL_MAX: '1',
  });
} finally {
  await socketServer.stop().catch(() => undefined);
  await db.close().catch(() => undefined);
  await rm(tempPgDir, { recursive: true, force: true }).catch(() => undefined);
}

process.exit(exitCode);
