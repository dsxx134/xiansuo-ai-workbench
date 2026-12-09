// 命令行连接器的唯一执行口：只用参数数组起进程（不经过 shell），有超时、有输出上限，失败不自动重试。
// 日志只记连接器、动作、成败、耗时和退出码，不记参数和返回内容。
import { actionOf, buildArgs, classifyFailure, type CliConnector, type Failure } from './connector';
import { log } from '../log.server';

export const OUTPUT_LIMIT = 256 * 1024;
const DEFAULT_TIMEOUT = 30_000; const MAX_TIMEOUT = 120_000;
export interface CliResult { ok: boolean; stdout: string; stderr: string; exitCode: number | null; ms: number; failure?: Failure }

// 可执行文件：先看连接器的「工具之家」，再看 <EXE>_PATH 环境变量，接着在 PATH 和常见用户目录（~/.local/bin、Homebrew）里找；Windows 上跳过 .cmd 外壳，直接找真正的 .exe。
export async function resolveBinaryPath(exe: string, envVar?: string, homeCfg?: CliConnector['home']): Promise<string | null> {
  const fs = await import('node:fs/promises'); const os = await import('node:os'); const path = await import('node:path');
  const exists = async (p: string) => { try { return (await fs.stat(p)).isFile(); } catch { return false; } };
  const home = homeCfg ? process.env[homeCfg.env] : undefined;
  if (homeCfg && home && path.isAbsolute(home)) { const p = path.join(home, homeCfg.exe); if (await exists(p)) return p; }
  const fixedKey = envVar || `${exe.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PATH`;
  const fixed = process.env[fixedKey];
  if (fixed && path.isAbsolute(fixed) && (await exists(fixed))) return fixed;
  const win = process.platform === 'win32';
  const envDirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  const extraDirs = win ? [] : [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const dirs = [...new Set([...envDirs, ...extraDirs])];
  for (const dir of dirs) {
    if (win) {
      if (await exists(path.join(dir, `${exe}.exe`))) return path.join(dir, `${exe}.exe`);
      const inner = path.join(dir, 'node_modules', '@larksuite', 'cli', 'bin', `${exe}.exe`);
      if ((await exists(path.join(dir, `${exe}.cmd`))) && (await exists(inner))) return inner;
    } else if (await exists(path.join(dir, exe))) return path.join(dir, exe);
  }
  return null;
}

export async function resolveExe(connector: CliConnector): Promise<string | null> {
  return resolveBinaryPath(connector.exe, undefined, connector.home);
}
export async function childEnv(connector: CliConnector): Promise<NodeJS.ProcessEnv> {
  const path = await import('node:path');
  const env: NodeJS.ProcessEnv = { ...process.env, ...connector.fixedEnv };
  const home = connector.home ? process.env[connector.home.env] : undefined;
  if (connector.home && home && path.isAbsolute(home)) for (const [k, rel] of Object.entries(connector.home.vars)) env[k] ??= path.join(home, rel);
  return env;
}

export async function runAction(connector: CliConnector, actionId: string, params: Record<string, string> = {}, opts: { limit?: number; cwd?: string } = {}): Promise<CliResult> {
  const action = actionOf(connector, actionId);
  const args = buildArgs(action, params);
  const started = Date.now();
  const done = (r: Omit<CliResult, 'ms'>): CliResult => {
    const ms = Date.now() - started;
    log(r.ok ? 'info' : 'warn', 'connector.run', { connectorId: connector.id, actionId, risk: action.risk, ok: r.ok, ms, exitCode: r.exitCode, ...(r.failure ? { fail: r.failure.kind } : {}) });
    return { ...r, ms };
  };
  const exe = await resolveExe(connector);
  if (!exe) return done({ ok: false, stdout: '', stderr: '', exitCode: null, failure: { kind: 'missing', scopes: [] } });
  const { execFile } = await import('node:child_process');
  const limit = opts.limit ?? OUTPUT_LIMIT; const env = await childEnv(connector);
  return new Promise<CliResult>((resolve) => {
    execFile(exe, args, {
      shell: false, windowsHide: true, timeout: Math.min(action.timeoutMs ?? DEFAULT_TIMEOUT, MAX_TIMEOUT), maxBuffer: limit, encoding: 'utf8',
      env, ...(opts.cwd ? { cwd: opts.cwd } : {}),
    }, (err, stdout, stderr) => {
      const out = String(stdout ?? ''); const errText = String(stderr ?? '');
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: string | number }) | null;
      const exitCode = !e ? 0 : typeof e.code === 'number' ? e.code : null;
      const truncated = e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      // 飞书 CLI 失败时也可能退出码为 0，但会回 {"ok": false, ...}。
      const soft = !e && /^\s*\{\s*"ok"\s*:\s*false/.test(out);
      if (!e && !soft) return resolve(done({ ok: true, stdout: out, stderr: errText, exitCode }));
      const failure = classifyFailure({ code: typeof e?.code === 'string' ? e.code : undefined, timedOut: !!e?.killed && !truncated, truncated, text: `${out}\n${errText}`.slice(0, 8000) });
      resolve(done({ ok: false, stdout: out, stderr: errText, exitCode, failure }));
    });
  });
}
