// 跨设备 Session 生命周期、持久化锚点与四层级联判定纯规则（零 IO、零数据库改表）：
// - Level 0（业务实例复用）：同治理范围未完成任务复用既有任务卡与主 Session，新周期/不同范围才建新卡；
// - Level 1（任务主会话锚点）：以 `task:<taskId>:<deviceId>:<agentId>` 持久落盘于 `kb.sessionAnchors`，永不被 40 条 bridge.jobs 队列挤丢；
// - Level 2（受控分叉子会话）：同任务换设备/换 Agent、右侧显式「新对话」、L1→L2 母子扇出、跨板块流转均创建独立子会话并保留 parentConversationId 血缘；
// - Level 3（异常轮换与防并发竞态）：同任务退页重进/并发未回传 conversationId 绝不新开第二条会话；中止/超时默认复用原会话，仅损坏或显式请求换新时轮换并标旧会话 superseded/broken。
import { z } from 'zod';
import {
  activeJobForChat,
  activeJobForRevise,
  activeJobForStep,
  activeJobForUnderstand,
  latestConversationForTask,
  type BridgeJob,
} from './device-bridge';

export const SESSION_ANCHOR_LIMIT = 200;

export const AUDIT_SCOPE_VALUES = ['all', 'sop', 'skill', 'knowledge', 'tasks'] as const;
export type AuditScopeKey = (typeof AUDIT_SCOPE_VALUES)[number];

export const sessionAnchorKindSchema = z.enum([
  'task_primary',
  'task_runtime_fork',
  'task_side_chat',
  'board_chat',
]);
export type SessionAnchorKind = z.infer<typeof sessionAnchorKindSchema>;

export const sessionAnchorStatusSchema = z.enum(['active', 'superseded', 'broken']);
export type SessionAnchorStatus = z.infer<typeof sessionAnchorStatusSchema>;

export const sessionAnchorSchema = z.object({
  key: z.string().min(1).max(240),
  kind: sessionAnchorKindSchema.default('task_primary'),
  taskId: z.string().max(80).default(''),
  scope: z.string().max(120).default(''),
  chatSessionId: z.string().max(60).default(''),
  deviceId: z.string().max(80).default(''),
  agentId: z.string().max(80).default(''),
  conversationId: z.string().max(120).default(''),
  parentConversationId: z.string().max(120).default(''),
  parentTaskId: z.string().max(80).default(''),
  status: sessionAnchorStatusSchema.default('active'),
  reason: z.string().max(120).default(''),
  createdAt: z.string().max(40).default(''),
  lastUsedAt: z.string().max(40).default(''),
});
export type SessionAnchor = z.infer<typeof sessionAnchorSchema>;

export const SESSION_DECISION_MODES = [
  'reuse_active_job',
  'reuse_anchor',
  'fork_runtime',
  'fork_side_chat',
  'new_task_session',
  'new_board_session',
  'rotate_broken',
  'rotate_explicit',
] as const;
export type SessionDecisionMode = (typeof SESSION_DECISION_MODES)[number];

export type SessionCascadeIntent = 'task_understand' | 'task_step' | 'task_revise' | 'chat_turn';

export interface SessionCascadeInput {
  intent: SessionCascadeIntent;
  taskId?: string | null | undefined;
  stepId?: string | undefined;
  itemIndex?: number | undefined;
  scope?: string | undefined;
  chatSessionId?: string | undefined;
  isExplicitNewChat?: boolean | undefined;
  deviceId: string;
  agentId: string;
  forceFreshSession?: boolean | undefined;
  /** 若调用方显式要求不续跑（如 RemoteStepCard 选了「新开可见会话」） */
  explicitResumeConversationId?: string | null | undefined;
  parentTaskId?: string | null | undefined;
  originConversationId?: string | null | undefined;
  anchors: readonly SessionAnchor[];
  jobs: readonly BridgeJob[];
  chatSessions?: readonly { id: string; scope: string; conversationId?: string; deviceId?: string }[] | undefined;
}

export interface SessionCascadeDecision {
  mode: SessionDecisionMode;
  kind: SessionAnchorKind;
  anchorKey: string;
  resumeConversationId: string;
  parentConversationId: string;
  parentTaskId: string;
  existingActiveJob: BridgeJob | null;
  /** 同任务下存在仍在排队/运行中但尚未拿到 conversationId 的作业，防止并发拉起第二条空白会话 */
  waitForPendingConvJob: BridgeJob | null;
  reasonLabel: string;
}

export function isUsableConversationId(
  cid: string | null | undefined,
  idsToExclude: readonly (string | null | undefined)[] = [],
): boolean {
  const clean = (cid ?? '').trim();
  if (!clean) return false;
  for (const ex of idsToExclude) {
    if (ex && clean === ex.trim()) return false;
  }
  return true;
}

export function taskAnchorKey(taskId: string, deviceId: string, agentId: string): string {
  return `task:${taskId.trim()}:${deviceId.trim()}:${agentId.trim()}`.slice(0, 240);
}

export function chatAnchorKey(scope: string, chatSessionId: string, deviceId: string, agentId: string): string {
  return `chat:${scope.trim()}:${chatSessionId.trim()}:${deviceId.trim()}:${agentId.trim()}`.slice(0, 240);
}

function shortConv(cid: string): string {
  return cid.trim().slice(0, 8);
}

function findActiveAnchorByKey(anchors: readonly SessionAnchor[], key: string): SessionAnchor | null {
  return anchors.find((a) => a.key === key && a.status === 'active' && isUsableConversationId(a.conversationId, [a.taskId])) ?? null;
}

function findBrokenAnchorByKey(anchors: readonly SessionAnchor[], key: string): SessionAnchor | null {
  return anchors.find((a) => a.key === key && a.status === 'broken' && isUsableConversationId(a.conversationId, [a.taskId])) ?? null;
}

function findTaskPrimaryAnchor(anchors: readonly SessionAnchor[], taskId: string): SessionAnchor | null {
  return (
    anchors.find(
      (a) =>
        a.taskId === taskId &&
        a.kind === 'task_primary' &&
        a.status === 'active' &&
        isUsableConversationId(a.conversationId, [taskId]),
    ) ??
    anchors.find(
      (a) =>
        a.taskId === taskId &&
        (a.kind === 'task_primary' || a.kind === 'task_runtime_fork') &&
        isUsableConversationId(a.conversationId, [taskId]),
    ) ??
    null
  );
}

function findPendingConvJobForTask(
  jobs: readonly BridgeJob[],
  taskId: string,
  deviceId: string,
  agentId: string,
): BridgeJob | null {
  if (!taskId) return null;
  return (
    jobs.find(
      (j) =>
        j.taskId === taskId &&
        j.deviceId === deviceId &&
        j.agentId === agentId &&
        (j.kind === 'task_understand' || j.kind === 'task_step' || j.kind === 'task_revise') &&
        (j.status === 'queued' || j.status === 'running') &&
        !isUsableConversationId(j.conversationId, [j.taskId, j.id]),
    ) ?? null
  );
}

function findFallbackConvFromJobs(
  jobs: readonly BridgeJob[],
  taskId: string,
  deviceId: string,
  agentId: string,
): string {
  // 优先精确匹配同 taskId + 同 deviceId + 同 agentId 的历史有效会话
  const exact = jobs.find(
    (j) =>
      j.taskId === taskId &&
      j.deviceId === deviceId &&
      j.agentId === agentId &&
      j.kind !== 'l3_json' &&
      j.kind !== 'probe' &&
      j.status !== 'failed' &&
      isUsableConversationId(j.conversationId, [j.taskId, j.id]),
  );
  if (exact) return exact.conversationId.trim();
  const anySameRuntime = jobs.find(
    (j) =>
      j.taskId === taskId &&
      j.deviceId === deviceId &&
      j.agentId === agentId &&
      j.kind !== 'l3_json' &&
      j.kind !== 'probe' &&
      isUsableConversationId(j.conversationId, [j.taskId, j.id]),
  );
  if (anySameRuntime) return anySameRuntime.conversationId.trim();
  // 兼容旧数据未按 agentId 区分时的同设备会话
  if (agentId === 'agy-app') {
    const legacy = latestConversationForTask(jobs, taskId, deviceId);
    if (legacy && (!legacy.agentId || legacy.agentId === agentId)) {
      return legacy.conversationId.trim();
    }
  }
  return '';
}

/**
 * 唯一 Session 级联决策器：输入当前操作意图、持久锚点、桥接队列与父子信息，
 * 返回精确的「复用 / 级联分叉 / 新建 / 受控轮换」决定，覆盖全部 10 种边界情况。
 */
export function resolveSessionCascade(input: SessionCascadeInput): SessionCascadeDecision {
  const taskId = (input.taskId ?? '').trim();
  const scope = (input.scope ?? '').trim();
  const chatSessionId = (input.chatSessionId ?? '').trim();
  const deviceId = input.deviceId.trim();
  const agentId = input.agentId.trim();
  const parentTaskId = (input.parentTaskId ?? '').trim();
  const originConv = (input.originConversationId ?? '').trim();

  // 1. 幂等查重：相同活跃作业（queued / running）直接复用，彻底消灭退页重进二次派发
  let existingActiveJob: BridgeJob | null = null;
  if (input.intent === 'task_understand' && taskId) {
    existingActiveJob = activeJobForUnderstand(input.jobs, taskId);
  } else if (input.intent === 'task_step' && taskId && input.stepId) {
    existingActiveJob = activeJobForStep(input.jobs, taskId, input.stepId);
  } else if (input.intent === 'task_revise' && taskId && input.stepId && input.itemIndex !== undefined) {
    existingActiveJob = activeJobForRevise(input.jobs, taskId, input.stepId, input.itemIndex);
  } else if (input.intent === 'chat_turn' && scope) {
    existingActiveJob = activeJobForChat(input.jobs, scope, chatSessionId || undefined);
  }

  if (existingActiveJob) {
    const cid = isUsableConversationId(existingActiveJob.conversationId, [existingActiveJob.taskId, existingActiveJob.id])
      ? existingActiveJob.conversationId.trim()
      : existingActiveJob.resumeConversationId.trim();
    const isChat = input.intent === 'chat_turn';
    return {
      mode: 'reuse_active_job',
      kind: isChat ? (taskId ? 'task_side_chat' : 'board_chat') : 'task_primary',
      anchorKey: isChat && chatSessionId
        ? chatAnchorKey(scope, chatSessionId, deviceId, agentId)
        : taskId
          ? taskAnchorKey(taskId, deviceId, agentId)
          : chatAnchorKey(scope || 'global', chatSessionId || 'default', deviceId, agentId),
      resumeConversationId: cid,
      parentConversationId: existingActiveJob.parentConversationId ?? '',
      parentTaskId,
      existingActiveJob,
      waitForPendingConvJob: null,
      reasonLabel: cid ? `已接回进行中会话 ${shortConv(cid)}` : '已接回进行中的任务作业',
    };
  }

  // 2. 右侧对话流（任务旁路新对话 / 任务默认纠偏 / 非任务三板块对话）
  if (input.intent === 'chat_turn') {
    const isTaskScope = scope.startsWith('task:') || Boolean(taskId);
    const resolvedTaskId = taskId || (scope.startsWith('task:') ? scope.slice(5) : '');
    const sideKey = chatAnchorKey(scope || (resolvedTaskId ? `task:${resolvedTaskId}` : 'home'), chatSessionId || 'default', deviceId, agentId);
    const primaryAnchor = resolvedTaskId ? findTaskPrimaryAnchor(input.anchors, resolvedTaskId) : null;

    // 2a. 任务右侧：显式点击「新对话」→ 独立旁路子会话，绝不劫持任务主执行 Session
    if (isTaskScope && input.isExplicitNewChat) {
      return {
        mode: 'fork_side_chat',
        kind: 'task_side_chat',
        anchorKey: sideKey,
        resumeConversationId: '',
        parentConversationId: primaryAnchor?.conversationId ?? originConv,
        parentTaskId,
        existingActiveJob: null,
        waitForPendingConvJob: null,
        reasonLabel: '新建独立旁路对话（不覆盖主任务会话）',
      };
    }

    // 2b. 若当前 chatSessionId 已绑定过自己的锚点（含显式新开后继续追问、或非任务板块会话）
    const existingChatAnchor = findActiveAnchorByKey(input.anchors, sideKey);
    const brokenChatAnchor = findBrokenAnchorByKey(input.anchors, sideKey);
    if (input.forceFreshSession) {
      return {
        mode: 'rotate_explicit',
        kind: isTaskScope ? 'task_side_chat' : 'board_chat',
        anchorKey: sideKey,
        resumeConversationId: '',
        parentConversationId: existingChatAnchor?.conversationId || primaryAnchor?.conversationId || originConv,
        parentTaskId,
        existingActiveJob: null,
        waitForPendingConvJob: null,
        reasonLabel: '已按要求新开对话会话',
      };
    }
    if (existingChatAnchor) {
      return {
        mode: 'reuse_anchor',
        kind: existingChatAnchor.kind,
        anchorKey: sideKey,
        resumeConversationId: existingChatAnchor.conversationId,
        parentConversationId: existingChatAnchor.parentConversationId,
        parentTaskId,
        existingActiveJob: null,
        waitForPendingConvJob: null,
        reasonLabel: `续用原会话 ${shortConv(existingChatAnchor.conversationId)}`,
      };
    }
    if (brokenChatAnchor) {
      return {
        mode: 'rotate_broken',
        kind: isTaskScope ? 'task_side_chat' : 'board_chat',
        anchorKey: sideKey,
        resumeConversationId: '',
        parentConversationId: brokenChatAnchor.conversationId,
        parentTaskId,
        existingActiveJob: null,
        waitForPendingConvJob: null,
        reasonLabel: `原会话 ${shortConv(brokenChatAnchor.conversationId)} 已失效，自动轮换新会话`,
      };
    }

    // 2c. 兼容历史 chatSessions 上保存的 conversationId（同设备）
    const sessionBound = (input.chatSessions ?? []).find(
      (s) =>
        s.scope === scope &&
        s.id === chatSessionId &&
        isUsableConversationId(s.conversationId, [resolvedTaskId]) &&
        (!s.deviceId || s.deviceId === deviceId),
    );
    if (sessionBound?.conversationId) {
      return {
        mode: 'reuse_anchor',
        kind: isTaskScope ? 'task_side_chat' : 'board_chat',
        anchorKey: sideKey,
        resumeConversationId: sessionBound.conversationId.trim(),
        parentConversationId: primaryAnchor?.conversationId ?? originConv,
        parentTaskId,
        existingActiveJob: null,
        waitForPendingConvJob: null,
        reasonLabel: `续用原会话 ${shortConv(sessionBound.conversationId)}`,
      };
    }

    // 2d. 任务默认右侧对话（未点新对话且无独立旁路会话）→ 复用同设备同 Agent 任务主 Session
    if (isTaskScope && resolvedTaskId) {
      const sameRuntimeKey = taskAnchorKey(resolvedTaskId, deviceId, agentId);
      const sameRuntimeAnchor = findActiveAnchorByKey(input.anchors, sameRuntimeKey);
      const fallbackConv =
        sameRuntimeAnchor?.conversationId || findFallbackConvFromJobs(input.jobs, resolvedTaskId, deviceId, agentId);
      if (fallbackConv) {
        return {
          mode: 'reuse_anchor',
          kind: 'task_primary',
          anchorKey: sameRuntimeKey,
          resumeConversationId: fallbackConv,
          parentConversationId: sameRuntimeAnchor?.parentConversationId ?? '',
          parentTaskId,
          existingActiveJob: null,
          waitForPendingConvJob: null,
          reasonLabel: `续用任务主会话 ${shortConv(fallbackConv)}`,
        };
      }
      // 跨设备/换 Agent 在任务右侧聊天：建级联子会话，不覆盖主设备锚点
      if (primaryAnchor) {
        return {
          mode: 'fork_runtime',
          kind: 'task_runtime_fork',
          anchorKey: sameRuntimeKey,
          resumeConversationId: '',
          parentConversationId: primaryAnchor.conversationId,
          parentTaskId,
          existingActiveJob: null,
          waitForPendingConvJob: null,
          reasonLabel: '切换运行环境，新建级联子会话',
        };
      }
    }

    // 2e. 非任务板块首次对话 / 跨板块流转新建会话
    return {
      mode: 'new_board_session',
      kind: isTaskScope ? 'task_side_chat' : 'board_chat',
      anchorKey: sideKey,
      resumeConversationId: '',
      parentConversationId: originConv,
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: originConv ? `由会话 ${shortConv(originConv)} 跨板块流转新建` : '新建板块对话会话',
    };
  }

  // 3. 任务主执行流（对齐理解 / 步骤执行 / 单卡改写）
  const key = taskAnchorKey(taskId, deviceId, agentId);
  const exactActive = findActiveAnchorByKey(input.anchors, key);
  const exactBroken = findBrokenAnchorByKey(input.anchors, key);
  const anyTaskPrimary = findTaskPrimaryAnchor(input.anchors, taskId);
  const isDifferentRuntime = Boolean(anyTaskPrimary && (anyTaskPrimary.deviceId !== deviceId || anyTaskPrimary.agentId !== agentId));
  const kind: SessionAnchorKind = isDifferentRuntime ? 'task_runtime_fork' : 'task_primary';

  // 3a. 边界 4：同任务同运行环境有刚派发但尚未回传 conversationId 的活跃作业 → 防止并发拉起第二条会话
  const pendingConvJob = findPendingConvJobForTask(input.jobs, taskId, deviceId, agentId);
  if (pendingConvJob && !input.forceFreshSession) {
    return {
      mode: 'reuse_active_job',
      kind,
      anchorKey: key,
      resumeConversationId: '',
      parentConversationId: anyTaskPrimary?.conversationId ?? originConv,
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: pendingConvJob,
      reasonLabel: '正在等待同任务首条会话就绪，避免并发重开',
    };
  }

  // 3b. 显式要求「新开会话重跑」
  if (input.forceFreshSession || input.explicitResumeConversationId === '') {
    const prevCid =
      exactActive?.conversationId ||
      exactBroken?.conversationId ||
      findFallbackConvFromJobs(input.jobs, taskId, deviceId, agentId) ||
      anyTaskPrimary?.conversationId ||
      '';
    return {
      mode: 'rotate_explicit',
      kind,
      anchorKey: key,
      resumeConversationId: '',
      parentConversationId: prevCid,
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: prevCid ? `手动换新会话（接替 ${shortConv(prevCid)}）` : '新建任务执行会话',
    };
  }

  // 3c. 显式传入了有效续跑 conversationId（例如用户在高级设置手动指定）
  if (isUsableConversationId(input.explicitResumeConversationId, [taskId])) {
    const cid = input.explicitResumeConversationId!.trim();
    return {
      mode: 'reuse_anchor',
      kind,
      anchorKey: key,
      resumeConversationId: cid,
      parentConversationId: exactActive?.parentConversationId ?? '',
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: `续用原会话 ${shortConv(cid)}`,
    };
  }

  // 3d. 命中持久化健康锚点（中止/超时重试同样默认走这里，免重读资料）
  if (exactActive) {
    return {
      mode: 'reuse_anchor',
      kind: exactActive.kind,
      anchorKey: key,
      resumeConversationId: exactActive.conversationId,
      parentConversationId: exactActive.parentConversationId,
      parentTaskId: exactActive.parentTaskId || parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: `续用原会话 ${shortConv(exactActive.conversationId)}`,
    };
  }

  // 3e. 同运行环境原会话已损坏/被删除 → 自动受控轮换新会话并挂血缘
  if (exactBroken) {
    return {
      mode: 'rotate_broken',
      kind,
      anchorKey: key,
      resumeConversationId: '',
      parentConversationId: exactBroken.conversationId,
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: `原会话 ${shortConv(exactBroken.conversationId)} 已失效，自动换新会话`,
    };
  }

  // 3f. 兼容旧数据：尚未写入 sessionAnchors 但 bridge.jobs 里仍有同设备同 Agent 有效会话
  const fallbackConv = findFallbackConvFromJobs(input.jobs, taskId, deviceId, agentId);
  if (fallbackConv) {
    return {
      mode: 'reuse_anchor',
      kind,
      anchorKey: key,
      resumeConversationId: fallbackConv,
      parentConversationId: isDifferentRuntime ? anyTaskPrimary?.conversationId ?? '' : '',
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: `续用原会话 ${shortConv(fallbackConv)}`,
    };
  }

  // 3g. 同任务切换设备或换 Agent（主会话在别的运行环境上）→ 建级联子会话，不动原主锚点
  if (isDifferentRuntime && anyTaskPrimary) {
    return {
      mode: 'fork_runtime',
      kind: 'task_runtime_fork',
      anchorKey: key,
      resumeConversationId: '',
      parentConversationId: anyTaskPrimary.conversationId,
      parentTaskId,
      existingActiveJob: null,
      waitForPendingConvJob: null,
      reasonLabel: `切换设备/引擎，从 ${shortConv(anyTaskPrimary.conversationId)} 分叉子会话`,
    };
  }

  // 3h. 首次执行 / L2 独立子任务 / 新周期任务 → 全新主 Session（L2 记录 parentTaskId 血缘）
  const parentTaskConv = parentTaskId ? findTaskPrimaryAnchor(input.anchors, parentTaskId)?.conversationId ?? '' : '';
  return {
    mode: 'new_task_session',
    kind: 'task_primary',
    anchorKey: key,
    resumeConversationId: '',
    parentConversationId: parentTaskConv || originConv,
    parentTaskId,
    existingActiveJob: null,
    waitForPendingConvJob: null,
    reasonLabel: parentTaskId ? 'L2 子任务独立会话（不污染母任务）' : '新建任务主会话',
  };
}

/**
 * 写入或更新持久化会话锚点（按 key 替换或新增，同一 key 出现新 conversationId 时把旧记录标为 superseded 保留血缘，LRU 截断至 200 条）。
 */
export function upsertSessionAnchor(
  anchors: readonly SessionAnchor[],
  entry: {
    key: string;
    kind: SessionAnchorKind;
    taskId?: string | undefined;
    scope?: string | undefined;
    chatSessionId?: string | undefined;
    deviceId: string;
    agentId: string;
    conversationId: string;
    parentConversationId?: string | undefined;
    parentTaskId?: string | undefined;
    reason?: string | undefined;
    nowIso?: string | undefined;
  },
  limit = SESSION_ANCHOR_LIMIT,
): SessionAnchor[] {
  const cid = entry.conversationId.trim();
  if (!isUsableConversationId(cid, [entry.taskId])) return [...anchors];
  const now = entry.nowIso || new Date().toISOString();
  const prevSameKey = anchors.find((a) => a.key === entry.key && a.status === 'active');

  const next: SessionAnchor[] = [];
  let updatedExisting = false;
  for (const a of anchors) {
    if (a.key === entry.key && a.conversationId === cid) {
      next.push({
        ...a,
        status: 'active',
        ...(entry.parentConversationId ? { parentConversationId: entry.parentConversationId } : {}),
        ...(entry.reason ? { reason: entry.reason.slice(0, 120) } : {}),
        lastUsedAt: now,
      });
      updatedExisting = true;
    } else if (a.key === entry.key && a.status === 'active' && a.conversationId !== cid) {
      next.push({
        ...a,
        status: 'superseded',
        reason: a.reason || '已由新会话接替',
        lastUsedAt: a.lastUsedAt || now,
      });
    } else {
      next.push(a);
    }
  }

  if (!updatedExisting) {
    const parentCid =
      (entry.parentConversationId ?? '').trim() ||
      (prevSameKey && prevSameKey.conversationId !== cid ? prevSameKey.conversationId : '');
    next.unshift({
      key: entry.key.slice(0, 240),
      kind: entry.kind,
      taskId: (entry.taskId ?? '').slice(0, 80),
      scope: (entry.scope ?? '').slice(0, 120),
      chatSessionId: (entry.chatSessionId ?? '').slice(0, 60),
      deviceId: entry.deviceId.slice(0, 80),
      agentId: entry.agentId.slice(0, 80),
      conversationId: cid.slice(0, 120),
      parentConversationId: parentCid.slice(0, 120),
      parentTaskId: (entry.parentTaskId ?? '').slice(0, 80),
      status: 'active',
      reason: (entry.reason ?? '').slice(0, 120),
      createdAt: now,
      lastUsedAt: now,
    });
  }

  // 活跃锚点优先保留，按 lastUsedAt 降序 LRU 截断
  const active = next
    .filter((a) => a.status === 'active')
    .sort((a, b) => (b.lastUsedAt || b.createdAt).localeCompare(a.lastUsedAt || a.createdAt));
  const inactive = next
    .filter((a) => a.status !== 'active')
    .sort((a, b) => (b.lastUsedAt || b.createdAt).localeCompare(a.lastUsedAt || a.createdAt));
  return [...active, ...inactive].slice(0, Math.max(10, limit));
}

export function markSessionAnchorStatus(
  anchors: readonly SessionAnchor[],
  conversationId: string,
  status: SessionAnchorStatus,
  reason = '',
): SessionAnchor[] {
  const cid = conversationId.trim();
  if (!cid) return [...anchors];
  return anchors.map((a) =>
    a.conversationId === cid
      ? { ...a, status, ...(reason ? { reason: reason.slice(0, 120) } : {}) }
      : a,
  );
}

export function auditScopeKey(board?: 'sop' | 'skill' | 'knowledge' | 'tasks' | null): AuditScopeKey {
  return board ?? 'all';
}

const LEGACY_SCOPE_TAG: Record<AuditScopeKey, RegExp> = {
  all: /^工作台健康修复（|全工作台|四板块健康修复/,
  sop: /工作台健康修复·业务\s*SOP|「业务\s*SOP」低分自检/,
  skill: /工作台健康修复·Skill|「Skill」低分自检/,
  knowledge: /工作台健康修复·知识库与偏好|「知识库与偏好」低分自检/,
  tasks: /工作台健康修复·任务与执行|「任务与执行」低分自检|排期健康修复/,
};

export interface GovernanceTaskCandidate {
  id: string;
  title: string;
  updated_at?: string | undefined;
  state: {
    status?: string | undefined;
    sample?: boolean | undefined;
    playbookId?: string | null | undefined;
    input?: string | undefined;
  };
}

function inferLegacyAuditScope(t: GovernanceTaskCandidate): AuditScopeKey | null {
  const inputHead = (t.state.input ?? '').slice(0, 400);
  if (/「全工作台四板块」|本次目标范围：全工作台/.test(inputHead)) return 'all';
  if (/「业务\s*SOP」|本次目标范围：业务\s*SOP/.test(inputHead)) return 'sop';
  if (/「Skill」|本次目标范围：Skill/.test(inputHead)) return 'skill';
  if (/「知识库与偏好」|本次目标范围：知识库与偏好/.test(inputHead)) return 'knowledge';
  if (/「任务与执行」|本次目标范围：任务与执行/.test(inputHead)) return 'tasks';

  const title = t.title.trim();
  if (LEGACY_SCOPE_TAG.sop.test(title)) return 'sop';
  if (LEGACY_SCOPE_TAG.skill.test(title)) return 'skill';
  if (LEGACY_SCOPE_TAG.knowledge.test(title)) return 'knowledge';
  if (LEGACY_SCOPE_TAG.tasks.test(title)) return 'tasks';
  if (LEGACY_SCOPE_TAG.all.test(title)) return 'all';
  return null;
}

/**
 * 边界 1（治理任务幂等复用）：查找同一治理范围下尚未完成、未取消的活跃健康修复任务（最新优先）。
 * 同时兼容历史已创建的治理卡（即使 AI 对齐理解时改写了标题，也能通过 taskMeta.auditScope / state.input / auditSopId 精准命中）。
 */
export function findActiveGovernanceTask<T extends GovernanceTaskCandidate>(
  tasks: readonly T[],
  taskMeta: Record<string, { workflowStatus?: string | null | undefined; auditScope?: string | null | undefined } | undefined>,
  auditSopId: string | null | undefined,
  board?: 'sop' | 'skill' | 'knowledge' | 'tasks' | null,
): T | null {
  const scope = auditScopeKey(board);
  const hits = tasks.filter((t) => {
    if (t.state.sample) return false;
    if (t.state.status === 'done') return false;
    const meta = taskMeta[t.id];
    if (meta?.workflowStatus === 'done' || meta?.workflowStatus === 'canceled') return false;
    if (meta?.auditScope) {
      return meta.auditScope === scope;
    }
    const matchesSop = Boolean(auditSopId && t.state.playbookId === auditSopId);
    const inferred = inferLegacyAuditScope(t);
    if (inferred) {
      return inferred === scope && (matchesSop || /健康修复|健康治理/.test(t.title) || /工作台健康治理与提分/.test(t.state.input ?? ''));
    }
    // 绑定了《工作台健康治理与提分》SOP 且未显式限定单板块的活跃治理任务，默认归属全工作台修复
    return scope === 'all' && matchesSop;
  });
  if (!hits.length) return null;
  return [...hits].sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))[0] ?? null;
}

/**
 * 为前端卡片生成简明会话血缘提示文案（如 `续用原会话 07e8ed88` / `新建会话 · 切换设备`）。
 */
export function formatJobSessionBadge(job: Pick<BridgeJob, 'conversationId' | 'resumeConversationId' | 'sessionMode' | 'sessionReason'> | null | undefined): string {
  if (!job) return '';
  if (job.sessionReason?.trim()) return job.sessionReason.trim();
  const cid = job.conversationId.trim() || job.resumeConversationId.trim();
  if (job.sessionMode === 'reuse_anchor' || job.sessionMode === 'reuse_active_job' || job.resumeConversationId.trim()) {
    return cid ? `续用原会话 ${shortConv(cid)}` : '续用原会话';
  }
  if (job.sessionMode === 'fork_runtime') return '切换运行环境 · 新建子会话';
  if (job.sessionMode === 'fork_side_chat') return '独立旁路对话';
  if (job.sessionMode === 'rotate_broken') return '原会话失效 · 已换新会话';
  if (job.sessionMode === 'rotate_explicit') return '已手动新开会话';
  return cid ? `会话 ${shortConv(cid)}` : '';
}
