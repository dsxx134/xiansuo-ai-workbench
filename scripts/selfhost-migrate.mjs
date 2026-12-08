// 用法：DATABASE_URL=postgres://用户:密码@127.0.0.1:端口/库名 node scripts/selfhost-migrate.mjs
// 先执行 selfhost/schema.sql，再把 electron/sql（没有才用 drizzle/migrations）里还没执行过的文件按顺序执行一遍；可以重复运行。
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
  // 自托管这条线用 electron/sql（文件名与已经装好的库里登记的一致）；drizzle/migrations 是 Lovable Cloud 那条线，编号不同，只在没有 electron/sql 时才用。
  const pick = async (d) => ({ d, files: (await readdir(d).catch(() => [])).filter((f) => /^\d+_.*\.sql$/.test(f)).sort() });
  let { d: dir, files } = await pick(process.env.MIGRATIONS_DIR || join(root, 'electron/sql'));
  if (!files.length && !process.env.MIGRATIONS_DIR) ({ d: dir, files } = await pick(join(root, 'drizzle/migrations')));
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
