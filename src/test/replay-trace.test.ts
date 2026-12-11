import { describe, expect, it } from 'vitest';
import {
  applyJsonPatch,
  buildKbCheckpoints,
  byteLengthUtf8,
  collectImagePool,
  compactInversePatch,
  diffJson,
  formatTraceCode,
  hydrateImagesFromPool,
  MISSING_IMAGE_DATA_URL,
  parseTraceCode,
  replayInversePatches,
  stripLargeImagesForPatch,
  synthesizeVirtualTaskStepState,
  TRACE_PATCH_ACTION,
  type JsonPatchOp,
} from '@/lib/replay-trace';
import {
  listReplayEntries,
  listTaskReplayTimeline,
  recordBoardTracePatch,
  recordTaskTracePatch,
  resolveReplaySnapshot,
} from '@/lib/replay-trace.server';
import { kbShape } from '@/lib/settings-shape';
import { changeTaskLayout, commitTransition } from '@/lib/task-repo.server';
import { analyzeTrajectoryInsights, type HistoricalTaskEvent } from '@/lib/trajectory-insights';
import {
  applyAction,
  initialTask,
  type ImageRef,
  type TaskState,
  type WorkflowStep,
} from '@/lib/workbench-engine';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const TASK_ID = '5b33a1b2-1111-4111-8111-111111111111';
const LEGACY_TASK_ID = '7c44d2e3-2222-4222-8222-222222222222';
const PB_ID = '9f3c8811-3333-4333-8333-333333333333';
const BACKUP_ID = 'a1b2c3d4-4444-4444-8444-444444444444';

const BIG_IMAGE_BASE64 = `data:image/png;base64,${'A'.repeat(102_400)}`;
const BIG_IMAGE: ImageRef = { name: '朋友圈配图.png', dataUrl: BIG_IMAGE_BASE64 };
const SMALL_IMAGE: ImageRef = {
  name: '小图标.png',
  dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
};

const makeStep = (id: string, o: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  title: `步骤-${id}`,
  detail: '按标准执行',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  output: '文档',
  ask: '',
  outputName: '',
  outputPath: '',
  skill: null,
  ...o,
});

function buildCompletedLegacyTask(): TaskState {
  let st = applyAction(initialTask('写一篇本周朋友圈复盘并发布'), {
    type: 'understood',
    payload: {
      goal: '产出一周复盘并完成发布准备',
      materials: ['品牌资料'],
      deliverables: ['选题提纲', '初稿正文', '最终发布'],
      question: null,
      questionWhy: '',
      options: [],
      basis: '依据自有 SOP',
      materialIds: [],
      steps: [
        makeStep('s1', { title: '梳理选题提纲', requiresConfirmation: true }),
        makeStep('s2', { title: '生成朋友圈正文', requiresConfirmation: false }),
        makeStep('s3', { title: '人工发布到朋友圈', kind: 'publish', requiresConfirmation: true }),
      ],
      playbookId: PB_ID,
      playbookVersion: 2,
      playbookTitle: '朋友圈日更 SOP',
      sopSource: 'own',
      engineLabel: 'Antigravity · Gemini 4 Neon',
    },
  });
  st = applyAction(st, { type: 'start' });
  st = applyAction(st, { type: 'tick' });
  st = applyAction(st, { type: 'claim', target: 's1' });
  st = applyAction(st, {
    type: 'output',
    payload: {
      stepId: 's1',
      title: '选题提纲',
      summary: '3个备选切入点',
      content: '',
      items: [{ title: '切入点A', body: '讲客户真实交付反馈' }],
      questions: [],
      engineLabel: 'Antigravity · Gemini 4 Neon',
    },
  });
  const d1 = st.decisions.find((d) => !d.resolved)!;
  st = applyAction(st, { type: 'resolve', id: d1.id, option: d1.options[0]!.id });
  st = applyAction(st, { type: 'tick' });
  st = applyAction(st, { type: 'claim', target: 's2' });
  st = applyAction(st, {
    type: 'output',
    payload: {
      stepId: 's2',
      title: '朋友圈正文',
      summary: '已生成大白话成稿',
      content: '',
      items: [{ title: '朋友圈主文案', body: '今天刚帮老客户把流程跑顺，少走很多弯路。' }],
      questions: [],
      engineLabel: 'Antigravity · Gemini 4 Neon',
    },
  });
  st = applyAction(st, { type: 'tick' }); // 进入 s3 (publish)
  st = applyAction(st, { type: 'tick' }); // 触发 publish decision
  const d3 = st.decisions.find((d) => !d.resolved)!;
  st = applyAction(st, { type: 'resolve', id: d3.id, option: d3.options[0]!.id });
  st = applyAction(st, { type: 'tick' }); // done
  return st;
}

function makeReplayTestDb(seed?: {
  tasks?: Record<string, unknown>[];
  results?: Record<string, unknown>[];
  playbooks?: Record<string, unknown>[];
  versions?: Record<string, unknown>[];
  materials?: Record<string, unknown>[];
  memories?: Record<string, unknown>[];
  backups?: Record<string, unknown>[];
  events?: Record<string, unknown>[];
  kb?: Record<string, unknown>;
  failEventsInsert?: boolean;
}) {
  const tasks = new Map<string, Record<string, unknown>>();
  for (const t of seed?.tasks ?? []) tasks.set(t['id'] as string, { ...t });
  const results = (seed?.results ?? []).map((r) => ({ ...r }));
  const playbooks = (seed?.playbooks ?? []).map((p) => ({ ...p }));
  const versions = (seed?.versions ?? []).map((v) => ({ ...v }));
  const materials = (seed?.materials ?? []).map((m) => ({ deleted_at: null, ...m }));
  const memories = (seed?.memories ?? []).map((m) => ({ ...m }));
  const backups = (seed?.backups ?? []).map((b) => ({ ...b }));
  const events = (seed?.events ?? []).map((e) => ({ ...e }));
  let kbRow: Record<string, unknown> = {
    owner_id: USER_ID,
    kb: seed?.kb ?? { folders: ['客户资料'], taskMeta: {}, replayLog: [] },
    updated_at: '2026-12-10T00:00:00.000Z',
  };

  const query = (table: string) => {
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: unknown = null;
    let wantSingle: 'single' | 'maybe' | null = null;
    let rangeFrom = 0;
    let lim: number | null = null;
    const eqs: Record<string, unknown> = {};
    const ins: Record<string, unknown[]> = {};
    const isNullCols: string[] = [];
    const notNullCols: string[] = [];
    const orders: { col: string; ascending: boolean }[] = [];

    const b: Record<string, unknown> = {
      select() { return b; },
      insert(v: unknown) { op = 'insert'; payload = v; return b; },
      update(v: unknown) { op = 'update'; payload = v; return b; },
      upsert(v: unknown) { op = 'upsert'; payload = v; return b; },
      delete() { op = 'delete'; return b; },
      eq(k: string, v: unknown) { eqs[k] = v; return b; },
      neq() { return b; },
      in(k: string, vals: unknown[]) { ins[k] = vals; return b; },
      is(k: string, v: null) { if (v === null) isNullCols.push(k); return b; },
      not(k: string, operator: string, v: unknown) {
        if (operator === 'is' && v === null) notNullCols.push(k);
        return b;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, ascending: opts?.ascending !== false });
        return b;
      },
      limit(n: number) { rangeFrom = 0; lim = n; return b; },
      range(from: number, to: number) { rangeFrom = from; lim = to - from + 1; return b; },
      single() { wantSingle = 'single'; return b; },
      maybeSingle() { wantSingle = 'maybe'; return b; },
      then(resolve: (v: unknown) => void) {
        const applyFiltersAndSort = (rows: Record<string, unknown>[]) => {
          let out = rows.filter((r) => {
            for (const [k, v] of Object.entries(eqs)) {
              if (r[k] !== v) return false;
            }
            for (const [k, vals] of Object.entries(ins)) {
              if (!vals.includes(r[k])) return false;
            }
            for (const k of isNullCols) {
              if (r[k] !== null && r[k] !== undefined) return false;
            }
            for (const k of notNullCols) {
              if (r[k] === null || r[k] === undefined) return false;
            }
            return true;
          });
          if (orders.length) {
            out = [...out].sort((a, c) => {
              for (const o of orders) {
                const av = a[o.col];
                const cv = c[o.col];
                if (av === cv) continue;
                const cmp =
                  typeof av === 'number' && typeof cv === 'number'
                    ? av - cv
                    : String(av ?? '').localeCompare(String(cv ?? ''));
                return o.ascending ? cmp : -cmp;
              }
              return 0;
            });
          }
          return out;
        };

        const ret = (rows: Record<string, unknown>[]) => {
          const sliced = lim !== null ? rows.slice(rangeFrom, rangeFrom + lim) : rows.slice(rangeFrom);
          if (wantSingle === 'single') {
            return resolve(
              sliced[0]
                ? { data: sliced[0], error: null, count: rows.length }
                : { data: null, error: { message: 'not found' }, count: null },
            );
          }
          if (wantSingle === 'maybe') {
            return resolve({ data: sliced[0] ?? null, error: null, count: rows.length });
          }
          return resolve({ data: sliced, error: null, count: rows.length });
        };

        if (table === 'workbench_settings') {
          if (op === 'upsert') {
            kbRow = { ...kbRow, ...(payload as Record<string, unknown>) };
            return resolve({ data: kbRow, error: null });
          }
          return resolve({ data: kbRow, error: null });
        }
        if (table === 'workbench_events') {
          if (op === 'insert') {
            if (seed?.failEventsInsert) {
              return resolve({ data: null, error: { message: 'simulated insert failure' } });
            }
            const p = payload as Record<string, unknown>;
            const row = {
              id: crypto.randomUUID(),
              created_at: new Date(Date.parse('2026-12-10T10:00:00.000Z') + events.length * 1000).toISOString(),
              ...p,
            };
            events.push(row);
            return ret([row]);
          }
          return ret(applyFiltersAndSort(events));
        }
        if (table === 'workbench_tasks') {
          if (op === 'update') {
            const patch = payload as Record<string, unknown>;
            const targetIds = ins['id'] ? new Set(ins['id']) : eqs['id'] ? new Set([eqs['id']]) : null;
            const updated: Record<string, unknown>[] = [];
            for (const [id, row] of tasks) {
              if (!targetIds || targetIds.has(id)) {
                const next = { ...row, ...patch };
                tasks.set(id, next);
                updated.push(next);
              }
            }
            return ret(updated);
          }
          return ret(applyFiltersAndSort([...tasks.values()]));
        }
        if (table === 'workbench_task_layout_backups') {
          if (op === 'insert') {
            const p = payload as Record<string, unknown>;
            const row = {
              id: BACKUP_ID,
              owner_id: USER_ID,
              reason: p['reason'] ?? '',
              snapshot: p['snapshot'],
              created_at: '2026-12-10T11:00:00.000Z',
            };
            backups.unshift(row);
            return ret([row]);
          }
          if (op === 'delete' && ins['id']) {
            const drop = new Set(ins['id']);
            for (let i = backups.length - 1; i >= 0; i -= 1) {
              if (drop.has(backups[i]!['id'])) backups.splice(i, 1);
            }
            return ret([]);
          }
          return ret(applyFiltersAndSort(backups));
        }
        if (table === 'workbench_playbooks') return ret(applyFiltersAndSort(playbooks));
        if (table === 'workbench_versions') return ret(applyFiltersAndSort(versions));
        if (table === 'workbench_materials') return ret(applyFiltersAndSort(materials));
        if (table === 'workbench_results') return ret(applyFiltersAndSort(results));
        if (table === 'workbench_memories') return ret(applyFiltersAndSort(memories));
        return ret([]);
      },
    };
    return b;
  };

  const db = {
    from: (table: string) => query(table),
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === 'apply_workbench_task') {
        const id = args['p_id'] as string;
        const row = tasks.get(id);
        if (!row) return { data: null, error: { message: '没找到这件事' } };
        if (row['revision'] !== args['p_revision']) {
          return { data: null, error: { message: 'revision conflict' } };
        }
        const nextRev = Number(row['revision']) + 1;
        tasks.set(id, {
          ...row,
          state: args['p_state'],
          revision: nextRev,
          updated_at: new Date(Date.parse('2026-12-10T10:00:00.000Z') + nextRev * 1000).toISOString(),
        });
        return { data: nextRev, error: null };
      }
      return { data: null, error: null };
    },
  };

  return {
    db: db as never,
    tasks,
    events,
    backups,
    getKb: () => kbShape.parse(kbRow['kb']),
  };
}

describe('replay-trace.ts 纯引擎：RFC 6902、逆向多步回放、大图去重与虚拟步骤', () => {
  it('RFC 6902 diffJson + applyJsonPatch 在嵌套对象、数组增删改/前插与特殊键（/ 和 ~）上无损往返且不修改原输入', () => {
    const from = {
      title: '旧标题',
      nested: { keep: true, dropMe: 42, 'a/b~c': 'v1' },
      list: [1, 2, 3, 4],
      activity: [
        { id: 'a-3', text: '第三条' },
        { id: 'a-2', text: '第二条' },
        { id: 'a-1', text: '第一条' },
      ],
      nullable: null as string | null,
    };
    const to = {
      title: '新标题',
      nested: { keep: true, added: 'ok', 'a/b~c': 'v2' },
      list: [1, 20, 4, 5, 6],
      activity: [
        { id: 'a-4', text: '第四条' },
        { id: 'a-3', text: '第三条' },
        { id: 'a-2', text: '第二条' },
        { id: 'a-1', text: '第一条' },
      ],
      nullable: 'now-string',
    };

    const fromCopy = structuredClone(from);
    const ops = diffJson(from, to);

    // activity 前插 1 条只应产生 1 条 add op，而不是重排 4 条
    const activityOps = ops.filter((op) => op.path.startsWith('/activity'));
    expect(activityOps).toHaveLength(1);
    expect(activityOps[0]).toEqual({
      op: 'add',
      path: '/activity/0',
      value: { id: 'a-4', text: '第四条' },
    });

    // 键名含 "/" 与 "~" 应严格按 RFC 6901 转义为 "~1" 与 "~0"
    expect(ops.some((op) => op.path === '/nested/a~1b~0c')).toBe(true);

    const patched = applyJsonPatch(from, ops);
    expect(patched).toEqual(to);
    // 原对象未被原地修改
    expect(from).toEqual(fromCopy);

    // 反向补丁也能精确还原回 from
    const reverseOps = diffJson(to, from);
    expect(applyJsonPatch(to, reverseOps)).toEqual(from);

    // 根节点类型切换（对象 -> 数组）
    const rootOps = diffJson({ x: 1 }, ['a', 'b']);
    expect(applyJsonPatch({ x: 1 }, rootOps)).toEqual(['a', 'b']);
  });

  it('多版本逆向补丁连续回放（rev 5 -> rev 2 -> rev 0）与原始 TaskState 逐字节一致', () => {
    const rev0 = initialTask('帮客户起草本周回访话术');
    const rev1 = applyAction(rev0, {
      type: 'understood',
      payload: {
        goal: '产出 2 条可发微信的客户回访话术',
        materials: ['老客户沟通记录'],
        deliverables: ['回访话术卡'],
        question: null,
        questionWhy: '',
        options: [],
        basis: '已对齐 SOP',
        materialIds: [],
        steps: [makeStep('s1', { title: '起草回访话术' }), makeStep('s2', { title: '人工复核发送', kind: 'contact' })],
        playbookId: PB_ID,
        playbookVersion: 1,
        playbookTitle: '客户回访 SOP',
        sopSource: 'own',
      },
    });
    const rev2 = applyAction(rev1, { type: 'start' });
    const rev3 = applyAction(rev2, { type: 'tick' });
    const rev4 = applyAction(rev3, { type: 'claim', target: 's1' });
    const rev5 = applyAction(rev4, {
      type: 'output',
      payload: {
        stepId: 's1',
        title: '回访话术初稿',
        summary: '2 条候选话术',
        content: '',
        items: [
          { title: '话术1', body: '王总最近忙不忙，上周的方案有需要微调的地方随时喊我。' },
          { title: '话术2', body: '把本周更新的一页摘要发您参考，不用着急回。' },
        ],
        questions: [],
        engineLabel: 'Antigravity · Gemini 4 Neon',
      },
    });

    const states = [rev0, rev1, rev2, rev3, rev4, rev5];
    const inversePatches: JsonPatchOp[][] = [];
    for (let i = 0; i < states.length - 1; i += 1) {
      const c = compactInversePatch(states[i]!, states[i + 1]!);
      expect(c.truncated).toBe(false);
      expect(c.bytes).toBeLessThan(4000);
      inversePatches.push(c.patch);
    }

    // rev 5 -> rev 2（依次应用 p4: 5->4, p3: 4->3, p2: 3->2）
    const backToRev2 = replayInversePatches(rev5, [inversePatches[4]!, inversePatches[3]!, inversePatches[2]!]);
    expect(JSON.stringify(backToRev2)).toBe(JSON.stringify(rev2));

    // rev 5 -> rev 0（依次应用 p4 -> p0）
    const backToRev0 = replayInversePatches(rev5, [...inversePatches].reverse());
    expect(JSON.stringify(backToRev0)).toBe(JSON.stringify(rev0));
  });

  it('base64 大图去重让 100KB 配图变更的补丁体积 < 2KB，水合后像素级还原，超限大删除触发安全截断', () => {
    const base = buildCompletedLegacyTask();
    const withBigImages: TaskState = {
      ...base,
      images: [BIG_IMAGE, SMALL_IMAGE],
      outputs: base.outputs.map((o, idx) =>
        idx === 0
          ? {
              ...o,
              items: o.items.map((it, j) => (j === 0 ? { ...it, images: [BIG_IMAGE] } : it)),
            }
          : o,
      ),
    };

    // 1. stripLargeImagesForPatch 把 >2048 字符的大图替换为 __imgRef 占位，小图保留原样
    const pool: Record<string, string> = {};
    const stripped = stripLargeImagesForPatch(withBigImages, pool);
    expect(Object.keys(pool)).toHaveLength(1);
    const firstImgUrl = stripped.images[0]?.dataUrl as unknown as { __imgRef: string; name: string };
    expect(typeof firstImgUrl.__imgRef).toBe('string');
    expect(firstImgUrl.name).toBe('朋友圈配图.png');
    expect(stripped.images[1]?.dataUrl).toBe(SMALL_IMAGE.dataUrl);

    // 2. 删除 100KB 配图时，逆向补丁（next -> prev）只存 __imgRef 引用，体积远小于 2KB
    const withoutBigImages: TaskState = {
      ...withBigImages,
      images: [SMALL_IMAGE],
      outputs: withBigImages.outputs.map((o, idx) =>
        idx === 0
          ? {
              ...o,
              items: o.items.map((it) => {
                const { images: _drop, ...rest } = it;
                return rest;
              }),
            }
          : o,
      ),
    };
    const compacted = compactInversePatch(withBigImages, withoutBigImages);
    expect(compacted.truncated).toBe(false);
    expect(compacted.bytes).toBeLessThan(2048);
    expect(JSON.stringify(compacted.patch)).not.toContain('AAAAAAAAAAAA');

    // 3. 结合图像对象池可精确水合还原 100KB 原图；缺失对象池时安全降级为合法透明 PNG
    const hydrated = replayInversePatches(withoutBigImages, [compacted.patch], collectImagePool(withBigImages));
    expect(hydrated.images[0]?.dataUrl).toBe(BIG_IMAGE_BASE64);
    expect(hydrated.outputs[0]?.items[0]?.images?.[0]?.dataUrl).toBe(BIG_IMAGE_BASE64);

    const hydratedMissing = hydrateImagesFromPool(stripped, {});
    expect(hydratedMissing.images[0]?.dataUrl).toBe(MISSING_IMAGE_DATA_URL);

    // 4. 体积门禁：删除 50KB 巨型正文时，compactInversePatch 自动截断并严格 <= maxBytes 且可安全应用
    const hugeState: TaskState = {
      ...base,
      outputs: base.outputs.map((o, i) =>
        i === 0 ? { ...o, content: '长正文'.repeat(12_000), items: [{ ...o.items[0]!, body: '超长正文'.repeat(10_000) }] } : o,
      ),
    };
    const hugeCleared: TaskState = { ...hugeState, outputs: [] };
    const guarded = compactInversePatch(hugeState, hugeCleared, 4096);
    expect(guarded.truncated).toBe(true);
    expect(guarded.bytes).toBeLessThanOrEqual(4096);
    expect(byteLengthUtf8(JSON.stringify(guarded.patch))).toBeLessThanOrEqual(4096);
    const applied = applyJsonPatch(hugeCleared, guarded.patch);
    expect(Array.isArray(applied.outputs)).toBe(true);
    expect(applied.outputs).toHaveLength(hugeState.outputs.length);
  });

  it('synthesizeVirtualTaskStepState 在零历史补丁的旧任务上精准重建 step 0、中间待确认步、无确认步、危险步与最终态', () => {
    const doneTask = buildCompletedLegacyTask();

    // step 0：对齐理解
    const s0 = synthesizeVirtualTaskStepState(doneTask, 0);
    expect(s0.status).toBe('confirming');
    expect(s0.understanding.ready).toBe(true);
    expect(s0.steps.every((s) => s.status === 'todo')).toBe(true);
    expect(s0.outputs).toEqual([]);
    expect(s0.decisions).toEqual([]);

    // step 1：第 1 步（requiresConfirmation: true）完成后停在等待确认
    const s1 = synthesizeVirtualTaskStepState(doneTask, 1);
    expect(s1.status).toBe('waiting');
    expect(s1.steps.map((s) => s.status)).toEqual(['doing', 'todo', 'todo']);
    expect(s1.outputs.map((o) => o.stepId)).toEqual(['s1']);
    const pending1 = s1.decisions.filter((d) => !d.resolved);
    expect(pending1).toHaveLength(1);
    expect(pending1[0]?.id).toBe('confirm-s1');

    // step 2：第 2 步（requiresConfirmation: false）无须人工确认，状态为 running，产出切片到 s1+s2
    const s2 = synthesizeVirtualTaskStepState(doneTask, 2);
    expect(s2.status).toBe('running');
    expect(s2.steps.map((s) => s.status)).toEqual(['done', 'done', 'todo']);
    expect(s2.outputs.map((o) => o.stepId)).toEqual(['s1', 's2']);
    expect(s2.decisions.every((d) => Boolean(d.resolved))).toBe(true);

    // step 3：第 3 步（kind: 'publish'）危险步强制停在 waiting 并合成/重开人工发布确认卡
    const s3 = synthesizeVirtualTaskStepState(doneTask, 3);
    expect(s3.status).toBe('waiting');
    expect(s3.steps.map((s) => s.status)).toEqual(['done', 'done', 'doing']);
    const pending3 = s3.decisions.filter((d) => !d.resolved);
    expect(pending3).toHaveLength(1);
    expect(pending3[0]?.id).toBe('confirm-s3');
    expect(pending3[0]?.kind).toBe('publish');

    // step 4（steps.length + 1）：最终完成态，与原任务完全一致
    const sFinal = synthesizeVirtualTaskStepState(doneTask, 4);
    expect(sFinal).toEqual(doneTask);
  });

  it('parseTraceCode & formatTraceCode 完整覆盖 5 类前缀（TR-T / TR-V / TR-L / TR-S / TR-K）与板块日志别名，拒绝非法输入', () => {
    const cT = formatTraceCode({ kind: 'task_rev', taskId: TASK_ID, revision: 14 });
    expect(cT).toBe('TR-T-5b33a1b2-r14');
    expect(parseTraceCode(cT)).toEqual({
      kind: 'task_rev',
      board: 'task',
      taskPrefix: '5b33a1b2',
      revision: 14,
      canonical: 'TR-T-5b33a1b2-r14',
    });
    expect(parseTraceCode('tr-t-5b33-r14')).toEqual({
      kind: 'task_rev',
      board: 'task',
      taskPrefix: '5b33',
      revision: 14,
      canonical: 'TR-T-5b33-r14',
    });

    const cV = formatTraceCode({ kind: 'task_virtual', taskId: TASK_ID, stepIndex: 2 });
    expect(cV).toBe('TR-V-5b33a1b2-s2');
    expect(parseTraceCode('TR-V-5b33-s2')).toEqual({
      kind: 'task_virtual',
      board: 'task',
      taskPrefix: '5b33',
      stepIndex: 2,
      canonical: 'TR-V-5b33-s2',
    });

    const cL = formatTraceCode({ kind: 'tasks_layout', backupId: BACKUP_ID });
    expect(cL).toBe('TR-L-a1b2c3d4');
    expect(parseTraceCode('TR-L-a1b2')).toEqual({
      kind: 'tasks_layout',
      board: 'tasks',
      backupPrefix: 'a1b2',
      canonical: 'TR-L-a1b2',
    });

    expect(formatTraceCode({ kind: 'tasks_log', seq: 3 })).toBe('TR-B-tasks-3');
    expect(parseTraceCode('TR-B-tasks-3')).toEqual({
      kind: 'tasks_log',
      board: 'tasks',
      seq: 3,
      canonical: 'TR-B-tasks-3',
    });

    const cS = formatTraceCode({ kind: 'sop_version', playbookId: PB_ID, version: 2 });
    expect(cS).toBe('TR-S-9f3c8811-v2');
    expect(parseTraceCode('TR-S-9f3c-v2')).toEqual({
      kind: 'sop_version',
      board: 'playbooks',
      playbookPrefix: '9f3c',
      version: 2,
      canonical: 'TR-S-9f3c-v2',
    });

    const cK = formatTraceCode({ kind: 'kb_checkpoint', seq: 12 });
    expect(cK).toBe('TR-K-12');
    expect(parseTraceCode(cK)).toEqual({
      kind: 'kb_checkpoint',
      board: 'materials',
      seq: 12,
      canonical: 'TR-K-12',
    });

    expect(formatTraceCode({ kind: 'kb_log', seq: 7 })).toBe('TR-B-materials-7');
    expect(parseTraceCode('TR-B-materials-7')).toEqual({
      kind: 'kb_log',
      board: 'materials',
      seq: 7,
      canonical: 'TR-B-materials-7',
    });

    // 非法输入全部返回 null
    for (const bad of ['', '   ', 'TR-X-1234', 'TR-T-5b33-r-1', 'TR-S-9f3c-v0', 'TR-K-0', 'random-text']) {
      expect(parseTraceCode(bad)).toBeNull();
    }
  });
});

describe('replay-trace.server.ts 四板块端到端回放 + task-repo 埋点 + trajectory-insights 过滤', () => {
  it('commitTransition 与 changeTaskLayout 自动写入轻量补丁，四板块短追溯码（TR-T/TR-V/TR-L/TR-S/TR-K）全部 <5ms 精准还原', async () => {
    const startState = initialTask('给新客户发产品介绍');
    const legacyDone = buildCompletedLegacyTask();

    const matEarlyId = '11111111-aaaa-4aaa-8aaa-111111111111';
    const matDeletedLaterId = '22222222-bbbb-4bbb-8bbb-222222222222';
    const matCreatedLaterId = '33333333-cccc-4ccc-8ccc-333333333333';

    const mock = makeReplayTestDb({
      tasks: [
        {
          id: TASK_ID,
          owner_id: USER_ID,
          title: '给新客户发产品介绍',
          project: '老项目',
          priority: 'medium',
          horizon: 'short',
          revision: 1,
          state: startState,
          created_at: '2026-12-10T09:00:00.000Z',
          updated_at: '2026-12-10T09:00:00.000Z',
        },
        {
          id: LEGACY_TASK_ID,
          owner_id: USER_ID,
          title: '历史已完成任务',
          project: '内容',
          priority: 'high',
          horizon: 'short',
          revision: 8,
          state: legacyDone,
          created_at: '2026-12-08T09:00:00.000Z',
          updated_at: '2026-12-08T10:00:00.000Z',
        },
      ],
      playbooks: [
        {
          id: PB_ID,
          owner_id: USER_ID,
          title: '朋友圈日更 SOP',
          purpose: '每日私域更新',
          status: 'fixed',
          current_version: 2,
          revision: 2,
          created_at: '2026-12-01T08:00:00.000Z',
        },
      ],
      versions: [
        {
          id: 'v-1',
          owner_id: USER_ID,
          playbook_id: PB_ID,
          version: 1,
          steps: [makeStep('s1', { title: '初版步骤' })],
          change_note: '初版创建',
          created_at: '2026-12-01T08:00:00.000Z',
        },
        {
          id: 'v-2',
          owner_id: USER_ID,
          playbook_id: PB_ID,
          version: 2,
          steps: [makeStep('s1', { title: '初版步骤' }), makeStep('s2', { title: '新增复核步骤' })],
          change_note: '补齐复核步骤',
          created_at: '2026-12-05T08:00:00.000Z',
        },
      ],
      materials: [
        {
          id: matEarlyId,
          owner_id: USER_ID,
          kind: 'knowledge',
          category: '产品说明',
          title: '产品核心卖点.md',
          content: '核心卖点正文',
          alias: '',
          real_name: '',
          source: 'manual',
          path: '产品说明/产品核心卖点.md',
          proposed_category: null,
          task_id: null,
          created_at: '2026-12-01T10:00:00.000Z',
          updated_at: '2026-12-01T10:00:00.000Z',
          deleted_at: null,
        },
        {
          id: matDeletedLaterId,
          owner_id: USER_ID,
          kind: 'knowledge',
          category: '客户案例',
          title: '后来删掉的旧案例.md',
          content: '旧案例正文',
          alias: '',
          real_name: '',
          source: 'manual',
          path: '客户案例/后来删掉的旧案例.md',
          proposed_category: null,
          task_id: null,
          created_at: '2026-12-01T10:00:10.000Z',
          updated_at: '2026-12-01T10:00:10.000Z',
          deleted_at: '2026-12-09T10:00:00.000Z',
        },
        {
          id: matCreatedLaterId,
          owner_id: USER_ID,
          kind: 'knowledge',
          category: '客户案例',
          title: '很晚才加的新资料.md',
          content: '新资料正文',
          alias: '',
          real_name: '',
          source: 'manual',
          path: '客户案例/很晚才加的新资料.md',
          proposed_category: null,
          task_id: null,
          created_at: '2026-12-10T08:00:00.000Z',
          updated_at: '2026-12-10T08:00:00.000Z',
          deleted_at: null,
        },
      ],
      kb: {
        folders: ['产品说明', '客户案例'],
        taskMeta: {
          [TASK_ID]: { dueDate: '2026-12-12', workflowStatus: 'todo' },
        },
        replayLog: [],
      },
    });

    // 通过真实 TaskRepo commitTransition 连续推进 3 次（含 100KB 配图），自动写入 workbench_events trace_patch
    const c1 = await commitTransition(
      mock.db,
      USER_ID,
      TASK_ID,
      1,
      (s) =>
        applyAction(s, {
          type: 'understood',
          payload: {
            goal: '给新客户发自我介绍',
            materials: [],
            deliverables: ['介绍文案'],
            question: null,
            questionWhy: '',
            options: [],
            basis: '匹配 SOP',
            materialIds: [],
            steps: [makeStep('s1', { title: '起草介绍文案' })],
            playbookId: PB_ID,
            playbookVersion: 2,
            playbookTitle: '朋友圈日更 SOP',
            sopSource: 'own',
          },
        }),
      { action: 'understood' },
    );
    const c2 = await commitTransition(
      mock.db,
      USER_ID,
      TASK_ID,
      c1.revision,
      (s) => applyAction(s, { type: 'start', images: [BIG_IMAGE] }),
      { action: 'start' },
    );
    const c3 = await commitTransition(
      mock.db,
      USER_ID,
      TASK_ID,
      c2.revision,
      (s) => applyAction(s, { type: 'tick' }),
      { action: 'tick' },
    );
    expect(c3.revision).toBe(4);
    expect(mock.events.filter((e) => e['action'] === TRACE_PATCH_ACTION)).toHaveLength(3);

    // 1. 回放 TR-T-5b33-r2（r2 是 understood 后的 confirming 态，r3 是含 100KB 大图的 running 态）
    const snapT2 = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-T-5b33-r2');
    expect(snapT2).not.toBeNull();
    expect(snapT2!.board).toBe('task');
    expect(snapT2!.exact).toBe(true);
    expect(snapT2!.workspace.activeTaskId).toBe(TASK_ID);
    const restoredT2 = snapT2!.workspace.tasks.find((t) => t['id'] === TASK_ID)!;
    expect((restoredT2['state'] as TaskState).status).toBe('confirming');
    expect((restoredT2['state'] as TaskState).understanding.ready).toBe(true);
    expect(snapT2!.timeline.length).toBeGreaterThanOrEqual(4);

    // 回放 TR-T-5b33-r3 时 100KB 大图应从当前任务对象池完整水合
    const snapT3 = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-T-5b33-r3');
    expect(snapT3?.exact).toBe(true);
    const restoredT3 = snapT3!.workspace.tasks.find((t) => t['id'] === TASK_ID)!;
    expect((restoredT3['state'] as TaskState).images[0]?.dataUrl).toBe(BIG_IMAGE_BASE64);

    // 2. 回放 TR-V-7c44-s1（无任何 trace_patch 的旧任务虚拟步骤边界）
    const snapV1 = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-V-7c44-s1');
    expect(snapV1).not.toBeNull();
    expect(snapV1!.board).toBe('task');
    expect(snapV1!.workspace.activeTaskId).toBe(LEGACY_TASK_ID);
    const restoredV1 = snapV1!.workspace.tasks.find((t) => t['id'] === LEGACY_TASK_ID)!;
    expect((restoredV1['state'] as TaskState).status).toBe('waiting');
    expect((restoredV1['state'] as TaskState).outputs.map((o) => o.stepId)).toEqual(['s1']);
    expect(snapV1!.timeline).toHaveLength(5); // 对齐理解 + 3步 + 最终完成态

    // 3. 任务清单改布局 -> 自动存备份并写 replayLog -> 通过 TR-L-a1b2 精准回放到改之前
    const layoutRes = await changeTaskLayout(
      mock.db,
      USER_ID,
      [{ id: TASK_ID, project: '新项目', priority: 'high', dueDate: '2026-12-20', workflowStatus: 'in_progress' }],
      { reason: '周排期重排' },
    );
    expect(layoutRes.backupId).toBe(BACKUP_ID);
    expect(mock.getKb().replayLog.some((e) => e.code === 'TR-L-a1b2c3d4')).toBe(true);

    const snapL = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-L-a1b2');
    expect(snapL).not.toBeNull();
    expect(snapL!.board).toBe('tasks');
    expect(snapL!.exact).toBe(true);
    const restoredLayoutTask = snapL!.workspace.tasks.find((t) => t['id'] === TASK_ID)!;
    expect(restoredLayoutTask['project']).toBe('老项目');
    expect(restoredLayoutTask['priority']).toBe('medium');
    expect((snapL!.workspace.taskMeta[TASK_ID] as Record<string, unknown>)['dueDate']).toBe('2026-12-12');
    expect((snapL!.workspace.taskMeta[TASK_ID] as Record<string, unknown>)['workflowStatus']).toBe('todo');

    // 4. 业务 SOP 版本回放 TR-S-9f3c-v1：current_version 回到 1，versions 过滤掉 v2，highlightPlaybookId 命中
    const snapS1 = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-S-9f3c-v1');
    expect(snapS1).not.toBeNull();
    expect(snapS1!.board).toBe('playbooks');
    expect(snapS1!.exact).toBe(true);
    expect(snapS1!.workspace.highlightPlaybookId).toBe(PB_ID);
    const rewoundPb = snapS1!.workspace.playbooks.find((p) => p['id'] === PB_ID)!;
    expect(rewoundPb['current_version']).toBe(1);
    const pbVersions = snapS1!.workspace.versions.filter((v) => v['playbook_id'] === PB_ID);
    expect(pbVersions.map((v) => v['version'])).toEqual([1]);
    expect(snapS1!.timeline.map((n) => n.code)).toEqual(['TR-S-9f3c8811-v1', 'TR-S-9f3c8811-v2']);

    // 5. 知识库 Day-1 时间点回放 TR-K-1（2026-12-01 首批入库时刻）：
    //    - 应包含 matEarlyId 与当时还未删的 matDeletedLaterId（deleted_at 恢复为 null）；
    //    - 应剔除 2026-12-10 才新建的 matCreatedLaterId。
    const kbCheckpoints = buildKbCheckpoints([
      { id: matEarlyId, title: '产品核心卖点.md', category: '产品说明', created_at: '2026-12-01T10:00:00.000Z' },
      { id: matDeletedLaterId, title: '后来删掉的旧案例.md', category: '客户案例', created_at: '2026-12-01T10:00:10.000Z', deleted_at: '2026-12-09T10:00:00.000Z' },
      { id: matCreatedLaterId, title: '很晚才加的新资料.md', category: '客户案例', created_at: '2026-12-10T08:00:00.000Z' },
    ]);
    expect(kbCheckpoints[0]?.code).toBe('TR-K-1');

    const snapK1 = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-K-1');
    expect(snapK1).not.toBeNull();
    expect(snapK1!.board).toBe('materials');
    const matIdsAtK1 = snapK1!.workspace.materials.map((m) => m['id']);
    expect(matIdsAtK1).toContain(matEarlyId);
    expect(matIdsAtK1).toContain(matDeletedLaterId);
    expect(matIdsAtK1).not.toContain(matCreatedLaterId);
    const revivedMat = snapK1!.workspace.materials.find((m) => m['id'] === matDeletedLaterId)!;
    expect(revivedMat['deleted_at']).toBeNull();

    // 5b. kb.replayLog 分类变更日志回放 TR-B-materials-1
    const kbLog = await recordBoardTracePatch(mock.db, USER_ID, {
      board: 'materials',
      action: 'recategorize',
      summary: '移动资料分类前快照',
      targetId: matEarlyId,
      meta: { prevCategory: '未分类' },
    });
    expect(kbLog?.code).toBe('TR-B-materials-1');
    const snapKbLog = await resolveReplaySnapshot(mock.db, USER_ID, 'TR-B-materials-1');
    expect(snapKbLog?.exact).toBe(true);
    const restoredCatMat = snapKbLog!.workspace.materials.find((m) => m['id'] === matEarlyId)!;
    expect(restoredCatMat['category']).toBe('未分类');

    // 6. listReplayEntries 聚合四板块 + listTaskReplayTimeline 返回双轨时间线
    const allEntries = await listReplayEntries(mock.db, USER_ID, { board: 'all', limit: 100 });
    const boards = new Set(allEntries.map((e) => e.board));
    expect(boards.has('task')).toBe(true);
    expect(boards.has('tasks')).toBe(true);
    expect(boards.has('playbooks')).toBe(true);
    expect(boards.has('materials')).toBe(true);

    const tl = await listTaskReplayTimeline(mock.db, USER_ID, TASK_ID);
    expect(tl).not.toBeNull();
    expect(tl!.exactNodes.length).toBeGreaterThanOrEqual(4);
    expect(tl!.virtualNodes.length).toBeGreaterThanOrEqual(2);
  });

  it('recordTaskTracePatch 写入失败时静默降级绝不抛错', async () => {
    const failingMock = makeReplayTestDb({ failEventsInsert: true });
    const s0 = initialTask('测试容错');
    const s1 = { ...s0, answer: '补充回答' };
    const res = await recordTaskTracePatch(failingMock.db, USER_ID, {
      taskId: TASK_ID,
      prevRevision: 1,
      nextRevision: 2,
      action: 'answer',
      prevState: s0,
      nextState: s1,
    });
    expect(res.recorded).toBe(false);
    expect(res.code).toBeNull();
  });

  it('trajectory-insights.ts 严格过滤 action/kind === trace_patch，绝不污染 UX 漏斗与样本计数', () => {
    const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
    const baseEvents: HistoricalTaskEvent[] = [
      { task_id: 't1', kind: 'start', created_at: '2026-12-10T09:00:00.000Z' },
      { task_id: 't1', kind: 'output', payload: { stepId: 's1' }, created_at: '2026-12-10T09:01:00.000Z' },
      { task_id: 't1', kind: 'resolve', payload: { stepId: 's1' }, created_at: '2026-12-10T09:02:00.000Z' },
      { task_id: 't1', kind: 'done', created_at: '2026-12-10T09:03:00.000Z' },
    ];
    const withTraceNoise: HistoricalTaskEvent[] = [
      ...baseEvents,
      { task_id: 't1', kind: TRACE_PATCH_ACTION, created_at: '2026-12-10T09:01:30.000Z' },
      { task_id: 't1', kind: '', action: TRACE_PATCH_ACTION, created_at: '2026-12-10T09:02:30.000Z' },
      // 仅含 trace_patch 的任务绝不能拉高 totalTasksObserved
      { task_id: 't-only-trace', kind: TRACE_PATCH_ACTION, action: TRACE_PATCH_ACTION, created_at: '2026-12-10T09:05:00.000Z' },
    ];

    const cleanReport = analyzeTrajectoryInsights({ taskEvents: baseEvents, windowDays: 14, nowMs });
    const noisyReport = analyzeTrajectoryInsights({ taskEvents: withTraceNoise, windowDays: 14, nowMs });

    expect(noisyReport.sampleCounts.taskEvents).toBe(cleanReport.sampleCounts.taskEvents);
    expect(noisyReport.sampleCounts.taskEvents).toBe(4);
    expect(noisyReport.uxFunnel).toEqual(cleanReport.uxFunnel);
    expect(noisyReport.uxFunnel.totalTasksObserved).toBe(1);
    expect(noisyReport.uxFunnel.completedTasks).toBe(1);
    expect(noisyReport.uxFunnel.firstPassRate).toBe(1);
  });
});
