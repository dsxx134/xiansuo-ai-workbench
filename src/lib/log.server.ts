// 服务端运行日志：每行一条 JSON，方便人和 agent 用关键字或编号检索。
// 只记“发生了什么、多久、成没成、错在哪”，不记正文、资料内容、验证码和任何密钥。
// 默认写到标准输出；设了 LOG_DIR 就同时按天写文件（work-YYYY-MM-DD.log），保留 LOG_KEEP_DAYS 天（默认 14）。
// 通过 AsyncLocalStorage 在单次请求链路内自动串联 reqId 与已解析的 userId，方便跨模块排障。
import { AsyncLocalStorage } from 'node:async_hooks';

type Level = 'info' | 'warn' | 'error';
type Fields = Record<string, string | number | boolean | null | undefined>;

export interface LogContext {
  reqId: string;
  userId?: string | undefined;
}

const logContextStorage = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  const store: LogContext = {
    reqId: ctx.reqId,
    ...(ctx.userId ? { userId: ctx.userId } : {}),
  };
  return logContextStorage.run(store, fn);
}

export function getLogContext(): LogContext | undefined {
  return logContextStorage.getStore();
}

export function setLogContextUser(userId: string | null | undefined): void {
  if (!userId) return;
  const store = logContextStorage.getStore();
  if (store) {
    store.userId = userId;
  }
}

let dir: string | null | undefined;
let lastSweep = '';
async function toFile(line: string, day: string) {
  if (dir === undefined) dir = process.env['LOG_DIR'] || null;
  if (!dir) return;
  try {
    const fs = await import('node:fs/promises'); const path = await import('node:path');
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(path.join(dir, `work-${day}.log`), `${line}\n`, 'utf8');
    if (lastSweep !== day) {
      lastSweep = day;
      const keep = Math.max(1, Number(process.env['LOG_KEEP_DAYS']) || 14);
      const cutoff = new Date(Date.now() - keep * 86_400_000).toISOString().slice(0, 10);
      for (const f of await fs.readdir(dir)) { const m = /^work-(\d{4}-\d{2}-\d{2})\.log$/.exec(f); if (m && m[1]! < cutoff) await fs.rm(path.join(dir, f), { force: true }); }
    }
  } catch { /* 写日志失败不能影响业务 */ }
}

export function errorInfo(e: unknown): { error: string; errorCode: string | undefined } {
  const code = typeof e === 'object' && e !== null && 'code' in e && (typeof e.code === 'string' || typeof e.code === 'number') ? String(e.code) : undefined;
  return { error: (e instanceof Error ? e.message : String(e)).slice(0, 300), errorCode: code };
}

export function log(level: Level, event: string, fields: Fields = {}): void {
  const ts = new Date().toISOString();
  const ctx = logContextStorage.getStore();
  const merged: Fields = {
    ...(ctx?.reqId ? { reqId: ctx.reqId } : {}),
    ...(ctx?.userId ? { userId: ctx.userId } : {}),
    ...fields,
  };
  const line = JSON.stringify({ ts, level, event, ...merged });
  if (level === 'error') console.error(line); else if (level === 'warn') console.warn(line); else console.log(line);
  void toFile(line, ts.slice(0, 10));
}
export const newId = () => Math.random().toString(36).slice(2, 10);
