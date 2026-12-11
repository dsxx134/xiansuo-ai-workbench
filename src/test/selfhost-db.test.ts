// 自己服务器上的数据层：对着真实的 PostgreSQL 检查“读不到、改不了别人的数据”和各类读写写法。
// 需要 SELFHOST_TEST_DATABASE_URL（已执行过 scripts/selfhost-migrate.mjs 的空库）；没有就跳过。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env['SELFHOST_TEST_DATABASE_URL'];
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe.skipIf(!url)('自己服务器的数据层', () => {
  let dbA: Awaited<ReturnType<typeof load>>; let dbB: Awaited<ReturnType<typeof load>>;
  async function load(userId: string) { const { selfDb } = await import('@/lib/selfhost-db.server'); return selfDb(userId); }
  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { pool } = await import('@/lib/selfhost-db.server');
    const tables = ['workbench_materials', 'workbench_tasks', 'workbench_playbooks', 'workbench_settings'] as const;
    for (const t of tables) {
      const hit = await pool().query(`SELECT 1 FROM public.${t} WHERE owner_id NOT IN ($1, $2) LIMIT 1`, [A, B]);
      if (hit.rowCount && hit.rowCount > 0) {
        throw new Error(`安全中止：${t} 中存在真实用户数据，禁止把正在使用的开发库作为测试库！请使用 npm run test:db 跑在隔离临时库上。`);
      }
    }
    dbA = await load(A); dbB = await load(B);
  });
  afterAll(async () => {
    const { pool } = await import('@/lib/selfhost-db.server');
    const scopedTables = [
      'workbench_skills',
      'workbench_results',
      'workbench_events',
      'workbench_chat_messages',
      'workbench_task_layout_backups',
      'workbench_tasks',
      'workbench_materials',
      'workbench_settings',
      'workbench_versions',
      'workbench_playbooks',
    ] as const;
    for (const t of scopedTables) {
      await pool().query(`DELETE FROM public.${t} WHERE owner_id IN ($1, $2)`, [A, B]);
    }
    await pool().end();
  });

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

  it('每一张存个人数据的表：别人读不到、改不了、删不掉，也不能冒名写入', async () => {
    const task = (await dbA.from('workbench_tasks').insert({ owner_id: A, title: '隔离用', state: {} }).select('id').single()).data!.id;
    const book = (await dbA.from('workbench_playbooks').insert({ owner_id: A, title: '甲的 SOP' }).select('id').single()).data!.id;
    const rows: Record<string, Record<string, unknown>> = {
      workbench_playbooks: { title: '甲的另一套 SOP' },
      workbench_versions: { playbook_id: book, version: 1, steps: [] },
      workbench_results: { task_id: task, title: '甲的成果' },
      workbench_events: { task_id: task, action: 'start' },
      workbench_materials: { title: '甲的资料', content: '只有甲能看' },
      workbench_chat_messages: { surface: 'tasks', role: 'user', content: '甲说的话' },
      workbench_task_layout_backups: { snapshot: [] },
    };
    for (const [table, row] of Object.entries(rows)) {
      const t = table as 'workbench_materials';
      const made = await dbA.from(t).insert({ owner_id: A, ...row } as never).select('id').single();
      expect(made.error, `${table} 写入`).toBeNull();
      const id = (made.data as { id: string }).id;
      expect((await dbB.from(t).select('id').eq('id', id).maybeSingle()).data, `${table} 被别人读到`).toBeNull();
      expect((await dbB.from(t).select('id').limit(50)).data, `${table} 列表漏给别人`).toHaveLength(0);
      await dbB.from(t).update({ owner_id: B } as never).eq('id', id);
      await dbB.from(t).delete().eq('id', id);
      expect((await dbA.from(t).select('id').eq('id', id).maybeSingle()).data, `${table} 被别人改走或删掉`).not.toBeNull();
      expect((await dbB.from(t).insert({ owner_id: A, ...row } as never)).error, `${table} 被冒名写入`).not.toBeNull();
    }
  });

  it('删任务：过程记录和成果一起删；归档文件按选择保留或一起删；别人删不掉', async () => {
    const mk = async (title: string) => (await dbA.from('workbench_tasks').insert({ owner_id: A, title, state: {} }).select('id').single()).data!.id;
    const [t1, t2] = [await mk('要删的一'), await mk('要删的二')];
    for (const t of [t1, t2]) {
      await dbA.from('workbench_results').insert({ owner_id: A, task_id: t, title: '成果' });
      await dbA.from('workbench_events').insert({ owner_id: A, task_id: t, action: 'start' });
      await dbA.from('workbench_materials').insert({ owner_id: A, kind: 'knowledge', title: `归档-${t}`, content: 'x', task_id: t });
    }
    await dbA.from('workbench_settings').upsert({ owner_id: A, last_task_id: t1 });
    expect((await dbB.rpc('delete_workbench_tasks', { p_ids: [t1, t2], p_with_files: true })).data).toBe(0);
    expect((await dbA.from('workbench_tasks').select('id').in('id', [t1, t2])).data).toHaveLength(2);
    expect((await dbA.rpc('delete_workbench_tasks', { p_ids: [t1], p_with_files: false })).data).toBe(1);
    expect((await dbA.from('workbench_results').select('id').eq('task_id', t1)).data).toHaveLength(0);
    expect((await dbA.from('workbench_events').select('id').eq('task_id', t1)).data).toHaveLength(0);
    expect((await dbA.from('workbench_materials').select('id').eq('task_id', t1)).data).toHaveLength(1);
    expect((await dbA.from('workbench_settings').select('last_task_id').maybeSingle()).data?.last_task_id).toBeNull();
    expect((await dbA.rpc('delete_workbench_tasks', { p_ids: [t2], p_with_files: true })).data).toBe(1);
    expect((await dbA.from('workbench_materials').select('id').eq('task_id', t2)).data).toHaveLength(0);
  });

  it('删单份成果：任务保留并按版本号同步卡片；版本号不对整件事不动；别人删不掉', async () => {
    const task = (await dbA.from('workbench_tasks').insert({ owner_id: A, title: '留着的任务', state: { n: 2 } }).select('*').single()).data!;
    const res = (await dbA.from('workbench_results').insert({ owner_id: A, task_id: task.id, title: '第 1 篇' }).select('id').single()).data!.id;
    expect((await dbB.rpc('delete_workbench_result', { p_id: res })).error).not.toBeNull();
    expect((await dbA.rpc('delete_workbench_result', { p_id: res, p_task_id: task.id, p_revision: task.revision + 5, p_state: { n: 1 } })).error).not.toBeNull();
    expect((await dbA.from('workbench_results').select('id').eq('id', res).maybeSingle()).data).not.toBeNull();
    const ok = await dbA.rpc('delete_workbench_result', { p_id: res, p_task_id: task.id, p_revision: task.revision, p_state: { n: 1 } });
    expect(ok.error).toBeNull(); expect(ok.data).toBe(task.revision + 1);
    expect((await dbA.from('workbench_results').select('id').eq('id', res).maybeSingle()).data).toBeNull();
    expect((await dbA.from('workbench_tasks').select('state').eq('id', task.id).single()).data?.state).toEqual({ n: 1 });
  });

  it('删 SOP 带走各个版本；删资料后引用它的成果保留、关联清空；批量删资料返回编号', async () => {
    const book = (await dbA.from('workbench_playbooks').insert({ owner_id: A, title: '要删的 SOP' }).select('id').single()).data!.id;
    await dbA.from('workbench_versions').insert({ owner_id: A, playbook_id: book, version: 1, steps: [] });
    expect((await dbB.from('workbench_playbooks').delete().eq('id', book).select('id')).data).toHaveLength(0);
    expect((await dbA.from('workbench_playbooks').delete().eq('id', book).select('id')).data).toHaveLength(1);
    expect((await dbA.from('workbench_versions').select('id').eq('playbook_id', book)).data).toHaveLength(0);
    const mat = (await dbA.from('workbench_materials').insert({ owner_id: A, title: '被引用的资料', content: 'x' }).select('id').single()).data!.id;
    const res = (await dbA.from('workbench_results').insert({ owner_id: A, title: '引用资料的成果', material_id: mat }).select('id').single()).data!.id;
    expect((await dbA.from('workbench_materials').delete().in('id', [mat]).select('id')).data).toHaveLength(1);
    const kept = await dbA.from('workbench_results').select('material_id,owner_id').eq('id', res).single();
    expect(kept.data?.material_id).toBeNull(); expect(kept.data?.owner_id).toBe(A);
  });

  it('清空我的全部数据：只清自己的，别人的原样还在', async () => {
    await dbB.from('workbench_tasks').insert({ owner_id: B, title: '乙的任务', state: {} });
    await dbB.from('workbench_materials').insert({ owner_id: B, title: '乙的资料', content: 'y' });
    expect((await dbA.rpc('wipe_workbench_data')).error).toBeNull();
    for (const t of ['workbench_tasks', 'workbench_results', 'workbench_playbooks', 'workbench_versions', 'workbench_events', 'workbench_materials', 'workbench_chat_messages', 'workbench_task_layout_backups', 'workbench_settings'] as const) {
      expect((await dbA.from(t).select('*').limit(5)).data, `${t} 没清干净`).toHaveLength(0);
    }
    expect((await dbB.from('workbench_tasks').select('id').limit(5)).data).toHaveLength(1);
    expect((await dbB.from('workbench_materials').select('id').limit(5)).data).toHaveLength(1);
  });

  it('说过的话：跟着任务存，按时间读回，别人读不到；任务删了一起没', async () => {
    const task = await dbA.from('workbench_tasks').insert({ owner_id: A, title: '记话', state: { status: 'confirming' } as never }).select('id').single();
    const tid = task.data!.id;
    const ins = await dbA.from('workbench_remarks').insert([{ id: crypto.randomUUID(), owner_id: A, task_id: tid, step_id: 'final', step_title: '写成稿', kind: 'answer', said: '老学员免费', asked: '报名口径？', about: { materialIds: [] }, parent_id: null, status: 'raw', created_at: new Date().toISOString() }] as never);
    expect(ins.error).toBeNull();
    const mine = await dbA.from('workbench_remarks').select('id,task_id,step_id,step_title,kind,said,asked,parent_id,status,created_at').eq('task_id', tid).order('created_at').limit(300);
    expect(mine.data?.map((r) => r.said)).toEqual(['老学员免费']);
    expect((await dbB.from('workbench_remarks').select('id').eq('task_id', tid).limit(10)).data).toEqual([]);
    expect((await dbA.from('workbench_remarks').select('id,step_id,created_at').in('kind', ['answer', 'input']).order('created_at', { ascending: false }).limit(200)).data?.length).toBe(1);
    await dbA.from('workbench_remarks').update({ status: 'sorted' } as never).in('id', mine.data!.map((r) => r.id));
    await dbA.rpc('delete_workbench_tasks', { p_ids: [tid], p_with_files: false });
    expect((await dbA.from('workbench_remarks').select('id').eq('task_id', tid).limit(10)).data).toEqual([]);
  });

  it('账号里的 Skill：自己能存、改、读、删，别人读不到也删不掉；清空数据时一起清', async () => {
    const made = await dbA.from('workbench_skills').insert({ owner_id: A, name: '口语化写法', description: '短句', content: '# 规范' }).select('id,name').single();
    expect(made.error).toBeNull();
    const id = made.data!.id;
    expect((await dbB.from('workbench_skills').select('id').eq('id', id).maybeSingle()).data).toBeNull();
    await dbB.from('workbench_skills').delete().eq('id', id);
    const changed = await dbA.from('workbench_skills').update({ name: '改名', updated_at: new Date().toISOString() }).eq('id', id).select('id,name').maybeSingle();
    expect(changed.data?.name).toBe('改名');
    expect((await dbA.from('workbench_skills').select('id,name,description,content,updated_at').order('created_at', { ascending: false }).limit(100)).data?.length).toBe(1);
    expect((await dbB.from('workbench_skills').insert({ owner_id: A, name: '冒名', content: 'x' })).error).not.toBeNull();
    expect((await dbA.from('workbench_skills').delete().eq('id', id).select('id')).data?.length).toBe(1);
  });

  it('只接受认识的表和字段名', async () => {
    expect(() => dbA.from('pg_user' as 'workbench_tasks')).toThrow();
    expect((await dbA.from('workbench_tasks').select('id; drop table x' as 'id')).error).not.toBeNull();
    expect((await dbA.from('workbench_settings').upsert({ owner_id: A }, { onConflict: 'id; drop table x' })).error).not.toBeNull();
    expect((await dbA.from('workbench_settings').upsert({ owner_id: A }, { onConflict: '' })).error).not.toBeNull();
  });

  it('upsert 支持自定义逗号分隔 onConflict 目标列（单列与组合唯一键）', async () => {
    const id = crypto.randomUUID();
    const first = await dbA
      .from('workbench_playbooks')
      .upsert(
        { id, owner_id: A, title: '初版 SOP', purpose: 'v1' },
        { onConflict: 'id,owner_id' },
      )
      .select('id,title,purpose')
      .single();
    expect(first.error).toBeNull();
    expect(first.data?.title).toBe('初版 SOP');

    const second = await dbA
      .from('workbench_playbooks')
      .upsert(
        { id, owner_id: A, title: '更新版 SOP', purpose: 'v2' },
        { onConflict: 'id, owner_id' },
      )
      .select('id,title,purpose')
      .single();
    expect(second.error).toBeNull();
    expect(second.data?.title).toBe('更新版 SOP');
    expect(second.data?.purpose).toBe('v2');
    expect((await dbA.from('workbench_playbooks').select('id').eq('id', id)).data).toHaveLength(1);

    const setRes = await dbA
      .from('workbench_settings')
      .upsert({ owner_id: A, composer: '自定义冲突列' }, { onConflict: 'owner_id' });
    expect(setRes.error).toBeNull();
    expect((await dbA.from('workbench_settings').select('composer').maybeSingle()).data?.composer).toBe('自定义冲突列');
  });

  it('知识库回收站：移入回收站后不挡同路径重导、可恢复、彻底删除只清回收站且隔离他人', async () => {
    const ins = await dbA.from('workbench_materials').insert({ owner_id: A, kind: 'knowledge', title: '旧文件', content: 'old', path: '复用/a.md', source: '目录A' }).select('id').single();
    const oldId = ins.data!.id;
    expect((await dbA.from('workbench_materials').update({ deleted_at: new Date().toISOString() } as never).eq('id', oldId).is('deleted_at' as never, null)).error).toBeNull();
    // 活跃列表看不到，回收站看得到
    expect((await dbA.from('workbench_materials').select('id').eq('id', oldId).is('deleted_at' as never, null)).data).toHaveLength(0);
    expect((await dbA.from('workbench_materials').select('id').eq('id', oldId).not('deleted_at' as never, 'is', null)).data).toHaveLength(1);
    // 别人改不动也删不掉
    expect((await dbB.from('workbench_materials').delete().eq('id', oldId).not('deleted_at' as never, 'is', null).select('id')).data).toHaveLength(0);
    // 同一路径可重新导入（因为唯一索引仅约束 deleted_at IS NULL）
    const fresh = await dbA.from('workbench_materials').insert({ owner_id: A, kind: 'knowledge', title: '新文件', content: 'new', path: '复用/a.md', source: '目录A' }).select('id').single();
    expect(fresh.error).toBeNull();
    // 彻底删除回收站记录不影响新文件
    expect((await dbA.from('workbench_materials').delete().eq('id', oldId).not('deleted_at' as never, 'is', null).select('id')).data).toHaveLength(1);
    expect((await dbA.from('workbench_materials').select('id').eq('id', fresh.data!.id).is('deleted_at' as never, null)).data).toHaveLength(1);
  });

  it('任务对话按任务读、板块对话不带任务的；同一步再确认时成果替换不多存；使用记录能存成列表', async () => {
    const task = (await dbA.from('workbench_tasks').insert({ owner_id: A, title: '带对话的任务', state: {} }).select('*').single()).data!;
    await dbA.from('workbench_chat_messages').insert([{ owner_id: A, surface: 'tasks', role: 'user', content: '任务里说的', task_id: task.id }, { owner_id: A, surface: 'tasks', role: 'user', content: '板块里说的' }] as never);
    expect((await dbA.from('workbench_chat_messages').select('content').eq('task_id', task.id)).data).toEqual([{ content: '任务里说的' }]);
    expect(((await dbA.from('workbench_chat_messages').select('content').is('task_id', null)).data ?? []).some((m) => m.content === '任务里说的')).toBe(false);
    const first = await dbA.rpc('apply_workbench_task', { p_id: task.id, p_revision: task.revision, p_state: {}, p_action: 'resolve', p_results: [{ title: '第一版', step_id: 's1' }, { title: '别的步骤', step_id: 's2' }] });
    expect(first.error).toBeNull();
    await dbA.rpc('apply_workbench_task', { p_id: task.id, p_revision: task.revision + 1, p_state: {}, p_action: 'resolve', p_results: [{ title: '第二版', step_id: 's1' }] });
    expect(((await dbA.from('workbench_results').select('title').eq('task_id', task.id)).data ?? []).map((r) => r.title).sort()).toEqual(['别的步骤', '第二版']);
    const mem = await dbA.from('workbench_memories').insert({ owner_id: A, rule: '开头先说痛点', category: '其他', status: 'confirmed' } as never).select('id').single();
    expect(mem.error).toBeNull();
    await dbA.from('workbench_memories').update({ used_in: [{ taskId: task.id, taskTitle: 't', stepId: 's1', stepTitle: '写', at: 'x' }] } as never).eq('id', mem.data!.id);
    expect((await dbA.from('workbench_memories').select('used_in').eq('id', mem.data!.id).single()).data?.used_in).toHaveLength(1);
  });
});
