// 本机 JSON 文件原子读写与单文件串行互斥锁（仅 Node 服务端使用）：
// 1. 同一规范化路径（path.resolve）上的写入与 read-modify-write 通过 Promise 队列严格串行，杜绝并发覆盖；
// 2. 写入先写同目录随机临时文件（process.pid + randomUUID），设权限后原子 rename 覆盖目标文件。
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface WriteJsonAtomicOptions {
  dirMode?: number | undefined;
  fileMode?: number | undefined;
  pretty?: boolean | undefined;
}

const pathLocks = new Map<string, Promise<unknown>>();

function withPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(filePath);
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  pathLocks.set(key, next);
  const cleanup = () => {
    if (pathLocks.get(key) === next) {
      pathLocks.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

async function readJsonSafeDirect<T>(resolvedPath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(resolvedPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

async function writeJsonAtomicDirect(
  resolvedPath: string,
  data: unknown,
  opts: WriteJsonAtomicOptions = {},
): Promise<void> {
  const dirMode = opts.dirMode ?? 0o700;
  const fileMode = opts.fileMode ?? 0o600;
  const text = opts.pretty === false ? JSON.stringify(data) : JSON.stringify(data, null, 2);

  await mkdir(dirname(resolvedPath), { recursive: true, mode: dirMode });
  const tmp = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { encoding: 'utf8', mode: fileMode });
    await chmod(tmp, fileMode).catch(() => undefined);
    await rename(tmp, resolvedPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function readJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  return readJsonSafeDirect(resolve(filePath), fallback);
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  opts?: WriteJsonAtomicOptions,
): Promise<void> {
  const resolved = resolve(filePath);
  return withPathLock(resolved, () => writeJsonAtomicDirect(resolved, data, opts));
}

export function updateJsonAtomic<T>(
  filePath: string,
  fallback: T,
  updater: (cur: T) => T | Promise<T>,
  opts?: WriteJsonAtomicOptions,
): Promise<T> {
  const resolved = resolve(filePath);
  return withPathLock(resolved, async () => {
    const cur = await readJsonSafeDirect(resolved, fallback);
    const next = await updater(cur);
    await writeJsonAtomicDirect(resolved, next, opts);
    return next;
  });
}
