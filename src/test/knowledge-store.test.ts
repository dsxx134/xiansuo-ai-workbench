import { beforeEach, describe, expect, it, vi } from 'vitest';

const mirrorMock = vi.fn(async () => undefined);
vi.mock('@/lib/kb-mirror.server', () => ({
  mirrorIfLocal: mirrorMock,
}));

import {
  CONNECTOR_REGISTRY,
  WHISPER,
  actionOf,
  buildArgs,
  connectorBySource,
  getConnectorDescriptor,
} from '@/lib/connectors/connector';
import { saveBatch, writeKnowledgeDoc } from '@/lib/knowledge-store.server';

const USER = '00000000-0000-4000-8000-000000000077';

function createMaterialDb(initialRows: Record<string, unknown>[] = []) {
  const tables: Record<string, Record<string, unknown>[]> = {
    workbench_materials: initialRows.map((r) => ({ ...r })),
    workbench_settings: [{ owner_id: USER, kb: { folders: [] } }],
  };
  let seq = 1;
  const nextId = () => `10000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

  function query(table: string) {
    let op: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let payload: unknown = null;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];

    const run = () => {
      const store = tables[table] ?? [];
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const row = {
            id: nextId(),
            deleted_at: null,
            path: '',
            source: '',
            alias: '',
            real_name: '',
            ...(item as Record<string, unknown>),
          };
          store.push(row);
          return row;
        });
        return inserted;
      }
      if (op === 'update') {
        const patch = payload as Record<string, unknown>;
        const matched = store.filter((r) => filters.every((fn) => fn(r)));
        for (const r of matched) Object.assign(r, patch);
        return matched;
      }
      if (op === 'upsert') {
        const row = payload as Record<string, unknown>;
        if (store.length) Object.assign(store[0]!, row);
        else store.push({ ...row });
        return store;
      }
      return store.filter((r) => filters.every((fn) => fn(r)));
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: unknown) => {
        op = 'insert';
        payload = v;
        return chain;
      },
      update: (v: unknown) => {
        op = 'update';
        payload = v;
        return chain;
      },
      upsert: (v: unknown) => {
        op = 'upsert';
        payload = v;
        return chain;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) === val);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return chain;
      },
      not: (col: string, _op: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) !== val);
        return chain;
      },
      limit: () => chain,
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) =>
        resolve({ data: run(), error: null }),
    };
    return chain;
  }

  return {
    db: { from: (t: string) => query(t) } as never,
    tables,
  };
}

beforeEach(() => {
  mirrorMock.mockClear();
});

describe('KnowledgeRepository (saveBatch / writeKnowledgeDoc) & Connector Registry', () => {
  it('saveBatch resolves path conflicts, writes updated_at on every row, and calls mirrorIfLocal exactly once per batch', async () => {
    const { db, tables } = createMaterialDb([
      {
        id: 'existing-1',
        owner_id: USER,
        kind: 'knowledge',
        title: '已有报价表',
        category: '产品',
        content: '旧报价',
        source: 'manual',
        path: '产品/price.md',
        deleted_at: null,
        updated_at: '2026-12-01T00:00:00Z',
      },
    ]);

    const res = await saveBatch(
      db,
      USER,
      [
        { title: '文档一', category: '产品', content: '内容一', path: '产品/price.md', source: 'feishu:docx:1' },
        { title: '文档二', category: '产品', content: '内容二', path: '产品/price.md', source: 'feishu:docx:2' },
        { title: '文档三', category: '案例', content: '内容三', path: '案例/case.md', source: 'feishu:docx:3' },
        { title: '文档四', category: '案例', content: '内容四', path: '案例/case.md', source: 'feishu:docx:4' },
      ],
      { onPathConflict: 'suffix' },
    );

    expect(res.added).toBe(4);
    expect(res.items.map((i) => i.path)).toEqual([
      '产品/price (2).md',
      '产品/price (3).md',
      '案例/case.md',
      '案例/case (2).md',
    ]);
    for (const row of tables['workbench_materials']!.slice(1)) {
      expect(typeof row['updated_at']).toBe('string');
      expect((row['updated_at'] as string).length).toBeGreaterThan(10);
    }
    expect(mirrorMock).toHaveBeenCalledTimes(1);

    // Batch with skipMirror: true must not trigger mirrorIfLocal
    mirrorMock.mockClear();
    await saveBatch(
      db,
      USER,
      [{ title: '静默导入', category: '产品', content: '不镜像', path: '产品/quiet.md' }],
      { skipMirror: true },
    );
    expect(mirrorMock).not.toHaveBeenCalled();
  });

  it('writeKnowledgeDoc handles unique path conflicts (update / suffix / error) and sets updated_at', async () => {
    const { db, tables } = createMaterialDb([
      {
        id: 'doc-1',
        owner_id: USER,
        kind: 'knowledge',
        title: '旧标题',
        category: '产品',
        content: '旧正文',
        source: 'manual',
        path: 'docs/guide.md',
        deleted_at: null,
        updated_at: '2026-12-01T00:00:00Z',
      },
    ]);

    await expect(
      writeKnowledgeDoc(
        db,
        USER,
        { title: '碰撞', category: '产品', content: '新正文', path: 'docs/guide.md' },
        { onPathConflict: 'error' },
      ),
    ).rejects.toThrow(/已存在/);

    const suffixed = await writeKnowledgeDoc(
      db,
      USER,
      { title: '新副本', category: '产品', content: '副本正文', path: 'docs/guide.md', mode: 'create_new' },
      { onPathConflict: 'suffix' },
    );
    expect(suffixed.action).toBe('created');
    const createdRow = tables['workbench_materials']!.find((r) => r['id'] === suffixed.id);
    expect(createdRow?.['path']).toBe('docs/guide (2).md');
    expect(createdRow?.['updated_at']).toBeTruthy();

    const updated = await writeKnowledgeDoc(
      db,
      USER,
      { title: '全新标题覆盖同路径', category: '产品', content: '覆盖正文', path: 'docs/guide.md' },
      { onPathConflict: 'update' },
    );
    expect(updated.action).toBe('updated');
    expect(updated.id).toBe('doc-1');
    expect(tables['workbench_materials']![0]!['updated_at']).not.toBe('2026-12-01T00:00:00Z');
    expect(mirrorMock).toHaveBeenCalledTimes(2);
  });

  it('CONNECTOR_REGISTRY covers [feishu, tmeet, dedao, whisper] and WHISPER validates safe CLI args', () => {
    expect(CONNECTOR_REGISTRY.map((c) => c.id)).toEqual(['feishu', 'tmeet', 'dedao', 'whisper']);
    expect(getConnectorDescriptor('whisper')).toMatchObject({
      id: 'whisper',
      authKind: 'local_binary',
      supportsIncremental: false,
      supportsMinutes: false,
      syncHandler: 'whisper',
      sourcePrefixes: ['whisper:'],
      cli: WHISPER,
    });
    expect(connectorBySource('whisper:audio:abc123')?.id).toBe('whisper');
    expect(connectorBySource('feishu:minute:min_123')?.id).toBe('feishu');
    expect(connectorBySource('tmeet:record:rec_1')?.id).toBe('tmeet');
    expect(connectorBySource('getnote:note:999')?.id).toBe('dedao');

    const action = actionOf(WHISPER, 'transcribe');
    expect(buildArgs(action, { file: 'meeting.m4a', model: 'base' })).toEqual([
      'meeting.m4a',
      '--model',
      'base',
      '--language',
      'Chinese',
      '--output_format',
      'txt',
      '--output_dir',
      '.',
    ]);
    expect(() => buildArgs(action, { file: '-rf', model: 'base' })).toThrow();
    expect(() => buildArgs(action, { file: '../secret.m4a', model: 'base' })).toThrow();
  });
});
