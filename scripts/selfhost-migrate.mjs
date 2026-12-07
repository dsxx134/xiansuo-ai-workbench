// 用法：DATABASE_URL=postgres://用户:密码@127.0.0.1:端口/库名 node scripts/selfhost-migrate.mjs
// 先执行 selfhost/schema.sql，再把 drizzle/migrations 里还没执行过的文件按顺序执行一遍；可以重复运行。
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = process.env.DATABASE_URL;
if (!url) { console.error('请先设置 DATABASE_URL'); process.exit(1); }
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(await readFile(join(root, 'selfhost/schema.sql'), 'utf8'));
  const done = new Set((await client.query('SELECT name FROM public.selfhost_migrations')).rows.map((r) => r.name));
  let dir = process.env.MIGRATIONS_DIR || join(root, 'drizzle/migrations');
  let files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.sql')).sort();
  if (!files.length && !process.env.MIGRATIONS_DIR) {
    dir = join(root, 'electron/sql');
    files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.sql')).sort();
  }
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = (await readFile(join(dir, file), 'utf8')).replaceAll('--> statement-breakpoint', '');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO public.selfhost_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log('已执行', file);
    } catch (e) { await client.query('ROLLBACK'); throw new Error(`${file} 执行失败：${e.message}`); }
  }
  console.log('数据库结构已是最新');
} finally { await client.end(); }
