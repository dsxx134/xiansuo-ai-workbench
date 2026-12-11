// 事件溯源与四板块历史快照服务端引擎（零数据库改表）：
// - 写路径：recordTaskTracePatch 写入 workbench_events（action = 'trace_patch'）；recordBoardTracePatch 写入 kb.replayLog；
// - 读路径：listReplayEntries 聚合四板块近期索引码；listTaskReplayTimeline 返回单任务精确 + 虚拟双轨时间线；
// - 重建路径：resolveReplaySnapshot 按短追溯码在 <5ms 级重建任务/清单/SOP/知识库任一历史时刻的完整工作台视图数据；
// - 严格只使用 selfhost-db.server.ts 已支持的查询原语，兼容云端 Supabase、本机 PGlite 与自托管 PostgreSQL。
import { z } from 'zod';
import type { WorkbenchDb } from './caller.server';
import { mutateKb, readKb } from './kb-settings.server';
import {
  buildKbCheckpoints,
  byteLengthUtf8,
  collectImagePool,
  compactInversePatch,
  describeTaskTransition,
  formatTraceCode,
  hydrateImagesFromPool,
  matchesIdPrefix,
  parseTraceCode,
  parseTracePatchDetail,
  shortId8,
  stripLargeImagesForPatch,
  synthesizeVirtualTaskStepState,
  applyJsonPatch,
  TRACE_PATCH_ACTION,
  type ReplayBoard,
  type ReplaySnapshotBundle,
  type ReplayTimelineNode,
  type ReplayTraceItem,
  type TracePatchEventDetail,
} from './replay-trace';
import { listMaterialsForWorkspaceSelfhost, selfDbUserId } from './selfhost-db.server';
import { kbShape, REPLAY_LOG_LIMIT, type KbSettings, type ReplayLogEntry } from './settings-shape';
import { layoutSchema } from './task-tree';
import { upgradeState, type TaskState } from './workbench-engine';

export type Db = WorkbenchDb;

const MATERIAL_COLUMNS =
  'id,owner_id,kind,category,title,content,alias,real_name,source,path,proposed_category,task_id,created_at,updated_at,deleted_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BOARD_META_BYTES = 2048;

interface TaskRowLike {
  id: string;
  owner_id?: string;
  title: string;
  project: string;
  priority: string;
  horizon: string;
  revision: number;
  state: unknown;
  created_at: string;
  updated_at: string;
}

interface MaterialRowLike {
  id: string;
  owner_id?: string;
  kind: string;
  category: string;
  title: string;
  content: string;
  alias: string;
  real_name: string;
  source: string;
  path: string;
  proposed_category: string | null;
  task_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface PlaybookRowLike {
  id: string;
  owner_id?: string;
  title: string;
  purpose: string;
  status: string;
  current_version: number;
  revision: number;
  created_at: string;
}

interface VersionRowLike {
  id: string;
  owner_id?: string;
  playbook_id: string;
  version: number;
  steps: unknown;
  change_note: string;
  created_at: string;
}

interface BackupRowLike {
  id: string;
  owner_id?: string;
  reason: string;
  snapshot: unknown;
  created_at: string;
}

interface TraceEventRowLike {
  id?: string;
  task_id: string;
  action: string;
  detail: string;
  created_at: string;
}

interface ParsedTaskTraceEvent {
  taskId: string;
  createdAt: string;
  detail: TracePatchEventDetail;
}

function stripHeavyTaskStateForList(rawState: unknown): TaskState {
  if (rawState && typeof rawState === 'object') {
    const obj = { ...(rawState as Record<string, unknown>) };
    obj['images'] = [];
    delete obj['keptImages'];
    if (Array.isArray(obj['outputs'])) {
      obj['outputs'] = obj['outputs'].map((out) => {
        if (!out || typeof out !== 'object') return out;
        const o = { ...(out as Record<string, unknown>) };
        if (Array.isArray(o['items'])) {
          o['items'] = o['items'].map((it) => {
            if (!it || typeof it !== 'object') return it;
            const item = { ...(it as Record<string, unknown>) };
            delete item['images'];
            return item;
          });
        }
        return o;
      });
    }
    return upgradeState(obj);
  }
  return upgradeState(rawState);
}

function sanitizeBoardMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  try {
    const cloned = JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
    if (byteLengthUtf8(JSON.stringify(cloned)) <= MAX_BOARD_META_BYTES) {
      return cloned;
    }
    const slim: Record<string, unknown> = {};
    let budget = 2;
    for (const [k, v] of Object.entries(cloned)) {
      const piece = byteLengthUtf8(JSON.stringify({ [k]: v }));
      if (budget + piece > MAX_BOARD_META_BYTES) continue;
      slim[k] = v;
      budget += piece;
    }
    return Object.keys(slim).length ? slim : { truncated: true };
  } catch {
    return undefined;
  }
}

async function loadAllMaterialsPreview(db: Db, limitActive = 500, limitTrashed = 200): Promise<MaterialRowLike[]> {
  const selfUid = selfDbUserId(db);
  let activeRows: MaterialRowLike[] = [];
  let trashedRows: MaterialRowLike[] = [];

  if (selfUid) {
    try {
      const [a, t] = await Promise.all([
        listMaterialsForWorkspaceSelfhost(selfUid, false, limitActive),
        listMaterialsForWorkspaceSelfhost(selfUid, true, limitTrashed),
      ]);
      activeRows = a as unknown as MaterialRowLike[];
      trashedRows = t as unknown as MaterialRowLike[];
    } catch {
      return [];
    }
  } else {
    const [activeRes, trashedRes] = await Promise.all([
      db
        .from('workbench_materials')
        .select(MATERIAL_COLUMNS)
        .is('deleted_at' as never, null)
        .order('created_at', { ascending: true })
        .limit(limitActive),
      db
        .from('workbench_materials')
        .select(MATERIAL_COLUMNS)
        .not('deleted_at' as never, 'is', null)
        .order('deleted_at' as never, { ascending: false })
        .limit(limitTrashed),
    ]);
    activeRows = ((activeRes.data ?? []) as unknown as MaterialRowLike[]);
    trashedRows = ((trashedRes.data ?? []) as unknown as MaterialRowLike[]);
  }

  const byId = new Map<string, MaterialRowLike>();
  for (const row of [...activeRows, ...trashedRows]) {
    if (!row?.id || byId.has(row.id)) continue;
    const content =
      row.kind === 'knowledge' && typeof row.content === 'string' && row.content.length > 240
        ? row.content.slice(0, 240)
        : row.content ?? '';
    byId.set(row.id, { ...row, content });
  }
  return [...byId.values()];
}

function toJsonRow<T>(row: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(row)) as Record<string, unknown>;
}

// ── 1. 写路径：任务逆向补丁 & 板块变更日志（均 best-effort，永不抛异常）───────

export interface RecordTaskTracePatchInput {
  taskId: string;
  prevRevision: number;
  nextRevision: number;
  action: string;
  prevState: TaskState;
  nextState: TaskState;
  stepTitle?: string | undefined;
  engineLabel?: string | undefined;
}

export async function recordTaskTracePatch(
  db: Db,
  userId: string,
  input: RecordTaskTracePatchInput,
): Promise<{ recorded: boolean; code: string | null; bytes: number }> {
  try {
    if (!input.taskId || input.action === TRACE_PATCH_ACTION || input.prevState === input.nextState) {
      return { recorded: false, code: null, bytes: 0 };
    }
    const compacted = compactInversePatch(input.prevState, input.nextState);
    if (!compacted.patch.length) {
      return { recorded: false, code: null, bytes: 0 };
    }
    const inferred = describeTaskTransition(input.action, input.prevState, input.nextState);
    const stepTitle = input.stepTitle?.trim() || inferred.stepTitle;
    const engineLabel = input.engineLabel?.trim() || inferred.engineLabel;
    const code = formatTraceCode({
      kind: 'task_rev',
      taskId: input.taskId,
      revision: input.prevRevision,
    });

    const detail: TracePatchEventDetail = {
      v: 1,
      code,
      rev: input.prevRevision,
      nextRev: input.nextRevision,
      action: input.action,
      ...(stepTitle ? { stepTitle } : {}),
      ...(engineLabel ? { engineLabel } : {}),
      summary: inferred.summary,
      ...(compacted.truncated ? { truncated: true } : {}),
      bytes: compacted.bytes,
      patch: compacted.patch,
    };

    const res = await db.from('workbench_events').insert({
      owner_id: userId,
      task_id: input.taskId,
      action: TRACE_PATCH_ACTION,
      detail: JSON.stringify(detail),
    });
    if (res.error) return { recorded: false, code: null, bytes: 0 };
    return { recorded: true, code, bytes: compacted.bytes };
  } catch {
    return { recorded: false, code: null, bytes: 0 };
  }
}

export interface RecordBoardTracePatchInput {
  board: 'tasks' | 'playbooks' | 'materials';
  action: string;
  summary: string;
  targetId?: string | undefined;
  code?: string | undefined;
  meta?: Record<string, unknown> | undefined;
}

function nextBoardLogSeq(existing: readonly ReplayLogEntry[], board: 'tasks' | 'playbooks' | 'materials'): number {
  let maxSeq = 0;
  for (const item of existing) {
    if (item.board !== board) continue;
    const parsed = parseTraceCode(item.code);
    if (parsed && (parsed.kind === 'tasks_log' || parsed.kind === 'kb_log')) {
      if (parsed.seq > maxSeq) maxSeq = parsed.seq;
    } else if (parsed && parsed.kind === 'sop_version') {
      if (parsed.version > maxSeq) maxSeq = parsed.version;
    }
  }
  return maxSeq + 1;
}

export async function recordBoardTracePatch(
  db: Db,
  userId: string,
  input: RecordBoardTracePatchInput,
): Promise<ReplayLogEntry | null> {
  try {
    const cleanMeta = sanitizeBoardMeta(input.meta);
    return await mutateKb(
      db,
      userId,
      (kb) => {
        const seq = nextBoardLogSeq(kb.replayLog, input.board);
        const generatedCode =
          input.code?.trim() ||
          (input.board === 'tasks'
            ? formatTraceCode({ kind: 'tasks_log', seq })
            : input.board === 'materials'
              ? formatTraceCode({ kind: 'kb_log', seq })
              : formatTraceCode({
                  kind: 'sop_version',
                  playbookId: input.targetId || 'playbook',
                  version:
                    typeof cleanMeta?.['version'] === 'number' && cleanMeta['version'] >= 1
                      ? Math.floor(cleanMeta['version'])
                      : seq,
                }));

        const entry: ReplayLogEntry = {
          code: generatedCode.slice(0, 60),
          board: input.board,
          action: input.action.trim().slice(0, 60),
          summary: input.summary.trim().slice(0, 200),
          targetId: (input.targetId ?? '').trim().slice(0, 80),
          at: new Date().toISOString(),
          ...(cleanMeta ? { meta: cleanMeta } : {}),
        };

        const deduped = kb.replayLog.filter((item) => item.code !== entry.code);
        const nextLog = [entry, ...deduped].slice(0, REPLAY_LOG_LIMIT);
        return {
          patch: { replayLog: nextLog },
          result: entry,
          touchUpdatedAt: false,
        };
      },
      { errorMessage: '记录板块历史回放日志失败' },
    );
  } catch {
    return null;
  }
}

// ── 2. 读路径：聚合四板块索引码 & 单任务双轨时间线 ───────────────────────────

export interface ListReplayEntriesOptions {
  board?: ReplayBoard | 'all' | undefined;
  taskId?: string | undefined;
  limit?: number | undefined;
}

function buildVirtualItemsForTask(
  task: TaskRowLike,
  state: TaskState,
  opts?: { full?: boolean },
): ReplayTraceItem[] {
  const items: ReplayTraceItem[] = [];
  const totalSteps = state.steps.length;
  const full = !!opts?.full;

  const pushNode = (stepIndex: number, stepTitle: string, action: string, summary: string, exact = false) => {
    items.push({
      code: formatTraceCode({ kind: 'task_virtual', taskId: task.id, stepIndex }),
      board: 'task',
      title: task.title || `任务 ${shortId8(task.id)}`,
      summary,
      action,
      stepTitle,
      at: task.updated_at,
      targetId: task.id,
      exact,
    });
  };

  pushNode(0, '对齐理解', 'confirming', '步骤 0：需求理解对齐与确认页', false);

  if (totalSteps > 0) {
    const doneOrOutIndices: number[] = [];
    for (let i = 0; i < totalSteps; i += 1) {
      const s = state.steps[i]!;
      const reached =
        full ||
        s.status === 'done' ||
        s.status === 'doing' ||
        state.outputs.some((o) => o.stepId === s.id);
      if (reached) doneOrOutIndices.push(i);
    }
    const indicesToEmit = full ? doneOrOutIndices : doneOrOutIndices.slice(-3);
    for (const i of indicesToEmit) {
      const s = state.steps[i]!;
      pushNode(
        i + 1,
        s.title,
        s.requiresConfirmation ? 'waiting' : 'step',
        `步骤 ${i + 1}：${s.title}${s.requiresConfirmation ? '（等待确认）' : ''}`,
        false,
      );
    }
    if (full || state.status === 'done') {
      pushNode(
        totalSteps + 1,
        state.status === 'done' ? '最终完成态' : '当前最新态',
        state.status,
        state.status === 'done' ? '全部步骤完成最终态' : '当前最新执行状态',
        true,
      );
    }
  }

  return items;
}

export async function listReplayEntries(
  db: Db,
  _userId: string,
  opts?: ListReplayEntriesOptions,
): Promise<ReplayTraceItem[]> {
  const board = opts?.board ?? 'all';
  const taskId = opts?.taskId?.trim() || undefined;
  const limit = Math.min(Math.max(opts?.limit ?? 60, 1), 200);

  const wantTask = board === 'all' || board === 'task';
  const wantTasks = !taskId && (board === 'all' || board === 'tasks');
  const wantPlaybooks = !taskId && (board === 'all' || board === 'playbooks');
  const wantMaterials = !taskId && (board === 'all' || board === 'materials');

  const [kb, taskRowsRes, traceEventsRes, backupsRes, playbooksRes, versionsRes, allMaterials] = await Promise.all([
    wantTasks || wantMaterials ? readKb(db).catch((): KbSettings | null => null) : Promise.resolve(null),
    wantTask
      ? taskId
        ? db.from('workbench_tasks').select('id,title,revision,state,created_at,updated_at').eq('id', taskId).limit(1)
        : db.from('workbench_tasks').select('id,title,revision,state,created_at,updated_at').order('updated_at', { ascending: false }).limit(20)
      : Promise.resolve({ data: [] as TaskRowLike[], error: null }),
    wantTask
      ? taskId
        ? db
            .from('workbench_events')
            .select('id,task_id,action,detail,created_at')
            .eq('task_id', taskId)
            .eq('action', TRACE_PATCH_ACTION)
            .order('created_at', { ascending: false })
            .limit(200)
        : db
            .from('workbench_events')
            .select('id,task_id,action,detail,created_at')
            .eq('action', TRACE_PATCH_ACTION)
            .order('created_at', { ascending: false })
            .limit(150)
      : Promise.resolve({ data: [] as TraceEventRowLike[], error: null }),
    wantTasks
      ? db.from('workbench_task_layout_backups').select('id,reason,created_at').order('created_at', { ascending: false }).limit(30)
      : Promise.resolve({ data: [] as BackupRowLike[], error: null }),
    wantPlaybooks
      ? db.from('workbench_playbooks').select('id,title,status,current_version,created_at').order('created_at', { ascending: false }).limit(100)
      : Promise.resolve({ data: [] as PlaybookRowLike[], error: null }),
    wantPlaybooks
      ? db.from('workbench_versions').select('id,playbook_id,version,change_note,created_at').order('created_at', { ascending: false }).limit(120)
      : Promise.resolve({ data: [] as VersionRowLike[], error: null }),
    wantMaterials ? loadAllMaterialsPreview(db, 500, 200) : Promise.resolve([] as MaterialRowLike[]),
  ]);

  const entries: ReplayTraceItem[] = [];
  const seenCodes = new Set<string>();
  const pushUnique = (item: ReplayTraceItem) => {
    const key = item.code.toLowerCase();
    if (seenCodes.has(key)) return;
    seenCodes.add(key);
    entries.push(item);
  };

  // 1. Task 板块：精确逆向补丁索引 + 虚拟步骤边界检查点
  if (wantTask) {
    const taskRows = ((taskRowsRes.data ?? []) as unknown as TaskRowLike[]);
    const taskById = new Map(taskRows.map((t) => [t.id, t]));
    const evRows = ((traceEventsRes.data ?? []) as unknown as TraceEventRowLike[]);

    const tasksWithExact = new Set<string>();
    for (const ev of evRows) {
      const detail = parseTracePatchDetail(ev.detail);
      if (!detail) continue;
      tasksWithExact.add(ev.task_id);
      const t = taskById.get(ev.task_id);
      pushUnique({
        code: detail.code,
        board: 'task',
        title: t?.title || `任务 ${shortId8(ev.task_id)}`,
        summary: detail.summary || `修订 r${detail.rev} → r${detail.nextRev}`,
        action: detail.action,
        ...(detail.stepTitle ? { stepTitle: detail.stepTitle } : {}),
        ...(detail.engineLabel ? { engineLabel: detail.engineLabel } : {}),
        at: ev.created_at,
        targetId: ev.task_id,
        revision: detail.rev,
        exact: true,
        patchBytes: detail.bytes,
      });
    }

    // 为有精确轨迹的任务补上当前最新 revision 节点，方便一键对照最新态
    for (const tid of tasksWithExact) {
      const t = taskById.get(tid);
      if (!t) continue;
      const rev = Number(t.revision);
      pushUnique({
        code: formatTraceCode({ kind: 'task_rev', taskId: t.id, revision: rev }),
        board: 'task',
        title: t.title || `任务 ${shortId8(t.id)}`,
        summary: `当前最新修订 r${rev}`,
        action: 'current',
        at: t.updated_at,
        targetId: t.id,
        revision: rev,
        exact: true,
      });
    }

    // Day-1 虚拟步骤边界检查点（不依赖任何历史 trace_patch）
    const virtualTaskList = taskId ? taskRows : taskRows.slice(0, 8);
    for (const t of virtualTaskList) {
      const st = stripHeavyTaskStateForList(t.state);
      for (const vItem of buildVirtualItemsForTask(t, st, { full: Boolean(taskId) })) {
        pushUnique(vItem);
      }
    }
  }

  // 2. Tasks 清单板块：布局备份快照 + kb.replayLog
  if (wantTasks) {
    const backups = ((backupsRes.data ?? []) as unknown as BackupRowLike[]);
    for (const b of backups) {
      pushUnique({
        code: formatTraceCode({ kind: 'tasks_layout', backupId: b.id }),
        board: 'tasks',
        title: '任务清单快照',
        summary: b.reason ? `结构变更前：${b.reason}` : '任务清单结构备份',
        action: 'layout_backup',
        at: b.created_at,
        targetId: b.id,
        exact: true,
      });
    }
    for (const logEntry of kb?.replayLog ?? []) {
      if (logEntry.board !== 'tasks') continue;
      pushUnique({
        code: logEntry.code,
        board: 'tasks',
        title: '任务清单变更',
        summary: logEntry.summary || '任务清单变更节点',
        action: logEntry.action || 'tasks_change',
        at: logEntry.at,
        targetId: logEntry.targetId || 'tasks',
        exact: true,
      });
    }
  }

  // 3. Playbooks SOP 板块：不可变版本表
  if (wantPlaybooks) {
    const playbooks = ((playbooksRes.data ?? []) as unknown as PlaybookRowLike[]);
    const pbById = new Map(playbooks.map((p) => [p.id, p]));
    const versions = ((versionsRes.data ?? []) as unknown as VersionRowLike[]);
    for (const v of versions) {
      const pb = pbById.get(v.playbook_id);
      pushUnique({
        code: formatTraceCode({ kind: 'sop_version', playbookId: v.playbook_id, version: v.version }),
        board: 'playbooks',
        title: pb?.title ? `${pb.title} v${v.version}` : `业务 SOP v${v.version}`,
        summary: v.change_note?.trim() || (v.version === 1 ? '初始创建版本' : `发布第 ${v.version} 版`),
        action: 'sop_version',
        at: v.created_at,
        targetId: v.playbook_id,
        revision: v.version,
        exact: true,
      });
    }
  }

  // 4. Materials 知识库板块：kb.replayLog + 按时间戳自动分桶的 Day-1 检查点
  if (wantMaterials) {
    for (const logEntry of kb?.replayLog ?? []) {
      if (logEntry.board !== 'materials') continue;
      pushUnique({
        code: logEntry.code,
        board: 'materials',
        title: '知识库快照',
        summary: logEntry.summary || '知识库变更节点',
        action: logEntry.action || 'kb_change',
        at: logEntry.at,
        targetId: logEntry.targetId || 'materials',
        exact: true,
      });
    }
    const checkpoints = buildKbCheckpoints(allMaterials);
    for (let i = checkpoints.length - 1; i >= 0; i -= 1) {
      const cp = checkpoints[i]!;
      pushUnique({
        code: cp.code,
        board: 'materials',
        title: cp.title,
        summary: cp.summary,
        action: cp.action,
        at: cp.at,
        targetId: cp.highlightMaterialId,
        revision: cp.seq,
        exact: false,
      });
    }
  }

  entries.sort((a, b) => {
    const ta = Date.parse(a.at) || 0;
    const tb = Date.parse(b.at) || 0;
    if (tb !== ta) return tb - ta;
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    return a.code.localeCompare(b.code);
  });

  return entries.slice(0, limit);
}

export interface TaskReplayTimelineResult {
  taskId: string;
  title: string;
  currentRevision: number;
  exactNodes: ReplayTraceItem[];
  virtualNodes: ReplayTraceItem[];
  timeline: ReplayTimelineNode[];
}

export async function listTaskReplayTimeline(
  db: Db,
  _userId: string,
  taskId: string,
): Promise<TaskReplayTimelineResult | null> {
  const cleanId = taskId.trim();
  if (!UUID_RE.test(cleanId)) return null;

  const [taskRes, evRes] = await Promise.all([
    db.from('workbench_tasks').select('id,title,revision,state,created_at,updated_at').eq('id', cleanId).maybeSingle(),
    db
      .from('workbench_events')
      .select('id,task_id,action,detail,created_at')
      .eq('task_id', cleanId)
      .eq('action', TRACE_PATCH_ACTION)
      .order('created_at', { ascending: false })
      .limit(300),
  ]);
  if (taskRes.error || !taskRes.data) return null;
  const task = taskRes.data as unknown as TaskRowLike;
  const state = stripHeavyTaskStateForList(task.state);
  const currentRev = Number(task.revision);

  const parsedEvents: ParsedTaskTraceEvent[] = [];
  for (const row of ((evRes.data ?? []) as unknown as TraceEventRowLike[])) {
    const detail = parseTracePatchDetail(row.detail);
    if (detail) parsedEvents.push({ taskId: row.task_id, createdAt: row.created_at, detail });
  }

  const exactTimeline = buildExactTaskTimeline(task, parsedEvents, currentRev);
  const exactNodes: ReplayTraceItem[] = [];
  const byRev = new Map<number, ParsedTaskTraceEvent>();
  for (const ev of parsedEvents) {
    if (!byRev.has(ev.detail.rev)) byRev.set(ev.detail.rev, ev);
  }
  const sortedExact = [...byRev.values()].sort((a, b) => a.detail.rev - b.detail.rev);
  for (const ev of sortedExact) {
    exactNodes.push({
      code: ev.detail.code,
      board: 'task',
      title: task.title,
      summary: ev.detail.summary,
      action: ev.detail.action,
      ...(ev.detail.stepTitle ? { stepTitle: ev.detail.stepTitle } : {}),
      ...(ev.detail.engineLabel ? { engineLabel: ev.detail.engineLabel } : {}),
      at: ev.createdAt,
      targetId: task.id,
      revision: ev.detail.rev,
      exact: true,
      patchBytes: ev.detail.bytes,
    });
  }
  if (exactNodes.length > 0) {
    exactNodes.push({
      code: formatTraceCode({ kind: 'task_rev', taskId: task.id, revision: currentRev }),
      board: 'task',
      title: task.title,
      summary: `当前最新修订 r${currentRev}`,
      action: 'current',
      at: task.updated_at,
      targetId: task.id,
      revision: currentRev,
      exact: true,
    });
  }

  const virtualNodes = buildVirtualItemsForTask(task, state, { full: true });
  const virtualTimeline = buildVirtualTaskTimeline(task, state, state.steps.length + 1);

  return {
    taskId: task.id,
    title: task.title,
    currentRevision: currentRev,
    exactNodes,
    virtualNodes,
    timeline: exactTimeline.length > 1 ? exactTimeline : virtualTimeline,
  };
}

// ── 3. 重建路径：四板块按需快照（<5ms 纯内存还原）──────────────────────────

interface BaseWorkspacePayload {
  tasks: TaskRowLike[];
  results: Record<string, unknown>[];
  playbooks: PlaybookRowLike[];
  versions: VersionRowLike[];
  materials: MaterialRowLike[];
  memories: Record<string, unknown>[];
  kb: KbSettings;
}

async function loadBaseWorkspace(db: Db): Promise<BaseWorkspacePayload> {
  const [tasksRes, resultsRes, playbooksRes, versionsRes, memoriesRes, kb, materials] = await Promise.all([
    db.from('workbench_tasks').select('*').order('updated_at', { ascending: false }).limit(200),
    db.from('workbench_results').select('*').order('created_at', { ascending: false }).limit(200),
    db.from('workbench_playbooks').select('*').order('created_at', { ascending: false }).limit(200),
    db.from('workbench_versions').select('*').order('version', { ascending: false }).limit(500),
    db.from('workbench_memories').select('*').order('updated_at', { ascending: false }).limit(200),
    readKb(db).catch(() => kbShape.parse({})),
    loadAllMaterialsPreview(db, 500, 200),
  ]);

  const rawTasks = ((tasksRes.data ?? []) as unknown as TaskRowLike[]);
  const lightTasks = rawTasks.map((t) => ({
    ...t,
    state: stripHeavyTaskStateForList(t.state),
  }));

  return {
    tasks: lightTasks,
    results: ((resultsRes.data ?? []) as unknown as Record<string, unknown>[]).map(toJsonRow),
    playbooks: ((playbooksRes.data ?? []) as unknown as PlaybookRowLike[]),
    versions: ((versionsRes.data ?? []) as unknown as VersionRowLike[]),
    materials,
    memories: ((memoriesRes.data ?? []) as unknown as Record<string, unknown>[]).map(toJsonRow),
    kb,
  };
}

function buildExactTaskTimeline(
  task: TaskRowLike,
  events: readonly ParsedTaskTraceEvent[],
  activeRev: number,
): ReplayTimelineNode[] {
  const currentRev = Number(task.revision);
  const incomingByNextRev = new Map<number, ParsedTaskTraceEvent>();
  const revisions = new Set<number>([currentRev]);

  for (const ev of events) {
    revisions.add(ev.detail.rev);
    revisions.add(ev.detail.nextRev);
    if (!incomingByNextRev.has(ev.detail.nextRev)) {
      incomingByNextRev.set(ev.detail.nextRev, ev);
    }
  }

  const sortedRevs = [...revisions].sort((a, b) => a - b);
  return sortedRevs.map((rev) => {
    const incoming = incomingByNextRev.get(rev);
    const label = incoming
      ? `r${rev} · ${incoming.detail.stepTitle || incoming.detail.summary}`
      : rev === sortedRevs[0]
        ? `r${rev} · 初始态`
        : `r${rev}`;
    return {
      code: formatTraceCode({ kind: 'task_rev', taskId: task.id, revision: rev }),
      label: label.slice(0, 60),
      action: incoming?.detail.action ?? (rev === currentRev ? 'current' : 'init'),
      at: incoming?.createdAt ?? (rev === currentRev ? task.updated_at : task.created_at),
      active: rev === activeRev,
      exact: true,
    };
  });
}

function buildVirtualTaskTimeline(
  task: TaskRowLike,
  currentState: TaskState,
  activeStepIndex: number,
): ReplayTimelineNode[] {
  const nodes: ReplayTimelineNode[] = [
    {
      code: formatTraceCode({ kind: 'task_virtual', taskId: task.id, stepIndex: 0 }),
      label: '对齐理解',
      action: 'confirming',
      at: task.created_at,
      active: activeStepIndex === 0,
      exact: false,
    },
  ];
  for (let i = 0; i < currentState.steps.length; i += 1) {
    const s = currentState.steps[i]!;
    nodes.push({
      code: formatTraceCode({ kind: 'task_virtual', taskId: task.id, stepIndex: i + 1 }),
      label: `${i + 1}. ${s.title}`.slice(0, 60),
      action: s.requiresConfirmation ? 'waiting' : 'step',
      at: task.updated_at,
      active: activeStepIndex === i + 1,
      exact: false,
    });
  }
  const finalIdx = currentState.steps.length + 1;
  nodes.push({
    code: formatTraceCode({ kind: 'task_virtual', taskId: task.id, stepIndex: finalIdx }),
    label: currentState.status === 'done' ? '最终完成态' : '当前最新态',
    action: currentState.status,
    at: task.updated_at,
    active: activeStepIndex === finalIdx,
    exact: true,
  });
  return nodes;
}

async function findFullTaskByPrefix(
  db: Db,
  tasks: readonly TaskRowLike[],
  prefix: string,
): Promise<TaskRowLike | null> {
  const fromList = tasks.find((t) => matchesIdPrefix(t.id, prefix));
  const lookupId = fromList?.id ?? (UUID_RE.test(prefix) ? prefix : null);
  if (!lookupId) return null;
  const fullRes = await db.from('workbench_tasks').select('*').eq('id', lookupId).maybeSingle();
  if (!fullRes.error && fullRes.data) {
    return fullRes.data as unknown as TaskRowLike;
  }
  return fromList ?? null;
}

function filterResultsForTaskState(
  results: readonly Record<string, unknown>[],
  taskId: string,
  state: TaskState,
): Record<string, unknown>[] {
  const settledStepIds = new Set(
    state.steps
      .filter((s) => s.status === 'done' && !state.outputs.find((o) => o.stepId === s.id)?.held)
      .map((s) => s.id),
  );
  return results.filter((r) => {
    if (r['task_id'] !== taskId) return true;
    const stepId = typeof r['step_id'] === 'string' ? r['step_id'] : '';
    return stepId ? settledStepIds.has(stepId) : state.status === 'done';
  });
}

function applyLayoutSnapshotToWorkspace(
  base: BaseWorkspacePayload,
  rawSnapshot: unknown,
): { tasks: Record<string, unknown>[]; taskMeta: Record<string, unknown> } {
  const parsed = z.array(layoutSchema).safeParse(rawSnapshot);
  if (!parsed.success) {
    return {
      tasks: base.tasks.map(toJsonRow),
      taskMeta: toJsonRow(base.kb.taskMeta),
    };
  }
  const byId = new Map(parsed.data.map((item) => [item.id, item]));
  const nextTasks = base.tasks.map((t) => {
    const snap = byId.get(t.id);
    if (!snap) return toJsonRow(t);
    return toJsonRow({
      ...t,
      project: snap.project,
      priority: snap.priority,
      horizon: snap.horizon,
    });
  });

  const nextMeta: Record<string, Record<string, unknown>> = {};
  for (const [id, entry] of Object.entries(base.kb.taskMeta)) {
    nextMeta[id] = toJsonRow(entry);
  }
  for (const snap of parsed.data) {
    const prev = nextMeta[snap.id] ?? {};
    const merged: Record<string, unknown> = {
      ...(prev['fanOutOrigin'] ? { fanOutOrigin: prev['fanOutOrigin'] } : {}),
      ...(prev['autoActivate'] ? { autoActivate: prev['autoActivate'] } : {}),
      ...(snap.parentId ? { parentId: snap.parentId } : {}),
      ...(snap.startAt ? { startAt: snap.startAt } : {}),
      ...(snap.dueDate ? { dueDate: snap.dueDate } : {}),
      ...(snap.workflowStatus ? { workflowStatus: snap.workflowStatus } : {}),
    };
    if (Object.keys(merged).length > 0) nextMeta[snap.id] = merged;
    else delete nextMeta[snap.id];
  }

  return { tasks: nextTasks, taskMeta: nextMeta };
}

export async function resolveReplaySnapshot(
  db: Db,
  _userId: string,
  rawCode: string,
): Promise<ReplaySnapshotBundle | null> {
  const parsed = parseTraceCode(rawCode);
  if (!parsed) return null;

  const base = await loadBaseWorkspace(db);
  const activeMaterials = base.materials.filter((m) => !m.deleted_at);

  // ── 1. 任务精确修订回放 TR-T-<taskShort8>-r<rev> ──────────────────────────
  if (parsed.kind === 'task_rev') {
    const fullTask = await findFullTaskByPrefix(db, base.tasks, parsed.taskPrefix);
    if (!fullTask) return null;

    const evRes = await db
      .from('workbench_events')
      .select('id,task_id,action,detail,created_at')
      .eq('task_id', fullTask.id)
      .eq('action', TRACE_PATCH_ACTION)
      .order('created_at', { ascending: false })
      .limit(300);

    const parsedEvents: ParsedTaskTraceEvent[] = [];
    for (const row of ((evRes.data ?? []) as unknown as TraceEventRowLike[])) {
      const detail = parseTracePatchDetail(row.detail);
      if (detail) parsedEvents.push({ taskId: row.task_id, createdAt: row.created_at, detail });
    }

    const byNextRev = new Map<number, ParsedTaskTraceEvent>();
    for (const ev of parsedEvents) {
      if (!byNextRev.has(ev.detail.nextRev)) {
        byNextRev.set(ev.detail.nextRev, ev);
      }
    }

    const currentRev = Number(fullTask.revision);
    const currentState = upgradeState(fullTask.state);
    const imagePool = collectImagePool(currentState);
    let reconstructed: TaskState = currentState;
    let exact = parsed.revision === currentRev;
    let capturedAt = fullTask.updated_at;
    let summary = `当前修订 r${currentRev}`;

    if (parsed.revision < currentRev) {
      let cursor = currentRev;
      let working: unknown = stripLargeImagesForPatch(currentState);
      let anyTruncated = false;
      const visited = new Set<number>([cursor]);

      for (let guard = 0; guard < 500 && cursor > parsed.revision; guard += 1) {
        const edge = byNextRev.get(cursor);
        if (!edge || edge.detail.rev >= cursor || visited.has(edge.detail.rev)) {
          break;
        }
        working = applyJsonPatch(working, edge.detail.patch);
        cursor = edge.detail.rev;
        visited.add(cursor);
        capturedAt = edge.createdAt;
        if (edge.detail.truncated) anyTruncated = true;
      }

      reconstructed = upgradeState(hydrateImagesFromPool(working as TaskState, imagePool));
      exact = cursor === parsed.revision && !anyTruncated;
      const incoming = byNextRev.get(cursor);
      summary = incoming
        ? `r${cursor} · ${incoming.detail.summary}`
        : exact
          ? `精确回放至修订 r${parsed.revision}`
          : `最接近修订 r${cursor}（缺少更早逆向补丁）`;
    }

    const patchedTaskRow = toJsonRow({ ...fullTask, revision: parsed.revision, state: reconstructed });
    const mergedTasks = base.tasks.some((t) => t.id === fullTask.id)
      ? base.tasks.map((t) => (t.id === fullTask.id ? patchedTaskRow : toJsonRow(t)))
      : [patchedTaskRow, ...base.tasks.map(toJsonRow)];

    const timeline = buildExactTaskTimeline(fullTask, parsedEvents, parsed.revision);
    return {
      code: formatTraceCode({ kind: 'task_rev', taskId: fullTask.id, revision: parsed.revision }),
      board: 'task',
      title: fullTask.title || `任务 ${shortId8(fullTask.id)}`,
      summary,
      capturedAt,
      exact,
      targetId: fullTask.id,
      timeline,
      workspace: {
        activeTaskId: fullTask.id,
        tasks: mergedTasks,
        results: filterResultsForTaskState(base.results, fullTask.id, reconstructed),
        playbooks: base.playbooks.map(toJsonRow),
        versions: base.versions.map(toJsonRow),
        materials: activeMaterials.map(toJsonRow),
        memories: base.memories,
        taskMeta: toJsonRow(base.kb.taskMeta),
        kbFolders: [...base.kb.folders],
      },
    };
  }

  // ── 2. 任务虚拟步骤边界回放 TR-V-<taskShort8>-s<stepIndex> ─────────────────
  if (parsed.kind === 'task_virtual') {
    const fullTask = await findFullTaskByPrefix(db, base.tasks, parsed.taskPrefix);
    if (!fullTask) return null;

    const currentState = upgradeState(fullTask.state);
    const maxStepIdx = currentState.steps.length + 1;
    const clampedIdx = Math.max(0, Math.min(parsed.stepIndex, maxStepIdx));
    const reconstructed = synthesizeVirtualTaskStepState(currentState, clampedIdx);

    const stepLabel =
      clampedIdx === 0
        ? '对齐理解'
        : clampedIdx >= maxStepIdx
          ? currentState.status === 'done'
            ? '最终完成态'
            : '当前最新态'
          : `第 ${clampedIdx} 步：${currentState.steps[clampedIdx - 1]?.title ?? ''}`;

    const patchedTaskRow = toJsonRow({ ...fullTask, state: reconstructed });
    const mergedTasks = base.tasks.some((t) => t.id === fullTask.id)
      ? base.tasks.map((t) => (t.id === fullTask.id ? patchedTaskRow : toJsonRow(t)))
      : [patchedTaskRow, ...base.tasks.map(toJsonRow)];

    const timeline = buildVirtualTaskTimeline(fullTask, currentState, clampedIdx);
    return {
      code: formatTraceCode({ kind: 'task_virtual', taskId: fullTask.id, stepIndex: clampedIdx }),
      board: 'task',
      title: fullTask.title || `任务 ${shortId8(fullTask.id)}`,
      summary: `虚拟步骤快照 · ${stepLabel}`,
      capturedAt: clampedIdx === 0 ? fullTask.created_at : fullTask.updated_at,
      exact: clampedIdx === maxStepIdx,
      targetId: fullTask.id,
      timeline,
      workspace: {
        activeTaskId: fullTask.id,
        tasks: mergedTasks,
        results: filterResultsForTaskState(base.results, fullTask.id, reconstructed),
        playbooks: base.playbooks.map(toJsonRow),
        versions: base.versions.map(toJsonRow),
        materials: activeMaterials.map(toJsonRow),
        memories: base.memories,
        taskMeta: toJsonRow(base.kb.taskMeta),
        kbFolders: [...base.kb.folders],
      },
    };
  }

  // ── 3. 任务清单历史快照 TR-L-<backupShort8> / TR-B-tasks-<seq> ──────────────
  if (parsed.kind === 'tasks_layout' || parsed.kind === 'tasks_log') {
    const backupsRes = await db
      .from('workbench_task_layout_backups')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);
    const backups = ((backupsRes.data ?? []) as unknown as BackupRowLike[]);

    let matchedBackup: BackupRowLike | undefined;
    let matchedLog: ReplayLogEntry | undefined;

    if (parsed.kind === 'tasks_layout') {
      matchedBackup = backups.find((b) => matchesIdPrefix(b.id, parsed.backupPrefix));
      if (!matchedBackup) return null;
    } else {
      matchedLog = base.kb.replayLog.find(
        (e) => e.board === 'tasks' && e.code.toLowerCase() === parsed.canonical.toLowerCase(),
      );
      if (!matchedLog) return null;
      const linkedBackupId =
        typeof matchedLog.meta?.['backupId'] === 'string' ? matchedLog.meta['backupId'] : matchedLog.targetId;
      if (linkedBackupId) {
        matchedBackup = backups.find((b) => b.id === linkedBackupId || matchesIdPrefix(b.id, linkedBackupId));
      }
    }

    const rawSnapshot = matchedBackup?.snapshot ?? matchedLog?.meta?.['snapshot'];
    const { tasks: restoredTasks, taskMeta: restoredTaskMeta } = rawSnapshot
      ? applyLayoutSnapshotToWorkspace(base, rawSnapshot)
      : {
          tasks: base.tasks
            .filter((t) => !matchedLog?.at || Date.parse(t.created_at) <= Date.parse(matchedLog.at))
            .map(toJsonRow),
          taskMeta: toJsonRow(base.kb.taskMeta),
        };

    const resolvedCode = matchedBackup
      ? formatTraceCode({ kind: 'tasks_layout', backupId: matchedBackup.id })
      : matchedLog!.code;

    const sortedBackups = [...backups].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const timeline: ReplayTimelineNode[] = sortedBackups.map((b) => {
      const code = formatTraceCode({ kind: 'tasks_layout', backupId: b.id });
      return {
        code,
        label: b.reason ? `变更前：${b.reason}`.slice(0, 60) : `清单快照 ${shortId8(b.id)}`,
        action: 'layout_backup',
        at: b.created_at,
        active: code.toLowerCase() === resolvedCode.toLowerCase(),
        exact: true,
      };
    });
    if (matchedLog && !timeline.some((n) => n.code.toLowerCase() === matchedLog!.code.toLowerCase())) {
      timeline.push({
        code: matchedLog.code,
        label: matchedLog.summary || '清单变更',
        action: matchedLog.action || 'tasks_change',
        at: matchedLog.at,
        active: true,
        exact: Boolean(rawSnapshot),
      });
    }

    return {
      code: resolvedCode,
      board: 'tasks',
      title: '任务清单历史快照',
      summary: matchedBackup
        ? matchedBackup.reason
          ? `结构变更前：${matchedBackup.reason}`
          : '任务清单布局快照'
        : matchedLog!.summary || '任务清单变更快照',
      capturedAt: matchedBackup?.created_at ?? matchedLog!.at,
      exact: Boolean(rawSnapshot),
      targetId: matchedBackup?.id ?? matchedLog?.targetId ?? 'tasks',
      timeline,
      workspace: {
        activeTaskId: base.tasks[0]?.id ?? '',
        tasks: restoredTasks,
        results: base.results,
        playbooks: base.playbooks.map(toJsonRow),
        versions: base.versions.map(toJsonRow),
        materials: activeMaterials.map(toJsonRow),
        memories: base.memories,
        taskMeta: restoredTaskMeta,
        kbFolders: [...base.kb.folders],
      },
    };
  }

  // ── 4. 业务 SOP 历史版本快照 TR-S-<pbShort8>-v<ver> ───────────────────────
  if (parsed.kind === 'sop_version') {
    const matchedPb = base.playbooks.find((p) => matchesIdPrefix(p.id, parsed.playbookPrefix));
    if (!matchedPb) return null;

    const pbVersRes = await db
      .from('workbench_versions')
      .select('*')
      .eq('playbook_id', matchedPb.id)
      .order('version', { ascending: true })
      .limit(100);
    const pbVersions = ((pbVersRes.data ?? []) as unknown as VersionRowLike[]);
    const fallbackPbVersions = pbVersions.length
      ? pbVersions
      : base.versions.filter((v) => v.playbook_id === matchedPb.id).sort((a, b) => a.version - b.version);

    const targetVer = fallbackPbVersions.find((v) => v.version === parsed.version);
    if (!targetVer) return null;

    const rewoundPlaybooks = base.playbooks.map((p) =>
      p.id === matchedPb.id ? toJsonRow({ ...p, current_version: parsed.version }) : toJsonRow(p),
    );
    const otherVersions = base.versions.filter((v) => v.playbook_id !== matchedPb.id);
    const keptPbVersions = fallbackPbVersions
      .filter((v) => v.version <= parsed.version)
      .sort((a, b) => b.version - a.version);
    const rewoundVersions = [...keptPbVersions, ...otherVersions].map(toJsonRow);

    const timeline: ReplayTimelineNode[] = fallbackPbVersions.map((v) => ({
      code: formatTraceCode({ kind: 'sop_version', playbookId: matchedPb.id, version: v.version }),
      label: `v${v.version}${v.change_note ? ` · ${v.change_note}` : ''}`.slice(0, 60),
      action: 'sop_version',
      at: v.created_at,
      active: v.version === parsed.version,
      exact: true,
    }));

    return {
      code: formatTraceCode({ kind: 'sop_version', playbookId: matchedPb.id, version: parsed.version }),
      board: 'playbooks',
      title: `${matchedPb.title} v${parsed.version}`,
      summary: targetVer.change_note?.trim() || (parsed.version === 1 ? '初始创建版本' : `业务 SOP 第 ${parsed.version} 版`),
      capturedAt: targetVer.created_at,
      exact: true,
      targetId: matchedPb.id,
      timeline,
      workspace: {
        activeTaskId: base.tasks[0]?.id ?? '',
        tasks: base.tasks.map(toJsonRow),
        results: base.results,
        playbooks: rewoundPlaybooks,
        versions: rewoundVersions,
        materials: activeMaterials.map(toJsonRow),
        memories: base.memories,
        taskMeta: toJsonRow(base.kb.taskMeta),
        kbFolders: [...base.kb.folders],
        highlightPlaybookId: matchedPb.id,
      },
    };
  }

  // ── 5. 知识库时间点快照 TR-K-<seq> / TR-B-materials-<seq> ─────────────────
  if (parsed.kind === 'kb_checkpoint' || parsed.kind === 'kb_log') {
    const checkpoints = buildKbCheckpoints(base.materials);
    let capturedAt = '';
    let title = '知识库历史快照';
    let summary = '';
    let highlightMaterialId: string | undefined;
    let exact = false;
    let resolvedCode = parsed.canonical;
    let categoryOverrides: Record<string, string> | undefined;

    if (parsed.kind === 'kb_checkpoint') {
      const cp = checkpoints.find((c) => c.seq === parsed.seq);
      if (!cp) return null;
      capturedAt = cp.at;
      title = cp.title;
      summary = cp.summary;
      highlightMaterialId = cp.highlightMaterialId;
      resolvedCode = cp.code;
      exact = false;
    } else {
      const logEntry = base.kb.replayLog.find(
        (e) => e.board === 'materials' && e.code.toLowerCase() === parsed.canonical.toLowerCase(),
      );
      if (!logEntry) return null;
      capturedAt = logEntry.at;
      title = '知识库快照';
      summary = logEntry.summary || '知识库变更节点';
      highlightMaterialId = logEntry.targetId || undefined;
      resolvedCode = logEntry.code;
      exact = true;
      const meta = logEntry.meta;
      if (meta) {
        if (typeof meta['prevCategory'] === 'string' && logEntry.targetId) {
          categoryOverrides = { [logEntry.targetId]: meta['prevCategory'] };
        } else if (meta['categoryOverrides'] && typeof meta['categoryOverrides'] === 'object') {
          const map: Record<string, string> = {};
          for (const [k, v] of Object.entries(meta['categoryOverrides'] as Record<string, unknown>)) {
            if (typeof v === 'string') map[k] = v;
          }
          if (Object.keys(map).length) categoryOverrides = map;
        }
      }
    }

    const cutoffMs = Date.parse(capturedAt);
    const restoredMaterials: MaterialRowLike[] = [];
    for (const m of base.materials) {
      const createdMs = Date.parse(m.created_at);
      if (Number.isFinite(cutoffMs) && Number.isFinite(createdMs) && createdMs > cutoffMs) {
        continue; // 该时间点之后新建的资料，剔除
      }
      const deletedMs = m.deleted_at ? Date.parse(m.deleted_at) : NaN;
      if (m.deleted_at && Number.isFinite(cutoffMs) && Number.isFinite(deletedMs) && deletedMs <= cutoffMs) {
        continue; // 该时间点之前已被删除的资料，剔除
      }
      const overrideCat = categoryOverrides?.[m.id];
      restoredMaterials.push({
        ...m,
        deleted_at: null, // 若是在 capturedAt 之后才删除的资料，恢复为当时在架态
        ...(overrideCat !== undefined ? { category: overrideCat } : {}),
      });
    }

    const folderSet = new Set<string>(base.kb.folders);
    for (const m of restoredMaterials) {
      if (m.kind === 'knowledge' && m.category) folderSet.add(m.category);
    }

    const timeline: ReplayTimelineNode[] = checkpoints.map((cp) => ({
      code: cp.code,
      label: cp.summary.slice(0, 60),
      action: cp.action,
      at: cp.at,
      active: cp.code.toLowerCase() === resolvedCode.toLowerCase(),
      exact: false,
    }));
    for (const logEntry of base.kb.replayLog) {
      if (logEntry.board !== 'materials') continue;
      if (timeline.some((n) => n.code.toLowerCase() === logEntry.code.toLowerCase())) continue;
      timeline.push({
        code: logEntry.code,
        label: (logEntry.summary || '知识库变更').slice(0, 60),
        action: logEntry.action || 'kb_change',
        at: logEntry.at,
        active: logEntry.code.toLowerCase() === resolvedCode.toLowerCase(),
        exact: true,
      });
    }
    timeline.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));

    return {
      code: resolvedCode,
      board: 'materials',
      title,
      summary,
      capturedAt,
      exact,
      targetId: highlightMaterialId ?? 'materials',
      timeline,
      workspace: {
        activeTaskId: base.tasks[0]?.id ?? '',
        tasks: base.tasks.map(toJsonRow),
        results: base.results,
        playbooks: base.playbooks.map(toJsonRow),
        versions: base.versions.map(toJsonRow),
        materials: restoredMaterials.map(toJsonRow),
        memories: base.memories,
        taskMeta: toJsonRow(base.kb.taskMeta),
        kbFolders: [...folderSet],
        ...(highlightMaterialId ? { highlightMaterialId } : {}),
      },
    };
  }

  return null;
}
