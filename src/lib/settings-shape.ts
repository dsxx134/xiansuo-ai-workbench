// 设置里 kb 一栏的形状：知识库目录、手动分类、本机 Skill 文件夹、冲突与忽略名单、对话会话、任务元信息与板块展示规则等；读不懂时按空读取。
import { z } from 'zod';
import { sopViewPrefSchema, skillViewPrefSchema } from './board-filters';
import { CHAT_SESSION_LIMIT, chatSessionSchema } from './chat-sessions';
import { CONFLICT_LIMIT, conflictSchema } from './knowledge-conflict';
import { DEFAULT_PRIMARY_ENGINE, bridgeStateSchema } from './device-bridge';
import { SESSION_ANCHOR_LIMIT, sessionAnchorSchema } from './session-cascade';
import { SYNC_TOMBSTONE_LIMIT, syncTombstoneSchema } from './sync-tombstones';
import { tasksViewPrefSchema, WORKFLOW_STATUSES } from './task-tree';

export const viewPrefsSchema = z.object({
  tasks: tasksViewPrefSchema.optional(),
  playbooks: sopViewPrefSchema.optional(),
  skills: skillViewPrefSchema.optional(),
}).catch({}).default({});
export type ViewPrefs = z.infer<typeof viewPrefsSchema>;

export const REPLAY_LOG_LIMIT = 120;
export const AUTO_ACTIVATION_RUN_LIMIT = 200;
export const OWNER_NOTIFY_LOG_LIMIT = 100;
export const OWNER_NOTIFY_PENDING_LIMIT = 40;

export const replayLogEntrySchema = z.object({
  code: z.string().min(4).max(60),
  board: z.enum(['task', 'tasks', 'playbooks', 'materials']),
  action: z.string().max(60).default(''),
  summary: z.string().max(200).default(''),
  targetId: z.string().max(80).default(''),
  at: z.string().max(40).default(''),
  /** 极简 RFC 6902 / 元数据补丁载荷（单条严格控量） */
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type ReplayLogEntry = z.infer<typeof replayLogEntrySchema>;

export const autoActivationRunSchema = z.object({
  slotKey: z.string().min(1).max(200),
  taskId: z.string().max(80),
  stepId: z.string().max(80).default(''),
  scheduleAt: z.string().max(40).default(''),
  status: z.enum(['dispatched', 'skipped_offline', 'skipped_missed', 'skipped_human', 'failed']),
  jobId: z.string().max(80).default(''),
  reason: z.string().max(240).default(''),
  at: z.string().max(40).default(''),
});
export type AutoActivationRun = z.infer<typeof autoActivationRunSchema>;

export const autoActivationSettingsSchema = z.object({
  runs: z.array(autoActivationRunSchema).max(AUTO_ACTIVATION_RUN_LIMIT).catch([]).default([]),
  lastScanAt: z.string().max(40).default(''),
});
export type AutoActivationSettings = z.infer<typeof autoActivationSettingsSchema>;

export const ownerNotifyChannelSchema = z.object({
  feishuBot: z.object({
    enabled: z.boolean().default(true),
    targetOpenId: z.string().max(120).default(''),
  }).catch({ enabled: true, targetOpenId: '' }).default({ enabled: true, targetOpenId: '' }),
  desktop: z.object({
    enabled: z.boolean().default(true),
  }).catch({ enabled: true }).default({ enabled: true }),
  webhook: z.object({
    enabled: z.boolean().default(false),
    platform: z.enum(['feishu_webhook', 'dingtalk', 'wecom', 'generic']).default('generic'),
    url: z.string().max(500).default(''),
  }).catch({ enabled: false, platform: 'generic', url: '' }).default({ enabled: false, platform: 'generic', url: '' }),
});

export const ownerNotifyPendingSchema = z.object({
  id: z.string().max(80),
  kind: z.enum(['needs_review', 'needs_input', 'step_failed', 'task_done', 'test']),
  taskId: z.string().max(80).default(''),
  stepId: z.string().max(80).default(''),
  title: z.string().max(140),
  body: z.string().max(400),
  url: z.string().max(400).default(''),
  channels: z.object({
    feishuBot: z.boolean().default(false),
    desktop: z.boolean().default(false),
    webhook: z.boolean().default(false),
  }),
  feishuOpenId: z.string().max(120).default(''),
  webhookUrl: z.string().max(500).default(''),
  webhookPlatform: z.enum(['feishu_webhook', 'dingtalk', 'wecom', 'generic']).default('generic'),
  createdAt: z.string().max(40).default(''),
});
export type OwnerNotifyPending = z.infer<typeof ownerNotifyPendingSchema>;

export const ownerNotifyLogSchema = z.object({
  id: z.string().max(80),
  kind: z.enum(['needs_review', 'needs_input', 'step_failed', 'task_done', 'test']),
  taskId: z.string().max(80).default(''),
  stepId: z.string().max(80).default(''),
  title: z.string().max(140).default(''),
  status: z.enum(['queued', 'sent', 'failed', 'skipped']),
  channels: z.array(z.string().max(30)).max(6).catch([]).default([]),
  error: z.string().max(240).default(''),
  at: z.string().max(40).default(''),
});
export type OwnerNotifyLog = z.infer<typeof ownerNotifyLogSchema>;

export const ownerNotifySettingsSchema = z.object({
  enabled: z.boolean().default(false),
  notifyOnTaskDone: z.boolean().default(false),
  channels: ownerNotifyChannelSchema.catch({
    feishuBot: { enabled: true, targetOpenId: '' },
    desktop: { enabled: true },
    webhook: { enabled: false, platform: 'generic', url: '' },
  }).default({
    feishuBot: { enabled: true, targetOpenId: '' },
    desktop: { enabled: true },
    webhook: { enabled: false, platform: 'generic', url: '' },
  }),
  quietHours: z.object({
    enabled: z.boolean().default(false),
    start: z.string().regex(/^\d{2}:\d{2}$/).default('23:30'),
    end: z.string().regex(/^\d{2}:\d{2}$/).default('07:30'),
  }).catch({ enabled: false, start: '23:30', end: '07:30' }).default({ enabled: false, start: '23:30', end: '07:30' }),
  pending: z.array(ownerNotifyPendingSchema).max(OWNER_NOTIFY_PENDING_LIMIT).catch([]).default([]),
  logs: z.array(ownerNotifyLogSchema).max(OWNER_NOTIFY_LOG_LIMIT).catch([]).default([]),
});
export type OwnerNotifySettings = z.infer<typeof ownerNotifySettingsSchema>;

export const DEFAULT_AUTO_ACTIVATION_SETTINGS: AutoActivationSettings = { runs: [], lastScanAt: '' };
export const DEFAULT_OWNER_NOTIFY_SETTINGS: OwnerNotifySettings = {
  enabled: false,
  notifyOnTaskDone: false,
  channels: {
    feishuBot: { enabled: true, targetOpenId: '' },
    desktop: { enabled: true },
    webhook: { enabled: false, platform: 'generic', url: '' },
  },
  quietHours: { enabled: false, start: '23:30', end: '07:30' },
  pending: [],
  logs: [],
};

export const kbShape = z.object({
  roots: z.array(z.string().max(200)).max(30).catch([]).default([]),
  folders: z.array(z.string().max(130)).max(200).catch([]).default([]),
  workspace: z.string().max(200).catch('').default(''),
  chat: z.array(z.object({ role: z.enum(['user', 'ai']), text: z.string() })).catch([]).default([]),
  fixedAt: z.string().nullable().catch(null).default(null),
  skillDirs: z.array(z.string().max(300)).max(20).catch([]).default([]),
  dupOk: z.array(z.string().max(80)).max(500).catch([]).default([]),
  conflicts: z.array(conflictSchema).max(CONFLICT_LIMIT).catch([]).default([]),
  conflictChecked: z.record(z.string().max(80), z.string().max(40)).catch({}).default({}),
  conflictMutedPairs: z.array(z.string().max(180)).max(200).catch([]).default([]),
  syncTombstones: z.array(syncTombstoneSchema).max(SYNC_TOMBSTONE_LIMIT).catch([]).default([]),
  chatSessions: z.array(chatSessionSchema).max(CHAT_SESSION_LIMIT).catch([]).default([]),
  mirrorEnabled: z.boolean().catch(true).default(true),
  mirrorDir: z.string().max(400).catch('').default(''),
  mirrorSyncedAt: z.string().nullable().catch(null).default(null),
  taskMeta: z.record(
    z.string().max(80),
    z.object({
      parentId: z.string().uuid().nullable().optional(),
      startAt: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/).nullable().optional(),
      dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/).nullable().optional(),
      workflowStatus: z.enum(WORKFLOW_STATUSES).nullable().optional(),
      fanOutOrigin: z.object({
        sourceTaskId: z.string().uuid(),
        sourceStepId: z.string().min(1).max(80),
        sourceItemId: z.string().min(1).max(80),
      }).nullable().optional(),
      autoActivate: z.object({
        enabled: z.boolean().default(false),
        missedPolicy: z.enum(['run_within_30m', 'skip']).default('run_within_30m'),
        deviceId: z.string().max(80).default(''),
      }).nullable().optional(),
      auditScope: z.enum(['all', 'sop', 'skill', 'knowledge', 'tasks']).nullable().optional(),
      updatedAt: z.string().max(40).nullable().optional(),
    }),
  ).catch({}).default({}),
  viewPrefs: viewPrefsSchema,
  systemDefaultSops: z.object({
    knowledge: z.string().uuid().optional(),
    sop: z.string().uuid().optional(),
    tasks: z.string().uuid().optional(),
    audit: z.string().uuid().optional(),
  }).catch({}).default({}),
  bridge: bridgeStateSchema.catch({ devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE }).default({ devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE }),
  sessionAnchors: z.array(sessionAnchorSchema).max(SESSION_ANCHOR_LIMIT).catch([]).default([]),
  replayLog: z.array(replayLogEntrySchema).max(REPLAY_LOG_LIMIT).catch([]).default([]),
  autoActivation: autoActivationSettingsSchema.catch(DEFAULT_AUTO_ACTIVATION_SETTINGS).default(DEFAULT_AUTO_ACTIVATION_SETTINGS),
  ownerNotify: ownerNotifySettingsSchema.catch(DEFAULT_OWNER_NOTIFY_SETTINGS).default(DEFAULT_OWNER_NOTIFY_SETTINGS),
}).catch({ roots: [], folders: [], workspace: '', chat: [], fixedAt: null, skillDirs: [], dupOk: [], conflicts: [], conflictChecked: {}, conflictMutedPairs: [], syncTombstones: [], chatSessions: [], mirrorEnabled: true, mirrorDir: '', mirrorSyncedAt: null, taskMeta: {}, viewPrefs: {}, systemDefaultSops: {}, bridge: { devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE }, sessionAnchors: [], replayLog: [], autoActivation: DEFAULT_AUTO_ACTIVATION_SETTINGS, ownerNotify: DEFAULT_OWNER_NOTIFY_SETTINGS });

export type KbSettings = z.infer<typeof kbShape>;

// 仅覆盖跨端同步的持久化资产切片，排除高频本地/运行态（bridge、chatSessions、viewPrefs、mirrorSyncedAt），避免心跳误触云端同步风暴。
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(',')}}`;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x811c9dc5);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function syncedKbSignature(kb: KbSettings): string {
  const pe = kb.bridge.primaryEngine;
  const payload = {
    folders: [...kb.folders].sort(),
    dupOk: [...kb.dupOk].sort(),
    conflictMutedPairs: [...kb.conflictMutedPairs].sort(),
    conflicts: kb.conflicts.map((c) => ({
      id: c.id,
      status: c.status,
      keep: c.keep ?? '',
      at: c.at ?? '',
    })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    syncTombstones: kb.syncTombstones.map((t) => `${t.kind}:${t.id}:${t.deletedAt}`).sort(),
    taskMeta: kb.taskMeta,
    primaryEngine: {
      mode: pe.mode,
      deviceHostname: pe.deviceHostname,
      agentId: pe.agentId,
      model: pe.model,
      strictNoFallback: pe.strictNoFallback,
      updatedAt: pe.updatedAt,
    },
  };
  return `kb2:${fnv1aHex(stableStringify(payload))}:${kb.folders.length}:${kb.conflicts.length}:${kb.syncTombstones.length}:${Object.keys(kb.taskMeta).length}:${pe.mode}`;
}
