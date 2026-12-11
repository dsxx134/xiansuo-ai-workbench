// 通用底座「任务到点自动激活」纯规则（零 IO、零业务场景硬编码）：
// - 显式开启（opt-in）且到达 Asia/Shanghai 排期窗口才允许派发；
// - 仅放行只读理解（未 ready）或普通工作步骤（kind === 'work' 且前置 ask 已满足）；
// - 遇到 publish/contact/spend、未答 ask、待决事项或未保存 SOP 改动一律停住交由人审；
// - 严格按 slotKey 幂等防重，失败后绝不自动重试，模型强制继承主引擎并拦截禁用降级模型。
import {
  DEFAULT_PRIMARY_ENGINE_MODEL,
  assertAllowedBridgeModel,
  isForbiddenBridgeModel,
  type PrimaryEngineConfig,
} from './device-bridge';
import {
  AUTO_ACTIVATION_RUN_LIMIT,
  DEFAULT_AUTO_ACTIVATION_SETTINGS,
  autoActivationRunSchema,
  autoActivationSettingsSchema,
  type AutoActivationRun,
  type AutoActivationSettings,
} from './settings-shape';
import type { WorkflowStatus } from './task-tree';
import {
  RISKY_KINDS,
  needsUnderstanding,
  pendingWork,
  taskAutoActivateSchema,
  type TaskAutoActivate,
  type TaskState,
} from './workbench-engine';

export {
  AUTO_ACTIVATION_RUN_LIMIT,
  DEFAULT_AUTO_ACTIVATION_SETTINGS,
  autoActivationRunSchema,
  autoActivationSettingsSchema,
  taskAutoActivateSchema,
  type AutoActivationRun,
  type AutoActivationSettings,
  type TaskAutoActivate,
};

export const AUTO_ACTIVATION_SCAN_INTERVAL_MS = 60_000;
export const AUTO_ACTIVATION_SKIP_WINDOW_MS = 5 * 60_000;
export const AUTO_ACTIVATION_DEFAULT_WINDOW_MS = 30 * 60_000;

export interface AutoActivationTaskCandidate {
  id: string;
  title?: string | undefined;
  state: TaskState;
  startAt?: string | null | undefined;
  workflowStatus?: WorkflowStatus | null | undefined;
  autoActivate?: Partial<TaskAutoActivate> | null | undefined;
}

export type AutoActivationSkipReason =
  | 'disabled'
  | 'sample'
  | 'terminal'
  | 'paused'
  | 'working'
  | 'active_job'
  | 'no_schedule'
  | 'not_due'
  | 'skipped_missed'
  | 'sop_dirty'
  | 'requires_human'
  | 'no_pending_step'
  | 'already_dispatched'
  | 'skipped_offline'
  | 'forbidden_model';

export type AutoActivationDecision =
  | {
      eligible: true;
      slotKey: string;
      taskId: string;
      actionKind: 'task_understand' | 'task_step';
      stepId: string;
      stepTitle: string;
      scheduleAt: string;
      targetDeviceId: string;
      agentId: string;
      model: string;
    }
  | {
      eligible: false;
      reason: AutoActivationSkipReason;
      detail: string;
      slotKey?: string | undefined;
      stepId?: string | undefined;
      scheduleAt?: string | undefined;
    };

const SHANGHAI_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHANGHAI_LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;

function isValidCalendarDate(y: number, m: number, d: number, hh: number, mm: number, ss: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
    return false;
  }
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

/**
 * 将排期时间按 Asia/Shanghai（+08:00）解析为 UTC 毫秒时间戳：
 * - YYYY-MM-DD 按当日 09:00:00+08:00 解析；
 * - YYYY-MM-DDTHH:mm[:ss] 按 +08:00 解析；
 * - 已带时区偏移或 Z 的 ISO 字符串原样解析。
 */
export function parseShanghaiDateTimeMs(raw: string | null | undefined): number | null {
  const s = (raw ?? '').trim();
  if (!s) return null;

  const dateOnly = SHANGHAI_DATE_ONLY_RE.exec(s);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    if (!isValidCalendarDate(y, m, d, 9, 0, 0)) return null;
    const ts = Date.parse(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T09:00:00+08:00`);
    return Number.isFinite(ts) ? ts : null;
  }

  const localDt = SHANGHAI_LOCAL_DT_RE.exec(s);
  if (localDt) {
    const y = Number(localDt[1]);
    const m = Number(localDt[2]);
    const d = Number(localDt[3]);
    const hh = Number(localDt[4]);
    const mm = Number(localDt[5]);
    const ss = localDt[6] ? Number(localDt[6]) : 0;
    if (!isValidCalendarDate(y, m, d, hh, mm, ss)) return null;
    const ssStr = localDt[6] ?? '00';
    const ts = Date.parse(`${localDt[1]}-${localDt[2]}-${localDt[3]}T${localDt[4]}:${localDt[5]}:${ssStr}+08:00`);
    return Number.isFinite(ts) ? ts : null;
  }

  if (TZ_SUFFIX_RE.test(s)) {
    const ts = Date.parse(s);
    return Number.isFinite(ts) ? ts : null;
  }

  return null;
}

export function buildAutoActivationSlotKey(taskId: string, stepId: string, scheduleAt: string): string {
  return `${taskId}:${stepId}:${scheduleAt}`.slice(0, 200);
}

function toStringSet(input: ReadonlySet<string> | readonly string[] | null | undefined): ReadonlySet<string> {
  if (!input) return new Set();
  return input instanceof Set ? input : new Set(input);
}

function resolveAutoActivateConfig(task: AutoActivationTaskCandidate): TaskAutoActivate | null {
  const raw = task.autoActivate !== undefined && task.autoActivate !== null ? task.autoActivate : task.state.autoActivate;
  if (!raw) return null;
  const parsed = taskAutoActivateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function hasBlockingRun(runs: readonly AutoActivationRun[], slotKey: string): boolean {
  return runs.some((r) => r.slotKey === slotKey && (r.status === 'dispatched' || r.status === 'failed'));
}

export function evaluateDueTaskActivation(
  task: AutoActivationTaskCandidate,
  nowMs: number,
  runs: readonly AutoActivationRun[],
  onlineDeviceIds: ReadonlySet<string> | readonly string[],
  primaryEngine: PrimaryEngineConfig | null | undefined,
  activeTaskIds: ReadonlySet<string> | readonly string[] = [],
): AutoActivationDecision {
  const cfg = resolveAutoActivateConfig(task);
  if (!cfg || !cfg.enabled) {
    return { eligible: false, reason: 'disabled', detail: '未开启到点自动激活' };
  }

  const s = task.state;
  if (s.sample) {
    return { eligible: false, reason: 'sample', detail: '示例任务不参与自动激活' };
  }

  if (s.status === 'done' || task.workflowStatus === 'done' || task.workflowStatus === 'canceled') {
    return { eligible: false, reason: 'terminal', detail: '任务已完成或已取消' };
  }

  if (s.paused || s.error) {
    return {
      eligible: false,
      reason: 'paused',
      detail: s.error ? '上次执行失败已暂停，绝不自动重试，需人工处理' : '任务当前暂停中，需人工恢复',
    };
  }

  if (s.working !== null) {
    return { eligible: false, reason: 'working', detail: '任务步骤正在执行中' };
  }

  const activeSet = toStringSet(activeTaskIds);
  if (activeSet.has(task.id)) {
    return { eligible: false, reason: 'active_job', detail: '该任务已有排队或执行中的外部作业' };
  }

  const scheduleAt = (task.startAt ?? '').trim();
  const startMs = parseShanghaiDateTimeMs(scheduleAt);
  if (!scheduleAt || startMs === null) {
    return { eligible: false, reason: 'no_schedule', detail: '缺少有效的开始排期（startAt）' };
  }

  if (nowMs < startMs) {
    return { eligible: false, reason: 'not_due', detail: '尚未到达排期开始时间', scheduleAt };
  }

  const maxWindowMs = cfg.missedPolicy === 'skip' ? AUTO_ACTIVATION_SKIP_WINDOW_MS : AUTO_ACTIVATION_DEFAULT_WINDOW_MS;
  if (nowMs - startMs > maxWindowMs) {
    return {
      eligible: false,
      reason: 'skipped_missed',
      detail: `已超过排期补跑窗口（${Math.round(maxWindowMs / 60_000)} 分钟），自动跳过`,
      slotKey: buildAutoActivationSlotKey(task.id, 'schedule', scheduleAt),
      scheduleAt,
    };
  }

  if (s.sopDirty) {
    return {
      eligible: false,
      reason: 'sop_dirty',
      detail: '步骤有未保存改动，需机主在工作台定版后再执行',
      scheduleAt,
    };
  }

  if (s.decisions.some((d) => !d.resolved) || s.status === 'waiting') {
    return {
      eligible: false,
      reason: 'requires_human',
      detail: '任务当前有待机主确认或补充的事项',
      slotKey: buildAutoActivationSlotKey(task.id, 'waiting', scheduleAt),
      scheduleAt,
    };
  }

  let actionKind: 'task_understand' | 'task_step';
  let stepId: string;
  let stepTitle: string;

  if (s.status === 'confirming' || s.status === 'draft') {
    if (needsUnderstanding(s)) {
      actionKind = 'task_understand';
      stepId = 'understand';
      stepTitle = '对齐理解与挑选 SOP';
    } else {
      return {
        eligible: false,
        reason: 'requires_human',
        detail: '任务理解已就绪，必须由机主本人在工作台确认后再开始执行',
        slotKey: buildAutoActivationSlotKey(task.id, 'confirm', scheduleAt),
        stepId: 'confirm',
        scheduleAt,
      };
    }
  } else if (s.status === 'running') {
    const nextStep = pendingWork(s) ?? s.steps.find((x) => x.status !== 'done') ?? null;
    if (!nextStep) {
      if (s.outputs.some((o) => o.held)) {
        return {
          eligible: false,
          reason: 'requires_human',
          detail: '所有步骤已完成，存在待机主确认收尾的占位成果',
          slotKey: buildAutoActivationSlotKey(task.id, 'wrapup', scheduleAt),
          stepId: 'wrapup',
          scheduleAt,
        };
      }
      return { eligible: false, reason: 'no_pending_step', detail: '没有待执行的下一步', scheduleAt };
    }

    if ((RISKY_KINDS as readonly string[]).includes(nextStep.kind) || nextStep.kind !== 'work') {
      return {
        eligible: false,
        reason: 'requires_human',
        detail: `步骤「${nextStep.title}」属于高风险动作（${nextStep.kind}），自动激活必须停住由机主确认`,
        slotKey: buildAutoActivationSlotKey(task.id, nextStep.id, scheduleAt),
        stepId: nextStep.id,
        scheduleAt,
      };
    }

    if (s.outputs.some((o) => o.stepId === nextStep.id)) {
      return {
        eligible: false,
        reason: 'requires_human',
        detail: `步骤「${nextStep.title}」已产出内容，等待机主验收`,
        slotKey: buildAutoActivationSlotKey(task.id, nextStep.id, scheduleAt),
        stepId: nextStep.id,
        scheduleAt,
      };
    }

    if (nextStep.status === 'todo' && nextStep.ask.trim()) {
      const askCheck = s.satisfiedAsks?.[nextStep.id];
      const hasCarriedQuestions = s.outputs.some((o) => o.held && !o.asked && o.questions.length > 0);
      const askSatisfied = askCheck?.mode === 'skip' && !hasCarriedQuestions;
      if (!askSatisfied) {
        return {
          eligible: false,
          reason: 'requires_human',
          detail: `步骤「${nextStep.title}」开始前需要机主补充信息`,
          slotKey: buildAutoActivationSlotKey(task.id, nextStep.id, scheduleAt),
          stepId: nextStep.id,
          scheduleAt,
        };
      }
    }

    actionKind = 'task_step';
    stepId = nextStep.id;
    stepTitle = nextStep.title;
  } else {
    return { eligible: false, reason: 'requires_human', detail: '当前任务状态不支持自动激活', scheduleAt };
  }

  const slotKey = buildAutoActivationSlotKey(task.id, stepId, scheduleAt);
  if (hasBlockingRun(runs, slotKey)) {
    return {
      eligible: false,
      reason: 'already_dispatched',
      detail: '该排期槽位已派发或失败记录过，绝不重复触发',
      slotKey,
      stepId,
      scheduleAt,
    };
  }

  const onlineSet = toStringSet(onlineDeviceIds);
  const preferredDeviceId = cfg.deviceId.trim();
  const primaryDeviceId = (primaryEngine?.deviceId ?? '').trim();
  const targetDeviceId =
    preferredDeviceId && onlineSet.has(preferredDeviceId)
      ? preferredDeviceId
      : primaryDeviceId && onlineSet.has(primaryDeviceId)
        ? primaryDeviceId
        : '';

  if (!targetDeviceId) {
    return {
      eligible: false,
      reason: 'skipped_offline',
      detail: '目标执行设备当前离线，待设备在线且仍在窗口内时再尝试',
      slotKey,
      stepId,
      scheduleAt,
    };
  }

  const rawModel = (primaryEngine?.model ?? '').trim();
  if (isForbiddenBridgeModel(rawModel)) {
    return {
      eligible: false,
      reason: 'forbidden_model',
      detail: `拒绝使用禁用模型「${rawModel}」：自动激活禁止降级到 hydrogen / flash`,
      slotKey,
      stepId,
      scheduleAt,
    };
  }

  let model: string;
  try {
    model = assertAllowedBridgeModel(rawModel || DEFAULT_PRIMARY_ENGINE_MODEL, DEFAULT_PRIMARY_ENGINE_MODEL);
  } catch (err) {
    return {
      eligible: false,
      reason: 'forbidden_model',
      detail: err instanceof Error ? err.message : '模型未通过安全策略校验',
      slotKey,
      stepId,
      scheduleAt,
    };
  }

  const agentId = (primaryEngine?.agentId ?? '').trim().slice(0, 80) || 'agy-app';
  return {
    eligible: true,
    slotKey,
    taskId: task.id,
    actionKind,
    stepId,
    stepTitle,
    scheduleAt,
    targetDeviceId,
    agentId,
    model,
  };
}

export function pruneActivationRuns(
  runs: readonly AutoActivationRun[],
  limit = AUTO_ACTIVATION_RUN_LIMIT,
): AutoActivationRun[] {
  const cap = Math.max(0, Math.floor(limit));
  if (cap === 0) return [];
  if (runs.length <= cap) return [...runs];

  const indexed = runs.map((run, idx) => {
    const ts = Date.parse(run.at);
    return { run, idx, ts: Number.isFinite(ts) ? ts : null };
  });
  if (indexed.some((x) => x.ts !== null)) {
    indexed.sort((a, b) => (b.ts ?? -1) - (a.ts ?? -1) || a.idx - b.idx);
    return indexed.slice(0, cap).map((x) => x.run);
  }
  return runs.slice(0, cap);
}
