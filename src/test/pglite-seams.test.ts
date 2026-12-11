// 真实隔离 PGlite 接缝测试：验证原子 kb 并发写入不丢键、任务成果重做原地覆写不堆重稿、知识库同主题演进默认原地更新。
// 仅在 SELFHOST_TEST_DATABASE_URL 存在（由 npm run test:db 隔离拉起）时执行；含真实数据安全护栏。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env['SELFHOST_TEST_DATABASE_URL'];
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe.skipIf(!url)('架构治理真实数据库接缝（PGlite 隔离库）', () => {
  let dbA: Awaited<ReturnType<typeof loadDb>>;

  async function loadDb(userId: string) {
    const { selfDb } = await import('@/lib/selfhost-db.server');
    return selfDb(userId);
  }

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { pool } = await import('@/lib/selfhost-db.server');
    const tables = ['workbench_materials', 'workbench_tasks', 'workbench_playbooks', 'workbench_settings'] as const;
    for (const t of tables) {
      const hit = await pool().query(`SELECT 1 FROM public.${t} WHERE owner_id NOT IN ($1, $2) LIMIT 1`, [A, B]);
      if (hit.rowCount && hit.rowCount > 0) {
        throw new Error(`安全中止：${t} 中存在真实用户数据，禁止把正在使用的开发库作为测试库！`);
      }
    }
    dbA = await loadDb(A);
  });

  afterAll(async () => {
    const { pool } = await import('@/lib/selfhost-db.server');
    for (const t of ['workbench_results', 'workbench_events', 'workbench_tasks', 'workbench_materials', 'workbench_settings'] as const) {
      await pool().query(`DELETE FROM public.${t} WHERE owner_id IN ($1, $2)`, [A, B]);
    }
    await pool().end();
  });

  it('8 路并发 mutateKb 写入不同板块切片，FOR UPDATE 事务合并后零字段丢失', async () => {
    const { mutateKb, readKb } = await import('@/lib/kb-settings.server');

    await Promise.all([
      mutateKb(dbA, A, () => ({ patch: { folders: ['我的业务/产品', '客户资料'] }, result: 'folders' })),
      mutateKb(dbA, A, () => ({ patch: { roots: ['工作目录A'] }, result: 'roots' })),
      mutateKb(dbA, A, () => ({ patch: { dupOk: ['fp-1'] }, result: 'dupOk' })),
      mutateKb(dbA, A, () => ({ patch: { conflictMutedPairs: ['m1|m2'] }, result: 'conflictMutedPairs' })),
      mutateKb(dbA, A, () => ({
        patch: {
          taskMeta: {
            '33333333-3333-4333-8333-333333333333': { startAt: '2026-12-09', dueDate: '2026-12-10' },
          },
        },
        result: 'taskMeta',
      })),
      mutateKb(dbA, A, (kb) => ({
        patch: {
          bridge: {
            ...kb.bridge,
            primaryEngine: {
              ...kb.bridge.primaryEngine,
              mode: 'device',
              model: 'gemini-4-neon-xhigh',
              strictNoFallback: true,
              updatedAt: '2026-12-09T15:00:00Z',
            },
          },
        },
        result: 'bridge',
      })),
      mutateKb(dbA, A, () => ({
        patch: {
          systemDefaultSops: { knowledge: '44444444-4444-4444-8444-444444444444' },
        },
        result: 'systemDefaultSops',
      })),
      mutateKb(dbA, A, () => ({
        patch: {
          mirrorDir: '/tmp/mirror-test',
        },
        result: 'mirrorDir',
      })),
    ]);

    const finalKb = await readKb(dbA);
    expect(finalKb.folders).toEqual(['我的业务/产品', '客户资料']);
    expect(finalKb.roots).toEqual(['工作目录A']);
    expect(finalKb.dupOk).toEqual(['fp-1']);
    expect(finalKb.conflictMutedPairs).toEqual(['m1|m2']);
    expect(finalKb.taskMeta['33333333-3333-4333-8333-333333333333']?.startAt).toBe('2026-12-09');
    expect(finalKb.bridge.primaryEngine.mode).toBe('device');
    expect(finalKb.bridge.primaryEngine.strictNoFallback).toBe(true);
    expect(finalKb.systemDefaultSops.knowledge).toBe('44444444-4444-4444-8444-444444444444');
    expect(finalKb.mirrorDir).toBe('/tmp/mirror-test');
  });

  it('upsertTaskOutputMaterials 步骤重做再确认时原地覆盖，不产生重复知识库文件', async () => {
    const { upsertTaskOutputMaterials } = await import('@/lib/knowledge-store.server');
    const made = await dbA
      .from('workbench_tasks')
      .insert({ owner_id: A, title: '朋友圈日更测试', state: { steps: [] } })
      .select('id')
      .single();
    expect(made.error).toBeNull();
    const taskId = made.data!.id;

    await upsertTaskOutputMaterials(dbA, A, taskId, [
      {
        path: '每日成品/朋友圈',
        title: '12/9 认知圈初稿',
        content: '第一版正文内容',
        business: '朋友圈日更',
        step_id: 's2',
      },
    ]);
    await upsertTaskOutputMaterials(dbA, A, taskId, [
      {
        path: '每日成品/朋友圈',
        title: '12/9 认知圈重做定稿',
        content: '第二版重做后的正文内容',
        business: '朋友圈日更',
        step_id: 's2',
      },
    ]);

    const rows = await dbA
      .from('workbench_materials')
      .select('id,title,content,category')
      .eq('task_id', taskId);
    expect(rows.error).toBeNull();
    expect(rows.data).toHaveLength(1);
    expect(rows.data?.[0]?.title).toBe('12/9 认知圈重做定稿');
    expect(rows.data?.[0]?.content).toBe('第二版重做后的正文内容');
  });

  it('writeKnowledgeDoc 默认识别同主题演进版本原地更新，显式 create_new 才新建分叉', async () => {
    const { writeKnowledgeDoc } = await import('@/lib/knowledge-store.server');

    const first = await writeKnowledgeDoc(dbA, A, {
      title: '产品定价总表 v1',
      category: '我的业务/报价',
      content: '旧版价格：1980 元',
    });
    expect(first.action).toBe('created');

    const second = await writeKnowledgeDoc(dbA, A, {
      title: '产品定价总表（最新定稿）',
      category: '我的业务/报价',
      content: '新版价格：2980 元',
    });
    expect(second.action).toBe('updated');
    expect(second.id).toBe(first.id);

    const third = await writeKnowledgeDoc(dbA, A, {
      title: '产品定价总表（渠道专版）',
      category: '我的业务/报价',
      content: '渠道版价格：3980 元',
      mode: 'create_new',
    });
    expect(third.action).toBe('created');
    expect(third.id).not.toBe(first.id);

    const all = await dbA
      .from('workbench_materials')
      .select('id,title,content')
      .eq('category', '我的业务/报价');
    expect(all.data).toHaveLength(2);
    expect(all.data?.find((r) => r.id === first.id)?.content).toBe('新版价格：2980 元');

    // 不同明确日期的文档（如 12-08 复盘 vs 12-09 复盘）严禁模糊覆写，必须独立保留
    const dec08 = await writeKnowledgeDoc(dbA, A, {
      title: '2026-12-08 直播复盘纪要',
      category: '活动复盘',
      content: '12月8日直播复盘内容',
    });
    const dec09 = await writeKnowledgeDoc(dbA, A, {
      title: '2026-12-09 直播复盘纪要',
      category: '活动复盘',
      content: '12月9日直播复盘内容',
    });
    expect(dec08.action).toBe('created');
    expect(dec09.action).toBe('created');
    expect(dec09.id).not.toBe(dec08.id);
  });
});
