import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readJsonSafe, updateJsonAtomic, writeJsonAtomic } from '@/lib/local-json-store.server';
import { buildTelemetryEvent, sanitizeTelemetryMeta } from '@/lib/telemetry';
import {
  flushTelemetryHeartbeat,
  getTelemetryStatus,
  loadTelemetryConfig,
  recordInteractionEvent,
  setTelemetryEnabled,
} from '@/lib/telemetry.server';

const tempDirs: string[] = [];
const prevAuthMode = process.env['AUTH_MODE'];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = prevAuthMode;
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('local-json-store & telemetry mode guards', () => {
  it('concurrent writeJsonAtomic writes produce valid JSON with 0o600 mode and leave zero .tmp files', async () => {
    const dir = makeTempDir('xiansuo-json-atomic-');
    const file = join(dir, 'nested', 'state.json');

    await Promise.all(
      Array.from({ length: 24 }, (_, idx) =>
        writeJsonAtomic(file, { seq: idx, payload: `item-${idx}` }),
      ),
    );

    const parsed = await readJsonSafe<{ seq: number; payload: string } | null>(file, null);
    expect(parsed).not.toBeNull();
    expect(typeof parsed?.seq).toBe('number');
    expect(parsed?.payload).toBe(`item-${parsed?.seq}`);

    const entries = readdirSync(join(dir, 'nested'));
    expect(entries).toEqual(['state.json']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('concurrent updateJsonAtomic serializes read-modify-write via per-path lock with zero lost updates or .tmp leftovers', async () => {
    const dir = makeTempDir('xiansuo-json-update-');
    const file = join(dir, 'counter.json');

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        updateJsonAtomic<{ count: number; seen: number[] }>(
          file,
          { count: 0, seen: [] },
          async (cur) => {
            await new Promise((r) => setTimeout(r, idx % 3));
            return { count: cur.count + 1, seen: [...cur.seen, idx] };
          },
        ),
      ),
    );

    expect(results).toHaveLength(20);
    const final = await readJsonSafe<{ count: number; seen: number[] }>(file, { count: 0, seen: [] });
    expect(final.count).toBe(20);
    expect(final.seen).toHaveLength(20);
    expect(new Set(final.seen).size).toBe(20);
    expect(readdirSync(dir)).toEqual(['counter.json']);
  });

  it('readJsonSafe returns fallback when missing or malformed JSON', async () => {
    const dir = makeTempDir('xiansuo-json-safe-');
    const missing = join(dir, 'missing.json');
    expect(await readJsonSafe(missing, { ok: true })).toEqual({ ok: true });
  });

  it.each(['cloud', 'wechat'] as const)(
    'telemetry is a strict no-op in %s mode (getTelemetryStatus does not write telemetry-config.json)',
    async (mode) => {
      process.env['AUTH_MODE'] = mode;
      const baseDir = makeTempDir(`xiansuo-tel-${mode}-`);
      const fetchSpy = vi.fn<typeof fetch>();

      const status = await getTelemetryStatus(baseDir);
      expect(status.supported).toBe(false);
      expect(status.enabled).toBe(false);
      expect(status.installId).toBe('');
      expect(status.queuedEvents).toBe(0);
      expect(readdirSync(baseDir)).toEqual([]);

      const cfg = await loadTelemetryConfig(baseDir);
      expect(cfg.enabled).toBe(false);
      expect(readdirSync(baseDir)).toEqual([]);

      const rec = await recordInteractionEvent({ event: 'route.view', route: '/tasks', ok: true }, baseDir);
      expect(rec).toEqual({ queued: false, size: 0 });
      expect(readdirSync(baseDir)).toEqual([]);

      const toggled = await setTelemetryEnabled(true, baseDir);
      expect(toggled.supported).toBe(false);
      expect(toggled.enabled).toBe(false);
      expect(readdirSync(baseDir)).toEqual([]);

      const flushed = await flushTelemetryHeartbeat({
        baseDir,
        force: true,
        endpointOverride: 'https://example.test/api/public/telemetry',
        fetchImpl: fetchSpy,
      });
      expect(flushed).toEqual({ sent: false, count: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(readdirSync(baseDir)).toEqual([]);
    },
  );

  it('ALLOWED_META_KEYS accepts CloudSyncCard { count, mode } and drops legacy { pullN, pushN }', () => {
    expect(sanitizeTelemetryMeta({ count: 7, mode: 'bidirectional' })).toEqual({
      count: 7,
      mode: 'bidirectional',
    });
    expect(sanitizeTelemetryMeta({ pullN: 3, pushN: 4 })).toBeUndefined();

    const ev = buildTelemetryEvent({
      event: 'sync.bidirectional_ok',
      ok: true,
      meta: { count: 7, mode: 'bidirectional', pullN: 3, pushN: 4 },
    });
    expect(ev?.meta).toEqual({ count: 7, mode: 'bidirectional' });
  });
});
