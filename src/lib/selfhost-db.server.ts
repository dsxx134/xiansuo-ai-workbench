// 自己服务器上的数据读写：直接连 PostgreSQL，写法与云端客户端保持一致（只实现本项目用到的那部分）。
// 每次读写都在一个事务里切到 authenticated 身份并带上当前用户，所以“只能看到自己的数据”仍由数据库的行级规则保证。
import pg from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/integrations/supabase/types';
import { log } from './log.server';

type Row = Record<string, unknown>;
interface DbError { message: string; code: string }
interface Result { data: unknown; error: DbError | null; count: number | null }
type Bind = (value: unknown) => string;

const TABLES = new Set(['workbench_tasks', 'workbench_results', 'workbench_playbooks', 'workbench_versions', 'workbench_events', 'workbench_rewrites', 'workbench_settings', 'workbench_materials', 'workbench_task_layout_backups', 'workbench_chat_messages', 'workbench_memories', 'workbench_skills', 'workbench_remarks']);
const CONFLICT: Record<string, string> = { workbench_settings: 'owner_id' };
// 这些参数是数据库数组（不是 JSON），原样传给数据库。
const ARRAY_ARGS = new Set(['p_ids']);
const RPCS = new Set(['apply_workbench_task', 'publish_workbench_version', 'delete_workbench_tasks', 'delete_workbench_result', 'wipe_workbench_data']);

let shared: pg.Pool | undefined;
let sharedUrl: string | undefined;
export function pool(): pg.Pool {
  const connectionString = process.env['DATABASE_URL'];
  if (!connectionString) throw new Error('DATABASE_URL 未配置');
  if (shared && sharedUrl === connectionString) return shared;
  if (shared) void shared.end().catch(() => undefined);
  const iso = (v: string) => new Date(v.includes('T') ? v : `${v.replace(' ', 'T')}${/[+-]\d\d(:?\d\d)?$/.test(v) ? '' : 'Z'}`.replace(/([+-]\d\d)$/, '$1:00')).toISOString();
  pg.types.setTypeParser(1184, iso);
  pg.types.setTypeParser(1114, iso);
  pg.types.setTypeParser(20, (v: string) => Number(v));
  const rawMax = Number(process.env['PG_POOL_MAX']);
  const max = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 20 ? rawMax : 10;
  shared = new pg.Pool({ connectionString, max, idleTimeoutMillis: 30_000 });
  sharedUrl = connectionString;
  shared.on('error', (e) => log('error', 'db.pool_error', { error: e.message }));
  return shared;
}

const ident = (name: string) => { if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`不支持的字段名：${name}`); return `"${name}"`; };
const column = (name: string) => { const m = /^([a-z_][a-z0-9_]*)->>([A-Za-z_][A-Za-z0-9_]*)$/.exec(name); return m ? `${ident(m[1]!)}->>'${m[2]!}'` : ident(name); };
const columns = (list: string) => (list.trim() === '*' ? '*' : list.split(',').map((c) => ident(c.trim())).join(','));
const encode = (v: unknown) => (v === undefined ? null : v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);

async function asUser<T>(userId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await client.query('SET LOCAL ROLE authenticated');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { client.release(); }
}
const failure = (e: unknown, what: string): Result => {
  const code = typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' ? e.code : 'UNKNOWN';
  // P0001 是数据库函数主动拒绝（如版本号不对），属于正常业务结果，不算故障。
  log(code === 'P0001' ? 'info' : 'error', 'db.failed', { what, errorCode: code, error: (e instanceof Error ? e.message : '').slice(0, 300) });
  return { data: null, error: { message: e instanceof Error ? e.message : '数据库读写失败', code }, count: null };
};

class Query implements PromiseLike<Result> {
  private op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
  private cols = '*'; private returning: string | null = null; private wantCount = false;
  private filters: ((bind: Bind) => string)[] = []; private orders: string[] = [];
  private lim: number | null = null; private off: number | null = null; private one: 'single' | 'maybe' | null = null;
  private rows: Row[] = [];
  constructor(private readonly userId: string, private readonly table: string) { if (!TABLES.has(table)) throw new Error(`不支持的表：${table}`); }

  select(cols = '*', opts?: { count?: string }) { if (this.op === 'select') { this.cols = cols; this.wantCount = opts?.count === 'exact'; } else this.returning = cols; return this; }
  insert(rows: Row | Row[]) { this.op = 'insert'; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
  upsert(rows: Row | Row[]) { this.op = 'upsert'; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
  update(patch: Row) { this.op = 'update'; this.rows = [patch]; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(col: string, value: unknown) { this.filters.push((b) => `${column(col)} = ${b(value)}`); return this; }
  neq(col: string, value: unknown) { this.filters.push((b) => `${column(col)} <> ${b(value)}`); return this; }
  in(col: string, values: unknown[]) { this.filters.push((b) => `${column(col)} = ANY(${b(values)})`); return this; }
  is(col: string, value: null) { if (value !== null) throw new Error('不支持的筛选'); this.filters.push(() => `${column(col)} IS NULL`); return this; }
  not(col: string, op: string, value: unknown) { if (op !== 'is' || value !== null) throw new Error('不支持的筛选'); this.filters.push(() => `${column(col)} IS NOT NULL`); return this; }
  // 只支持 “字段.ilike.%词%” 用逗号连接的写法。
  or(expr: string) {
    const parts = expr.split(/,(?=[a-z_][a-z0-9_]*\.ilike\.)/).map((part) => { const m = /^([a-z_][a-z0-9_]*)\.ilike\.(.*)$/s.exec(part); if (!m) throw new Error('不支持的筛选'); return { col: m[1]!, pattern: m[2]! }; });
    this.filters.push((b) => `(${parts.map((p) => `${ident(p.col)} ILIKE ${b(p.pattern)}`).join(' OR ')})`);
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) { this.orders.push(`${ident(col)} ${opts?.ascending === false ? 'DESC' : 'ASC'}`); return this; }
  limit(n: number) { this.lim = n; return this; }
  range(from: number, to: number) { this.off = from; this.lim = to - from + 1; return this; }
  single() { this.one = 'single'; return this; }
  maybeSingle() { this.one = 'maybe'; return this; }

  then<A = Result, B = never>(ok?: ((value: Result) => A | PromiseLike<A>) | null, bad?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> { return this.run().then(ok, bad); }

  private async run(): Promise<Result> {
    try {
      const params: unknown[] = [];
      const bind: Bind = (v) => { params.push(encode(v)); return `$${params.length}`; };
      const raw: Bind = (v) => { params.push(v); return `$${params.length}`; };
      const t = `public.${ident(this.table)}`;
      let sql: string;
      if (this.op === 'insert' || this.op === 'upsert') {
        if (!this.rows.length) return { data: this.returning ? [] : null, error: null, count: null };
        const keys = [...new Set(this.rows.flatMap((r) => Object.keys(r).filter((k) => r[k] !== undefined)))];
        const values = this.rows.map((r) => `(${keys.map((k) => (r[k] === undefined ? 'DEFAULT' : bind(r[k]))).join(',')})`).join(',');
        sql = `INSERT INTO ${t} (${keys.map(ident).join(',')}) VALUES ${values}`;
        if (this.op === 'upsert') {
          const target = CONFLICT[this.table] ?? 'id';
          const rest = keys.filter((k) => k !== target);
          sql += ` ON CONFLICT (${ident(target)}) DO ${rest.length ? `UPDATE SET ${rest.map((k) => `${ident(k)} = EXCLUDED.${ident(k)}`).join(',')}` : 'NOTHING'}`;
        }
      } else if (this.op === 'update') {
        const patch = this.rows[0] ?? {}; const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
        if (!keys.length) throw new Error('没有要更新的内容');
        sql = `UPDATE ${t} SET ${keys.map((k) => `${ident(k)} = ${bind(patch[k])}`).join(',')}`;
      } else if (this.op === 'delete') sql = `DELETE FROM ${t}`;
      else sql = `SELECT ${columns(this.cols)} FROM ${t}`;
      const where = this.filters.length ? ` WHERE ${this.filters.map((f) => f(raw)).join(' AND ')}` : '';
      const countParams = this.op === 'select' ? params.slice() : [];
      if (this.op !== 'insert' && this.op !== 'upsert') sql += where;
      if (this.op === 'select') {
        if (this.orders.length) sql += ` ORDER BY ${this.orders.join(',')}`;
        if (this.lim !== null) sql += ` LIMIT ${Math.max(0, Math.floor(this.lim))}`;
        if (this.off !== null) sql += ` OFFSET ${Math.max(0, Math.floor(this.off))}`;
      } else if (this.returning) sql += ` RETURNING ${columns(this.returning)}`;
      const { rows, count } = await asUser(this.userId, async (client) => {
        const r = await client.query<Row>(sql, params);
        const c = this.wantCount ? Number((await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}${where}`, countParams)).rows[0]?.n ?? 0) : null;
        return { rows: r.rows, count: c };
      });
      if (this.op !== 'select' && !this.returning) return { data: null, error: null, count: null };
      if (this.one) {
        if (rows.length === 1) return { data: rows[0], error: null, count };
        if (rows.length === 0 && this.one === 'maybe') return { data: null, error: null, count };
        return { data: null, error: { message: '没有找到唯一的一条记录', code: 'PGRST116' }, count: null };
      }
      return { data: rows, error: null, count };
    } catch (e) { return failure(e, `${this.op} ${this.table}`); }
  }
}

class SelfDb {
  constructor(private readonly userId: string) {}
  from(table: string) { return new Query(this.userId, table); }
  async rpc(name: string, args?: Row | null): Promise<Result> {
    try {
      if (!RPCS.has(name)) throw new Error(`不支持的操作：${name}`);
      const params: unknown[] = [];
      const list = Object.entries(args ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => { params.push(ARRAY_ARGS.has(k) ? v : encode(v)); return `${ident(k)} => $${params.length}`; }).join(', ');
      const rows = await asUser(this.userId, async (client) => (await client.query<{ r: unknown }>(`SELECT public.${ident(name)}(${list}) AS r`, params)).rows);
      return { data: rows[0]?.r ?? null, error: null, count: null };
    } catch (e) { return failure(e, `rpc ${name}`); }
  }
}

// 只实现了本项目用到的读写写法；新增写法时先补这里和 selfhost-db.test.ts。
export const selfDb = (userId: string) => new SelfDb(userId) as unknown as SupabaseClient<Database>;
