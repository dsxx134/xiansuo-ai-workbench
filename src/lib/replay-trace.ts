// 零依赖事件溯源与按需快照纯引擎（ReplayTrace）：
// - RFC 6902 JSON Patch 差分与应用（diffJson / applyJsonPatch），针对数组前插（activity）与尾增做紧凑优化；
// - 大图 base64 去重占位（stripLargeImagesForPatch / hydrateImagesFromPool / collectImagePool），确保补丁不膨胀；
// - 单条逆向补丁体积门禁（compactInversePatch，默认 12KB 上限，超限时安全截断并标记 truncated）；
// - 五类短追溯码编解码（TR-T / TR-V / TR-L / TR-S / TR-K 及 TR-B-tasks / TR-B-materials）；
// - 零历史补丁的虚拟步骤边界重建（synthesizeVirtualTaskStepState）与知识库时间点分桶（buildKbCheckpoints）。
import type { Decision } from './mock/types';
import type { TaskState } from './workbench-engine';

export const TRACE_PATCH_ACTION = 'trace_patch' as const;
export const DEFAULT_MAX_PATCH_BYTES = 12_000;
export const IMAGE_REF_THRESHOLD = 2048;

// 1x1 透明 PNG：仅在历史某版曾附图、后被彻底删除导致对象池缺失原图时兜底，保持 ImageRef 结构合法。
export const MISSING_IMAGE_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const RISKY_DONE_LABELS: Record<string, string> = {
  publish: '我已发完，继续下一步',
  contact: '我已联系，继续下一步',
  spend: '我已付款，继续下一步',
};

const ACTION_LABELS: Record<string, string> = {
  claim: '认领 AI 处理',
  understood: '完成理解对齐',
  start: '确认理解并开工',
  tick: '推进下一步',
  output: '产出步骤成果',
  resolve: '确认推进',
  edit: '修改步骤成果',
  editItem: '修改产出卡片',
  restoreItemPrev: '恢复卡片上一版',
  checkItem: '勾选卡片状态',
  itemImages: '更新成果配图',
  redo: '重做当前步骤',
  back: '退回上一步',
  pause: '暂停任务',
  resume: '恢复任务',
  attach: '补充资料/说明',
  supplement: '补充说明重理解',
  reunderstand: '重新理解需求',
  answer: '回答确认问题',
  understanding: '微调任务理解',
  materials: '调整关联资料',
  step: '调整步骤说明',
  stepMaterials: '指定步骤资料',
  askMode: '切换产前提问开关',
  sop: '绑定业务 SOP',
  skillRun: '切换 Skill 直跑',
  fail: '步骤执行中断',
  sample: '生成示例内容',
};

export interface JsonPatchOp {
  op: 'add' | 'remove' | 'replace';
  path: string;
  value?: unknown;
}

export interface ImageBlobPlaceholder {
  __imgRef: string;
  name: string;
}

export interface CompactInversePatchResult {
  patch: JsonPatchOp[];
  bytes: number;
  truncated: boolean;
  opCount: number;
}

export interface TracePatchEventDetail {
  v: 1;
  code: string;
  rev: number;
  nextRev: number;
  action: string;
  stepTitle?: string;
  engineLabel?: string;
  summary: string;
  truncated?: boolean;
  bytes: number;
  patch: JsonPatchOp[];
}

export type ReplayBoard = 'task' | 'tasks' | 'playbooks' | 'materials';

export type ParsedTraceCode =
  | { kind: 'task_rev'; board: 'task'; taskPrefix: string; revision: number; canonical: string }
  | { kind: 'task_virtual'; board: 'task'; taskPrefix: string; stepIndex: number; canonical: string }
  | { kind: 'tasks_layout'; board: 'tasks'; backupPrefix: string; canonical: string }
  | { kind: 'tasks_log'; board: 'tasks'; seq: number; canonical: string }
  | { kind: 'sop_version'; board: 'playbooks'; playbookPrefix: string; version: number; canonical: string }
  | { kind: 'kb_checkpoint'; board: 'materials'; seq: number; canonical: string }
  | { kind: 'kb_log'; board: 'materials'; seq: number; canonical: string };

export type FormatTraceCodeInput =
  | { kind: 'task_rev'; taskId: string; revision: number }
  | { kind: 'task_virtual'; taskId: string; stepIndex: number }
  | { kind: 'tasks_layout'; backupId: string }
  | { kind: 'tasks_log'; seq: number }
  | { kind: 'sop_version'; playbookId: string; version: number }
  | { kind: 'kb_checkpoint'; seq: number }
  | { kind: 'kb_log'; seq: number };

export interface ReplayTraceItem {
  code: string;
  board: ReplayBoard;
  title: string;
  summary: string;
  action: string;
  stepTitle?: string;
  engineLabel?: string;
  at: string;
  targetId: string;
  revision?: number;
  exact: boolean;
  patchBytes?: number;
}

export interface ReplayTimelineNode {
  code: string;
  label: string;
  action: string;
  at: string;
  active: boolean;
  exact: boolean;
}

export interface ReplaySnapshotBundle {
  code: string;
  board: ReplayBoard;
  title: string;
  summary: string;
  capturedAt: string;
  exact: boolean;
  targetId: string;
  timeline: ReplayTimelineNode[];
  /** Reconstructed workspace data ready to feed into ReplayWorkbenchProvider */
  workspace: {
    activeTaskId: string;
    tasks: Record<string, unknown>[];
    results: Record<string, unknown>[];
    playbooks: Record<string, unknown>[];
    versions: Record<string, unknown>[];
    materials: Record<string, unknown>[];
    memories: Record<string, unknown>[];
    taskMeta: Record<string, unknown>;
    kbFolders: string[];
    highlightPlaybookId?: string;
    highlightMaterialId?: string;
  };
}

export interface KbCheckpointMaterialInput {
  id: string;
  title: string;
  category?: string;
  created_at: string;
  updated_at?: string;
  deleted_at?: string | null;
}

export interface KbCheckpoint {
  seq: number;
  code: string;
  at: string;
  action: 'material_add' | 'material_update' | 'material_delete';
  title: string;
  summary: string;
  highlightMaterialId: string;
  count: number;
}

// ── 内部工具函数 ─────────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isImagePlaceholder(v: unknown): v is ImageBlobPlaceholder {
  return (
    isPlainObject(v) &&
    typeof v['__imgRef'] === 'string' &&
    v['__imgRef'].length > 0 &&
    (v['name'] === undefined || typeof v['name'] === 'string') &&
    Object.keys(v).every((k) => k === '__imgRef' || k === 'name')
  );
}

function isLargeDataImage(v: unknown): v is string {
  return typeof v === 'string' && v.length > IMAGE_REF_THRESHOLD && v.startsWith('data:image/');
}

export function fnv1aHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x811c9dc5);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function byteLengthUtf8(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function deepCloneJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => deepCloneJson(item)) as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const v = src[key];
    if (v !== undefined) {
      out[key] = deepCloneJson(v);
    }
  }
  return out as T;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr && bArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!(k in objB) || objB[k] === undefined) return false;
    if (!deepEqualJson(objA[k], objB[k])) return false;
  }
  return true;
}

export function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

// ── RFC 6902 JSON Patch 差分与应用 ───────────────────────────────────────────

function emitDiff(from: unknown, to: unknown, path: string, ops: JsonPatchOp[]): void {
  if (deepEqualJson(from, to)) return;

  if (Array.isArray(from) && Array.isArray(to)) {
    diffArray(from, to, path, ops);
    return;
  }

  if (isPlainObject(from) && isPlainObject(to)) {
    const fromKeys = Object.keys(from).filter((k) => from[k] !== undefined);
    const toKeys = Object.keys(to).filter((k) => to[k] !== undefined);
    const toSet = new Set(toKeys);
    const fromSet = new Set(fromKeys);

    for (const k of fromKeys) {
      if (!toSet.has(k)) {
        ops.push({ op: 'remove', path: `${path}/${escapePointerToken(k)}` });
      }
    }
    for (const k of toKeys) {
      const childPath = `${path}/${escapePointerToken(k)}`;
      if (!fromSet.has(k)) {
        ops.push({ op: 'add', path: childPath, value: deepCloneJson(to[k]) });
      } else {
        emitDiff(from[k], to[k], childPath, ops);
      }
    }
    return;
  }

  ops.push({ op: 'replace', path, value: deepCloneJson(to) });
}

function diffArray(from: readonly unknown[], to: readonly unknown[], path: string, ops: JsonPatchOp[]): void {
  const fromLen = from.length;
  const toLen = to.length;

  // 等长数组：检测满上限平移（例如 activity 达 200 条上限时前插 1 条挤出末尾 1 条），否则逐索引精准差分。
  if (fromLen === toLen) {
    if (fromLen >= 3) {
      let shiftedLeft = true;
      for (let i = 0; i < fromLen - 1; i += 1) {
        if (!deepEqualJson(from[i + 1], to[i])) {
          shiftedLeft = false;
          break;
        }
      }
      if (shiftedLeft) {
        ops.push({ op: 'remove', path: `${path}/0` });
        ops.push({ op: 'add', path: `${path}/-`, value: deepCloneJson(to[toLen - 1]) });
        return;
      }

      let shiftedRight = true;
      for (let i = 0; i < fromLen - 1; i += 1) {
        if (!deepEqualJson(from[i], to[i + 1])) {
          shiftedRight = false;
          break;
        }
      }
      if (shiftedRight) {
        ops.push({ op: 'remove', path: `${path}/${fromLen - 1}` });
        ops.push({ op: 'add', path: `${path}/0`, value: deepCloneJson(to[0]) });
        return;
      }
    }

    for (let i = 0; i < fromLen; i += 1) {
      emitDiff(from[i], to[i], `${path}/${i}`, ops);
    }
    return;
  }

  // 不等长数组：先抽取最长公共前缀与后缀，覆盖尾增/尾删与头插/头删（如 activity unshift）。
  let prefix = 0;
  const minLen = Math.min(fromLen, toLen);
  while (prefix < minLen && deepEqualJson(from[prefix], to[prefix])) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    deepEqualJson(from[fromLen - 1 - suffix], to[toLen - 1 - suffix])
  ) {
    suffix += 1;
  }

  const fromMidLen = fromLen - prefix - suffix;
  const toMidLen = toLen - prefix - suffix;
  const commonMid = Math.min(fromMidLen, toMidLen);

  for (let i = 0; i < commonMid; i += 1) {
    emitDiff(from[prefix + i], to[prefix + i], `${path}/${prefix + i}`, ops);
  }

  if (toMidLen > commonMid) {
    const appendAtEnd = suffix === 0;
    for (let i = commonMid; i < toMidLen; i += 1) {
      const insertIdx = prefix + i;
      ops.push({
        op: 'add',
        path: appendAtEnd ? `${path}/-` : `${path}/${insertIdx}`,
        value: deepCloneJson(to[insertIdx]),
      });
    }
  } else if (fromMidLen > commonMid) {
    const removeCount = fromMidLen - commonMid;
    const removeIdx = prefix + commonMid;
    for (let i = 0; i < removeCount; i += 1) {
      ops.push({ op: 'remove', path: `${path}/${removeIdx}` });
    }
  }
}

export function diffJson(from: unknown, to: unknown): JsonPatchOp[] {
  const ops: JsonPatchOp[] = [];
  emitDiff(from, to, '', ops);
  return ops;
}

function parseArrayIndex(token: string, maxExclusive: number, allowEnd = false): number {
  if (allowEnd && token === '-') return maxExclusive;
  if (!/^(0|[1-9]\d*)$/.test(token)) {
    throw new Error(`Invalid array index token: ${token}`);
  }
  const idx = Number(token);
  if (!Number.isSafeInteger(idx) || idx < 0 || idx > maxExclusive || (!allowEnd && idx === maxExclusive)) {
    throw new Error(`Array index out of bounds: ${idx}`);
  }
  return idx;
}

export function applyJsonPatch<T>(doc: T, ops: readonly JsonPatchOp[]): T {
  let root: unknown = deepCloneJson(doc);

  for (const op of ops) {
    if (op.path === '') {
      if (op.op === 'remove') {
        root = undefined;
      } else {
        root = deepCloneJson(op.value);
      }
      continue;
    }

    if (!op.path.startsWith('/')) {
      throw new Error(`Invalid JSON pointer path: ${op.path}`);
    }

    const tokens = op.path.slice(1).split('/').map(unescapePointerToken);
    let container: unknown = root;

    for (let i = 0; i < tokens.length - 1; i += 1) {
      const token = tokens[i]!;
      if (FORBIDDEN_KEYS.has(token)) {
        throw new Error(`Forbidden JSON pointer key: ${token}`);
      }
      if (Array.isArray(container)) {
        const idx = parseArrayIndex(token, container.length, false);
        container = container[idx];
      } else if (isPlainObject(container)) {
        container = container[token];
      } else {
        throw new Error(`Cannot traverse non-container at token "${token}" in "${op.path}"`);
      }
    }

    const leaf = tokens[tokens.length - 1]!;
    if (FORBIDDEN_KEYS.has(leaf)) {
      throw new Error(`Forbidden JSON pointer key: ${leaf}`);
    }

    if (Array.isArray(container)) {
      if (op.op === 'add') {
        const idx = parseArrayIndex(leaf, container.length, true);
        container.splice(idx, 0, deepCloneJson(op.value));
      } else if (op.op === 'remove') {
        const idx = parseArrayIndex(leaf, container.length, false);
        container.splice(idx, 1);
      } else if (op.op === 'replace') {
        const idx = parseArrayIndex(leaf, container.length, false);
        container[idx] = deepCloneJson(op.value);
      }
    } else if (isPlainObject(container)) {
      if (op.op === 'remove') {
        delete container[leaf];
      } else {
        container[leaf] = deepCloneJson(op.value);
      }
    } else {
      throw new Error(`Cannot apply "${op.op}" to non-container at "${op.path}"`);
    }
  }

  return root as T;
}

// ── 大图去重占位与按需水合 ───────────────────────────────────────────────────

export function collectImagePool(value: unknown, pool: Record<string, string> = {}): Record<string, string> {
  if (isLargeDataImage(value)) {
    const hash = fnv1aHash(value);
    if (!(hash in pool)) pool[hash] = value;
    return pool;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImagePool(item, pool);
    return pool;
  }
  if (isPlainObject(value)) {
    for (const k of Object.keys(value)) {
      collectImagePool(value[k], pool);
    }
  }
  return pool;
}

function stripImagesInner(value: unknown, pool?: Record<string, string>, hintName = ''): unknown {
  if (isLargeDataImage(value)) {
    const hash = fnv1aHash(value);
    if (pool && !(hash in pool)) pool[hash] = value;
    const ref: ImageBlobPlaceholder = { __imgRef: hash, name: hintName };
    return ref;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripImagesInner(item, pool, ''));
  }
  const src = value as Record<string, unknown>;
  const objName = typeof src['name'] === 'string' ? src['name'] : '';
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const v = src[key];
    if (v === undefined) continue;
    out[key] = stripImagesInner(v, pool, key === 'dataUrl' ? objName : '');
  }
  return out;
}

export function stripLargeImagesForPatch<T>(state: T, pool?: Record<string, string>): T {
  return stripImagesInner(state, pool, '') as T;
}

function hydrateImagesInner(value: unknown, pool: Readonly<Record<string, string>>): unknown {
  if (isImagePlaceholder(value)) {
    const found = pool[value.__imgRef];
    return typeof found === 'string' ? found : MISSING_IMAGE_DATA_URL;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => hydrateImagesInner(item, pool));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const v = src[key];
    if (v === undefined) continue;
    out[key] = hydrateImagesInner(v, pool);
  }
  return out;
}

export function hydrateImagesFromPool<T>(state: T, pool: Readonly<Record<string, string>>): T {
  return hydrateImagesInner(state, pool) as T;
}

// ── 逆向补丁压缩与体积门禁 ───────────────────────────────────────────────────

const TRUNCATION_SUFFIX = '…[已截断]';

function trimLongStrings(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= maxChars) return value;
    return `${value.slice(0, Math.max(16, maxChars - TRUNCATION_SUFFIX.length))}${TRUNCATION_SUFFIX}`;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => trimLongStrings(item, maxChars));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (v !== undefined) out[k] = trimLongStrings(v, maxChars);
  }
  return out;
}

export function compactInversePatch(
  prevState: unknown,
  nextState: unknown,
  maxBytes = DEFAULT_MAX_PATCH_BYTES,
): CompactInversePatchResult {
  const safeLimit = Math.max(256, Math.floor(maxBytes));
  const prevStripped = stripLargeImagesForPatch(prevState);
  const nextStripped = stripLargeImagesForPatch(nextState);
  const rawOps = diffJson(nextStripped, prevStripped);
  const rawBytes = byteLengthUtf8(JSON.stringify(rawOps));

  if (rawBytes <= safeLimit) {
    return {
      patch: rawOps,
      bytes: rawBytes,
      truncated: false,
      opCount: rawOps.length,
    };
  }

  // 阶段 1：优先按梯度收缩超长文本值（保留全部步骤/决策/卡片结构，避免破坏回放骨架）。
  for (const charCap of [1200, 400, 140, 60]) {
    const shrunk = rawOps.map((op) =>
      op.value !== undefined ? { ...op, value: trimLongStrings(op.value, charCap) } : op,
    );
    const bytes = byteLengthUtf8(JSON.stringify(shrunk));
    if (bytes <= safeLimit) {
      return { patch: shrunk, bytes, truncated: true, opCount: shrunk.length };
    }
  }

  // 阶段 2：去掉非关键流水日志（/activity）后按体积预算保留核心状态补丁。
  const prioritized = [
    ...rawOps.filter((op) => !op.path.startsWith('/activity')),
    ...rawOps.filter((op) => op.path.startsWith('/activity')),
  ].map((op) => (op.value !== undefined ? { ...op, value: trimLongStrings(op.value, 80) } : op));

  const kept: JsonPatchOp[] = [];
  let runningBytes = 2; // "[]"
  for (const op of prioritized) {
    const pieceBytes = byteLengthUtf8(JSON.stringify(op)) + (kept.length > 0 ? 1 : 0);
    if (runningBytes + pieceBytes > safeLimit) continue;
    kept.push(op);
    runningBytes += pieceBytes;
  }

  return {
    patch: kept,
    bytes: byteLengthUtf8(JSON.stringify(kept)),
    truncated: true,
    opCount: kept.length,
  };
}

export function replayInversePatches<T>(
  currentState: T,
  patchesDesc: readonly (readonly JsonPatchOp[])[],
  extraPool?: Readonly<Record<string, string>>,
): T {
  const pool: Record<string, string> = { ...(extraPool ?? {}) };
  let working: unknown = stripLargeImagesForPatch(currentState, pool);
  for (const patch of patchesDesc) {
    if (!patch.length) continue;
    working = applyJsonPatch(working, patch);
  }
  return hydrateImagesFromPool(working as T, pool);
}

// ── 短追溯码契约（TR-T / TR-V / TR-L / TR-S / TR-K / TR-B-*）────────────────

export function shortId8(id: string): string {
  const clean = id.replace(/-/g, '').trim().toLowerCase();
  return clean.slice(0, 8) || '0000';
}

export function matchesIdPrefix(fullId: string, prefix: string): boolean {
  const a = fullId.replace(/-/g, '').trim().toLowerCase();
  const b = prefix.replace(/-/g, '').trim().toLowerCase();
  return b.length > 0 && a.startsWith(b);
}

export function formatTraceCode(input: FormatTraceCodeInput): string {
  switch (input.kind) {
    case 'task_rev':
      return `TR-T-${shortId8(input.taskId)}-r${Math.max(0, Math.floor(input.revision))}`;
    case 'task_virtual':
      return `TR-V-${shortId8(input.taskId)}-s${Math.max(0, Math.floor(input.stepIndex))}`;
    case 'tasks_layout':
      return `TR-L-${shortId8(input.backupId)}`;
    case 'tasks_log':
      return `TR-B-tasks-${Math.max(1, Math.floor(input.seq))}`;
    case 'sop_version':
      return `TR-S-${shortId8(input.playbookId)}-v${Math.max(1, Math.floor(input.version))}`;
    case 'kb_checkpoint':
      return `TR-K-${Math.max(1, Math.floor(input.seq))}`;
    case 'kb_log':
      return `TR-B-materials-${Math.max(1, Math.floor(input.seq))}`;
  }
}

const RE_TASK_REV = /^TR-T-([a-z0-9][a-z0-9-]{3,35})-r(\d+)$/i;
const RE_TASK_VIRTUAL = /^TR-V-([a-z0-9][a-z0-9-]{3,35})-s(\d+)$/i;
const RE_TASKS_LAYOUT = /^TR-L-([a-z0-9][a-z0-9-]{3,35})$/i;
const RE_TASKS_LOG = /^TR-B-tasks-(\d+)$/i;
const RE_SOP_VERSION = /^TR-S-([a-z0-9][a-z0-9-]{3,35})-v(\d+)$/i;
const RE_KB_CHECKPOINT = /^TR-K-(\d+)$/i;
const RE_KB_LOG = /^TR-B-materials-(\d+)$/i;

export function parseTraceCode(raw: string): ParsedTraceCode | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim();
  if (!code || code.length > 80) return null;

  let m = RE_TASK_REV.exec(code);
  if (m) {
    const taskPrefix = m[1]!.toLowerCase();
    const revision = Number(m[2]);
    if (!Number.isSafeInteger(revision) || revision < 0) return null;
    return {
      kind: 'task_rev',
      board: 'task',
      taskPrefix,
      revision,
      canonical: `TR-T-${taskPrefix}-r${revision}`,
    };
  }

  m = RE_TASK_VIRTUAL.exec(code);
  if (m) {
    const taskPrefix = m[1]!.toLowerCase();
    const stepIndex = Number(m[2]);
    if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) return null;
    return {
      kind: 'task_virtual',
      board: 'task',
      taskPrefix,
      stepIndex,
      canonical: `TR-V-${taskPrefix}-s${stepIndex}`,
    };
  }

  m = RE_TASKS_LAYOUT.exec(code);
  if (m) {
    const backupPrefix = m[1]!.toLowerCase();
    return {
      kind: 'tasks_layout',
      board: 'tasks',
      backupPrefix,
      canonical: `TR-L-${backupPrefix}`,
    };
  }

  m = RE_TASKS_LOG.exec(code);
  if (m) {
    const seq = Number(m[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    return {
      kind: 'tasks_log',
      board: 'tasks',
      seq,
      canonical: `TR-B-tasks-${seq}`,
    };
  }

  m = RE_SOP_VERSION.exec(code);
  if (m) {
    const playbookPrefix = m[1]!.toLowerCase();
    const version = Number(m[2]);
    if (!Number.isSafeInteger(version) || version < 1) return null;
    return {
      kind: 'sop_version',
      board: 'playbooks',
      playbookPrefix,
      version,
      canonical: `TR-S-${playbookPrefix}-v${version}`,
    };
  }

  m = RE_KB_CHECKPOINT.exec(code);
  if (m) {
    const seq = Number(m[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    return {
      kind: 'kb_checkpoint',
      board: 'materials',
      seq,
      canonical: `TR-K-${seq}`,
    };
  }

  m = RE_KB_LOG.exec(code);
  if (m) {
    const seq = Number(m[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    return {
      kind: 'kb_log',
      board: 'materials',
      seq,
      canonical: `TR-B-materials-${seq}`,
    };
  }

  return null;
}

// ── 虚拟步骤边界重建（零历史补丁，Day 1 即用）────────────────────────────────

export function synthesizeVirtualTaskStepState(currentState: TaskState, stepIndex: number): TaskState {
  const cloned = deepCloneJson(currentState);
  const totalSteps = cloned.steps.length;
  const idx = Math.floor(stepIndex);

  if (idx <= 0) {
    return {
      ...cloned,
      status: 'confirming',
      understanding: { ...cloned.understanding, ready: true },
      steps: cloned.steps.map((s) => ({ ...s, status: 'todo' as const })),
      outputs: [],
      decisions: [],
      paused: false,
      working: null,
      workingSince: null,
      error: null,
    };
  }

  if (totalSteps === 0 || idx >= totalSteps + 1) {
    return cloned;
  }

  const targetIdx = idx - 1;
  const targetStep = cloned.steps[targetIdx]!;
  const beforeIds = new Set(cloned.steps.slice(0, targetIdx).map((s) => s.id));
  const uptoIds = new Set(cloned.steps.slice(0, idx).map((s) => s.id));

  const slicedOutputs = cloned.outputs.filter((o) => uptoIds.has(o.stepId));
  const targetOutput = slicedOutputs.find((o) => o.stepId === targetStep.id);
  const isRiskyStep =
    targetStep.kind === 'publish' || targetStep.kind === 'contact' || targetStep.kind === 'spend';
  const needsConfirm =
    isRiskyStep || targetStep.requiresConfirmation || Boolean(targetOutput?.questions?.length);

  const steps = cloned.steps.map((s, i) => {
    if (i < targetIdx) return { ...s, status: 'done' as const };
    if (i === targetIdx) return { ...s, status: needsConfirm ? ('doing' as const) : ('done' as const) };
    return { ...s, status: 'todo' as const };
  });

  // 保留前序已完成步骤的已决记录，以及本步开始前的 input 记录（已答完）
  const decisions: Decision[] = [];
  for (const d of cloned.decisions) {
    const isBeforeConfirm = d.id.startsWith('confirm-') && beforeIds.has(d.id.slice('confirm-'.length));
    const isBeforeInput = d.id.startsWith('input-') && uptoIds.has(d.id.slice('input-'.length));
    if (isBeforeConfirm || isBeforeInput) {
      decisions.push({
        ...d,
        resolved: d.resolved ?? d.options[0]?.id ?? 'confirm',
      });
    }
  }

  if (needsConfirm) {
    const existingConfirm = cloned.decisions.find((d) => d.id === `confirm-${targetStep.id}`);
    if (existingConfirm) {
      const { resolved: _drop, ...reopened } = existingConfirm;
      decisions.push(reopened);
    } else if (isRiskyStep) {
      decisions.push({
        id: `confirm-${targetStep.id}`,
        kind: 'publish',
        title: `轮到你了：${targetStep.title}`,
        context:
          '这一步由你本人去做，工作台不会替你发布、联系客户或花钱，只等你回来说一声做完了。任何做法版本都不能关闭这一步确认。',
        options: [{ id: 'confirm', label: RISKY_DONE_LABELS[targetStep.kind] ?? '确认这一步' }],
        carriedStepIds: [],
      });
    } else {
      const qCount = targetOutput?.questions?.length ?? 0;
      decisions.push({
        id: `confirm-${targetStep.id}`,
        kind: 'judgement',
        title: qCount
          ? `「${targetStep.title}」做好了，有 ${qCount} 处需要你补充`
          : `请确认：${targetStep.title}`,
        context: qCount
          ? `资料里没有这些信息，AI 没有猜：\n${targetOutput!.questions.map((q, n) => `${n + 1}. ${q}`).join('\n')}\n\n在下面一次答完，AI 可以按你的回答重做这一步。`
          : '看一下这一步的成果。没问题就确认；想调整可以直接修改，或补充要求后重做。',
        options: [{ id: 'confirm', label: '确认这一步' }],
        carriedStepIds: [],
      });
    }
  }

  return {
    ...cloned,
    status: needsConfirm ? 'waiting' : 'running',
    steps,
    outputs: slicedOutputs,
    decisions,
    paused: false,
    working: null,
    workingSince: null,
    error: null,
  };
}

// ── 事件摘要提取与详情解析 ───────────────────────────────────────────────────

export function describeTaskTransition(
  action: string,
  prevState: TaskState,
  nextState: TaskState,
): { stepTitle?: string; engineLabel?: string; summary: string } {
  let stepTitle: string | undefined;
  let engineLabel: string | undefined;

  const prevOutByStep = new Map(prevState.outputs.map((o) => [o.stepId, o]));
  for (const out of nextState.outputs) {
    const prevOut = prevOutByStep.get(out.stepId);
    if (!prevOut || prevOut.content !== out.content || prevOut.items.length !== out.items.length) {
      const matchedStep = nextState.steps.find((s) => s.id === out.stepId);
      stepTitle = matchedStep?.title ?? out.title;
      engineLabel =
        out.engineLabel ||
        out.items.find((it) => it.engineLabel)?.engineLabel ||
        engineLabel;
      break;
    }
  }

  if (!stepTitle) {
    const workingId = nextState.working ?? prevState.working;
    if (workingId && workingId !== 'understand') {
      stepTitle = nextState.steps.find((s) => s.id === workingId)?.title;
    }
  }

  if (!stepTitle) {
    for (let i = 0; i < nextState.steps.length; i += 1) {
      const nxt = nextState.steps[i]!;
      const prv = prevState.steps[i];
      if (!prv || prv.status !== nxt.status || prv.title !== nxt.title) {
        stepTitle = nxt.title;
        break;
      }
    }
  }

  if (!engineLabel && !prevState.understanding.ready && nextState.understanding.ready) {
    engineLabel = nextState.understanding.engineLabel;
  }

  const latestActivity =
    nextState.seq > prevState.seq ? nextState.activity[0]?.text?.trim() : undefined;
  const fallback = ACTION_LABELS[action] ?? `任务状态变更（${action}）`;
  const summary = (latestActivity || (stepTitle ? `${fallback}：${stepTitle}` : fallback)).slice(0, 160);

  return {
    ...(stepTitle ? { stepTitle: stepTitle.slice(0, 120) } : {}),
    ...(engineLabel ? { engineLabel: engineLabel.slice(0, 80) } : {}),
    summary,
  };
}

export function parseTracePatchDetail(raw: string): TracePatchEventDetail | null {
  if (!raw || typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed['v'] !== 1) return null;
  const code = typeof parsed['code'] === 'string' ? parsed['code'] : '';
  const rev = typeof parsed['rev'] === 'number' && Number.isInteger(parsed['rev']) ? parsed['rev'] : -1;
  const nextRev =
    typeof parsed['nextRev'] === 'number' && Number.isInteger(parsed['nextRev']) ? parsed['nextRev'] : -1;
  const action = typeof parsed['action'] === 'string' ? parsed['action'] : '';
  const summary = typeof parsed['summary'] === 'string' ? parsed['summary'] : '';
  const rawPatch = parsed['patch'];
  if (!code || rev < 0 || nextRev < 0 || !Array.isArray(rawPatch)) return null;

  const patch: JsonPatchOp[] = [];
  for (const item of rawPatch) {
    if (!isPlainObject(item)) return null;
    const op = item['op'];
    const path = item['path'];
    if ((op !== 'add' && op !== 'remove' && op !== 'replace') || typeof path !== 'string') {
      return null;
    }
    patch.push('value' in item ? { op, path, value: item['value'] } : { op, path });
  }

  const bytes =
    typeof parsed['bytes'] === 'number' && Number.isFinite(parsed['bytes'])
      ? parsed['bytes']
      : byteLengthUtf8(JSON.stringify(patch));

  return {
    v: 1,
    code,
    rev,
    nextRev,
    action,
    ...(typeof parsed['stepTitle'] === 'string' && parsed['stepTitle'] ? { stepTitle: parsed['stepTitle'] } : {}),
    ...(typeof parsed['engineLabel'] === 'string' && parsed['engineLabel']
      ? { engineLabel: parsed['engineLabel'] }
      : {}),
    summary,
    ...(parsed['truncated'] === true ? { truncated: true } : {}),
    bytes,
    patch,
  };
}

// ── 知识库时间轴分桶（确定性算法，Day 1 即用）────────────────────────────────

const KB_BUCKET_WINDOW_MS = 60_000;
const KB_MAX_CHECKPOINTS = 60;

export function buildKbCheckpoints(materials: readonly KbCheckpointMaterialInput[]): KbCheckpoint[] {
  type EventPoint = {
    ts: number;
    iso: string;
    action: 'material_add' | 'material_update' | 'material_delete';
    materialId: string;
    title: string;
    category: string;
  };

  const points: EventPoint[] = [];
  for (const m of materials) {
    const createdMs = Date.parse(m.created_at);
    if (Number.isFinite(createdMs)) {
      points.push({
        ts: createdMs,
        iso: m.created_at,
        action: 'material_add',
        materialId: m.id,
        title: m.title,
        category: m.category ?? '',
      });
    }
    if (m.updated_at) {
      const updatedMs = Date.parse(m.updated_at);
      if (Number.isFinite(updatedMs) && (!Number.isFinite(createdMs) || updatedMs - createdMs > 5_000)) {
        points.push({
          ts: updatedMs,
          iso: m.updated_at,
          action: 'material_update',
          materialId: m.id,
          title: m.title,
          category: m.category ?? '',
        });
      }
    }
    if (m.deleted_at) {
      const deletedMs = Date.parse(m.deleted_at);
      if (Number.isFinite(deletedMs)) {
        points.push({
          ts: deletedMs,
          iso: m.deleted_at,
          action: 'material_delete',
          materialId: m.id,
          title: m.title,
          category: m.category ?? '',
        });
      }
    }
  }

  if (!points.length) return [];

  points.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.materialId.localeCompare(b.materialId)));

  const buckets: {
    startTs: number;
    endTs: number;
    endIso: string;
    action: EventPoint['action'];
    items: EventPoint[];
  }[] = [];

  for (const pt of points) {
    const last = buckets[buckets.length - 1];
    if (last && pt.ts - last.endTs <= KB_BUCKET_WINDOW_MS && last.action === pt.action) {
      last.endTs = pt.ts;
      last.endIso = pt.iso;
      last.items.push(pt);
    } else {
      buckets.push({
        startTs: pt.ts,
        endTs: pt.ts,
        endIso: pt.iso,
        action: pt.action,
        items: [pt],
      });
    }
  }

  const trimmed = buckets.length > KB_MAX_CHECKPOINTS ? buckets.slice(-KB_MAX_CHECKPOINTS) : buckets;

  return trimmed.map((bucket, idx) => {
    const seq = idx + 1;
    const latest = bucket.items[bucket.items.length - 1]!;
    const verb =
      bucket.action === 'material_delete'
        ? '移入回收站'
        : bucket.action === 'material_update'
          ? '更新资料'
          : '入库资料';
    const summary =
      bucket.items.length > 1
        ? `${verb} ${bucket.items.length} 份（含「${latest.title}」）`
        : `${verb}「${latest.title}」${latest.category ? ` · ${latest.category}` : ''}`;
    return {
      seq,
      code: formatTraceCode({ kind: 'kb_checkpoint', seq }),
      at: bucket.endIso,
      action: bucket.action,
      title: bucket.items.length > 1 ? `知识库批量${verb}` : latest.title,
      summary: summary.slice(0, 160),
      highlightMaterialId: latest.materialId,
      count: bucket.items.length,
    };
  });
}
