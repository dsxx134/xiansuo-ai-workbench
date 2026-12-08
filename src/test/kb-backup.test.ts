import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  BACKUP_MANIFEST_PATH,
  buildBackupZip,
  contentFingerprint,
  parseBackupZip,
  planBackupRestore,
  planMirrorFiles,
  sanitizeSegment,
  validateMirrorPath,
  type BackupMaterialItem,
  type ExistingBackupRef,
} from '@/lib/kb-backup';
import { inspectMirrorDisk, readMirrorBackupFromDisk, writeMirrorTreeToDisk } from '@/lib/kb-mirror.server';

const temps: string[] = [];
afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const sampleItem = (over: Partial<BackupMaterialItem> = {}): BackupMaterialItem => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'knowledge',
  title: '产品定价说明',
  category: '我的业务/产品',
  content: '旗舰版 2999 元，支持团队协作。',
  source: '手动新建',
  path: '',
  alias: '',
  real_name: '',
  updated_at: '2026-12-08T08:00:00.000Z',
  ...over,
});

describe('知识库备份与镜像纯规则', () => {
  it('按分类生成目录、清理非法文件名字符并对同目录重名加后缀', () => {
    const items = [
      sampleItem({ id: '1', title: '报价:单/2026*', category: '我的业务/报价' }),
      sampleItem({ id: '2', title: '报价:单/2026*', category: '我的业务/报价', content: '第二份内容' }),
      sampleItem({ id: '3', kind: 'client', title: '张总', category: '', alias: '客户A' }),
      sampleItem({ id: '4', kind: 'business', title: '主营业务', category: '' }),
    ];
    const { manifest, files } = planMirrorFiles(items, ['客户资料/大健康'], '2026-12-08T09:00:00.000Z');
    expect(sanitizeSegment('../..')).toBe('未命名');
    expect(files.map((f) => f.relPath)).toEqual([
      '我的业务/主营业务.md',
      '客户资料/张总.md',
      '我的业务/报价/报价 单 2026.md',
      '我的业务/报价/报价 单 2026-2.md',
    ]);
    expect(manifest.folders).toEqual(['客户资料/大健康']);
    expect(manifest.items[2]?.shaFingerprint).toBe(contentFingerprint(items[0]!.content));
  });

  it('ZIP 打包解包闭环保留完整元数据；无清单目录 ZIP 自动降级按目录导入', () => {
    const src = [
      sampleItem({ id: 'a1', title: '标准SOP', category: '流程方法/销售', source: 'feishu:docx:doc123' }),
      sampleItem({ id: 'a2', kind: 'client', title: '李姐', category: '', alias: '客户B', content: '需求：短视频获客' }),
    ];
    const zipped = buildBackupZip(src, ['流程方法/销售', '案例'], '2026-12-08T10:00:00.000Z');
    const restored = parseBackupZip(zipped);
    expect(restored.exportedAt).toBe('2026-12-08T10:00:00.000Z');
    expect(restored.folders).toEqual(['案例', '流程方法/销售']);
    expect(restored.items).toHaveLength(2);
    expect(restored.items.find((x) => x.id === 'a1')?.source).toBe('feishu:docx:doc123');
    expect(restored.items.find((x) => x.id === 'a2')?.alias).toBe('客户B');

    const plainZip = zipSync({
      '案例/美业/门店转化.md': strToU8('三个月复购提升到 45%'),
      '忽略.png': new Uint8Array([1, 2, 3]),
    });
    const fallback = parseBackupZip(plainZip);
    expect(fallback.exportedAt).toBeNull();
    expect(fallback.skipped).toBe(1);
    expect(fallback.items[0]).toMatchObject({
      kind: 'knowledge',
      title: '门店转化',
      category: '案例/美业',
      content: '三个月复购提升到 45%',
    });
  });

  it('幂等去重恢复：完全相同跳过；冲突时按策略跳过原件或保留两份', () => {
    const same = sampleItem({ id: 'u1', title: '完全一致', content: '原文不动' });
    const conflictIncoming = sampleItem({
      id: 'u2',
      title: '会议纪要',
      category: '我的业务',
      source: 'feishu:minute:m1',
      content: '备份里更新后的会议纪要',
    });
    const brandNew = sampleItem({ id: 'u3', title: '全新资料', content: '新添入的内容' });

    const existing: ExistingBackupRef[] = [
      { id: 'other-id', kind: 'knowledge', title: '完全一致', category: '我的业务/产品', path: '', source: '手动新建', content: '原文不动' },
      { id: 'u2', kind: 'knowledge', title: '会议纪要', category: '我的业务', path: '', source: 'feishu:minute:m1', content: '数据库里旧版本纪要' },
    ];

    const skipPlan = planBackupRestore([same, conflictIncoming, brandNew], existing, 'skip_existing');
    expect(skipPlan.skipped).toBe(1);
    expect(skipPlan.conflicts).toBe(1);
    expect(skipPlan.toInsert.map((x) => x.title)).toEqual(['全新资料']);

    const bothPlan = planBackupRestore([same, conflictIncoming, brandNew], existing, 'keep_both');
    expect(bothPlan.skipped).toBe(1);
    expect(bothPlan.conflicts).toBe(1);
    expect(bothPlan.toInsert.map((x) => x.title)).toEqual(['会议纪要（备份恢复）', '全新资料']);
    expect(bothPlan.toInsert[0]?.path).toBe('');
  });

  it('路径校验阻止写入代码仓库内部、系统根目录和用户主目录本身', () => {
    const opts = { cwd: '/Users/demo/repo/workbench', home: '/Users/demo' };
    expect(validateMirrorPath('/', opts).ok).toBe(false);
    expect(validateMirrorPath('/Users/demo', opts).ok).toBe(false);
    expect(validateMirrorPath('/Users/demo/repo/workbench/backup', opts).ok).toBe(false);
    expect(validateMirrorPath('relative/dir', opts).ok).toBe(false);
    const ok = validateMirrorPath('~/Documents/线索AI知识库备份', opts);
    expect(ok).toEqual({ ok: true, normalized: '/Users/demo/Documents/线索AI知识库备份' });
  });
});

describe('仓外磁盘镜像增量同步与读回', () => {
  it('只写变动文件、清理已移除旧文件但保留用户自放文件，并可完整还原', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xiansuo-mirror-test-'));
    temps.push(dir);

    const a = sampleItem({ id: '1', title: '第一份', category: '产品', content: '内容 A' });
    const b = sampleItem({ id: '2', title: '第二份', category: '产品', content: '内容 B' });

    const first = await writeMirrorTreeToDisk(dir, [a, b], ['产品'], '2026-12-08T10:00:00.000Z');
    expect(first).toMatchObject({ count: 2, written: 2, removed: 0 });

    // 在用户镜像目录放一个用户自己的外部笔记，校验不会被镜像同步删掉。
    const extraPath = join(dir, '我的手写备注.txt');
    await writeFile(extraPath, '用户自己的手记', 'utf8');

    // 把第一份 mtime 回拨以便验证未改动的文件不会被重写。
    const aDisk = join(dir, '产品/第一份.md');
    const past = new Date('2025-01-01T00:00:00.000Z');
    await utimes(aDisk, past, past);

    // 移除第二份、保持第一份不变、新增第三份。
    const c = sampleItem({ id: '3', title: '第三份', category: '案例', content: '内容 C' });
    const second = await writeMirrorTreeToDisk(dir, [a, c], ['产品', '案例'], '2026-12-08T10:05:00.000Z');
    expect(second).toMatchObject({ count: 2, written: 1, removed: 1 });

    const aStat = await stat(aDisk);
    expect(aStat.mtimeMs).toBe(past.getTime());
    expect(await readFile(extraPath, 'utf8')).toBe('用户自己的手记');
    await expect(stat(join(dir, '产品/第二份.md'))).rejects.toThrow();
    // 移除的旧文件应移入 .xiansuo/archive/ 保留历史副本，而不是永久删掉。
    expect(await readFile(join(dir, '.xiansuo/archive/2026-12-08/产品/第二份.md'), 'utf8')).toBe('内容 B');

    // 空库保护：突然传入 0 条时，绝不覆盖或清空已有的仓外镜像与清单。
    const emptyGuard = await writeMirrorTreeToDisk(dir, [], [], '2026-12-08T10:06:00.000Z');
    expect(emptyGuard.skippedEmptyGuard).toBe(true);
    expect(await readFile(aDisk, 'utf8')).toBe('内容 A');

    const inspected = await inspectMirrorDisk(dir);
    expect(inspected).toEqual({
      exists: true,
      fileCount: 2,
      exportedAt: '2026-12-08T10:05:00.000Z',
      foldersCount: 2,
    });

    const restored = await readMirrorBackupFromDisk(dir);
    expect(restored.folders).toEqual(['案例', '产品']);
    expect(restored.items.map((x) => `${x.category}/${x.title}:${x.content}`)).toEqual([
      '案例/第三份:内容 C',
      '产品/第一份:内容 A',
    ]);
    await mkdir(join(dir, '子级'), { recursive: true });
    const manifestText = await readFile(join(dir, BACKUP_MANIFEST_PATH), 'utf8');
    expect(manifestText).toContain('第一份');
  });
});
