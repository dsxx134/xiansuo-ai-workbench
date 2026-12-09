import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const SCRIPT = resolve(process.cwd(), 'scripts/xiansuo-bridge.mjs');
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

async function startMockWorkbench(tokenValue: string, deviceName: string) {
  let heartbeats = 0;
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    if (req.url === '/api/bridge/register' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deviceId: `dev-${tokenValue}`, deviceName, token: tokenValue }));
      return;
    }
    if (req.url === '/api/bridge/heartbeat' && req.method === 'POST') {
      if (req.headers.authorization === `Bearer ${tokenValue}`) heartbeats += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cancelJobIds: [] }));
      return;
    }
    if (req.url?.startsWith('/api/bridge/poll')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ job: null }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bad addr');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    getHeartbeats: () => heartbeats,
  };
}

describe('xiansuo-bridge 单 Sidecar 多工作台并行连接', () => {
  it('同一 --home 下注册 primary + --peer local 后，单进程同时向两个工作台上报心跳', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'xiansuo-bridge-multi-'));
    dirs.push(homeDir);

    const cloud = await startMockWorkbench('tok-cloud-1111', '云端开发机');
    const local = await startMockWorkbench('tok-local-2222', '本机开发机');

    await execFileAsync(process.execPath, [SCRIPT, 'register', '--url', cloud.url, '--install-token', 'xbi_c', '--home', homeDir], {
      encoding: 'utf8',
    });
    await execFileAsync(
      process.execPath,
      [SCRIPT, 'register', '--url', local.url, '--install-token', 'xbi_l', '--home', homeDir, '--peer', 'local'],
      { encoding: 'utf8' },
    );

    const primaryCred = JSON.parse(readFileSync(join(homeDir, 'credentials.json'), 'utf8')) as { baseUrl: string };
    const peerCred = JSON.parse(readFileSync(join(homeDir, 'peers', 'local.json'), 'utf8')) as { baseUrl: string };
    expect(primaryCred.baseUrl).toBe(cloud.url);
    expect(peerCred.baseUrl).toBe(local.url);

    const child = spawn(process.execPath, [SCRIPT, 'start', '--home', homeDir], {
      stdio: 'ignore',
      env: { ...process.env, PATH: '', HOME: homeDir },
    });

    try {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline && (cloud.getHeartbeats() < 1 || local.getHeartbeats() < 1)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(cloud.getHeartbeats()).toBeGreaterThanOrEqual(1);
      expect(local.getHeartbeats()).toBeGreaterThanOrEqual(1);
    } finally {
      child.kill('SIGKILL');
    }
  }, 15_000);
});
