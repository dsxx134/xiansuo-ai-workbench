// 自己服务器上的数据层：对着真实的 PostgreSQL 检查“读不到、改不了别人的数据”和各类读写写法。
// 需要 SELFHOST_TEST_DATABASE_URL（已执行过 scripts/selfhost-migrate.mjs 的空库）；没有就跳过。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env['SELFHOST_TEST_DATABASE_URL'];
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe.skipIf(!url)('自己服务器的数据层', () => {
  let dbA: Awaited<ReturnType<typeof load>>; let dbB: Awaited<ReturnType<typeof load>>;
  async function load(userId: string) { const { selfDb } = await import('@/lib/selfhost-db.server'); return selfDb(userId); }
  beforeAll(async () => { process.env['DATABASE_URL'] = url; dbA = await load(A); dbB = await load(B); });
  afterAll(async () => { const { pool } = await import('@/lib/selfhost-db.server'); await pool().query('DELETE FROM public.workbench_tasks; DELETE FROM public.workbench_materials; DELETE FROM public.workbench_settings; DELETE FROM public.workbench_playbooks; DELETE FROM public.workbench_versions;'); await pool().end(); });

  it('一个人建的任务，另一个人读不到、改不了、删不掉', async () => {
    const made = await dbA.from('workbench_tasks').insert({ owner_id: A, title: '甲的任务', state: { steps: [] } }).select('*').single();
    expect(made.error).toBeNull();
    const id = made.data!.id;
    expect(typeof made.data!.created_at).toBe('string');
    expect((await dbB.from('workbench_tasks').select('*').eq('id', id).maybeSingle()).data).toBeNull();
    await dbB.from('workbench_tasks').update({ title: '被乙改了' }).eq('id', id);
    await dbB.from('workbench_tasks').delete().eq('id', id);
    const again = await dbA.from('workbench_tasks').select('title').eq('id', id).single();
    expect(again.data?.title).toBe('甲的任务');
  });

  it('不能把数据记到别人名下', async () => {
    const r = await dbB.from('workbench_tasks').insert({ owner_id: A, title: '冒名', state: {} });
    expect(r.error).not.toBeNull();
  });

  it('按版本号保存任务：版本号不对就拒绝，别人的任务也拒绝', async () => {
    const made = await dbA.from('workbench_tasks').insert({ owner_id: A, title: '版本', state: {} }).select('*').single();
    const id = made.data!.id;
    const ok = await dbA.rpc('apply_workbench_task', { p_id: id, p_revision: made.data!.revision, p_state: { a: 1 }, p_action: 'answer', p_results: [] });
    expect(ok.error).toBeNull(); expect(ok.data).toBe(made.data!.revision + 1);
    const stale = await dbA.rpc('apply_workbench_task', { p_id: id, p_revision: made.data!.revision, p_state: { a: 2 }, p_action: 'answer', p_results: [] });
    expect(stale.error).not.toBeNull();
    const other = await dbB.rpc('apply_workbench_task', { p_id: id, p_revision: made.data!.revision + 1, p_state: { a: 3 }, p_action: 'answer', p_results: [] });
    expect(other.error).not.toBeNull();
    expect((await dbA.from('workbench_tasks').select('state').eq('id', id).single()).data?.state).toEqual({ a: 1 });
  });

  it('列表、计数、分页、搜索、批量写入、设置覆盖都能用', async () => {
    const rows = ['抖音选题', '朋友圈文案', '客户访谈'].map((title) => ({ owner_id: A, kind: 'knowledge', title, content: `${title}的正文`, path: `内容/${title}.md`, category: '内容' }));
    expect((await dbA.from('workbench_materials').insert(rows).select('id')).data).toHaveLength(3);
    const page = await dbA.from('workbench_materials').select('*', { count: 'exact' }).order('title', { ascending: true }).range(0, 1);
    expect(page.count).toBe(3); expect(page.data).toHaveLength(2);
    const found = await dbA.from('workbench_materials').select('id,content').or('title.ilike.%朋友圈%,path.ilike.%朋友圈%,content.ilike.%朋友圈%').limit(30);
    expect(found.data).toHaveLength(1);
    expect((await dbB.from('workbench_materials').select('id').limit(10)).data).toHaveLength(0);
    const ids = (await dbA.from('workbench_materials').select('id').eq('kind', 'knowledge').not('proposed_category', 'is', null)).data!;
    expect(ids).toHaveLength(0);
    const all = (await dbA.from('workbench_materials').select('id').neq('path', '')).data!.map((m) => m.id);
    expect((await dbA.from('workbench_materials').update({ proposed_category: '客户' }).in('id', all).eq('kind', 'knowledge')).error).toBeNull();
    expect((await dbA.from('workbench_materials').select('id').not('proposed_category', 'is', null)).data).toHaveLength(3);
    expect((await dbA.from('workbench_settings').upsert({ owner_id: A, kb: { roots: ['甲'] } })).error).toBeNull();
    expect((await dbA.from('workbench_settings').upsert({ owner_id: A, kb: { roots: ['甲', '乙'] } })).error).toBeNull();
    expect((await dbA.from('workbench_settings').select('kb').maybeSingle()).data?.kb).toEqual({ roots: ['甲', '乙'] });
    expect((await dbB.from('workbench_settings').select('kb').maybeSingle()).data).toBeNull();
    expect((await dbA.from('workbench_tasks').select('state').eq('state->>playbookId', 'none').limit(5)).error).toBeNull();
  });

  it('只接受认识的表和字段名', async () => {
    expect(() => dbA.from('pg_user' as 'workbench_tasks')).toThrow();
    expect((await dbA.from('workbench_tasks').select('id; drop table x' as 'id')).error).not.toBeNull();
  });
});
