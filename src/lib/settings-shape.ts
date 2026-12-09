// 设置里 kb 一栏的形状：知识库目录、手动分类、本机 Skill 文件夹、冲突与忽略名单、对话会话、任务元信息与板块展示规则等；读不懂时按空读取。
import { z } from 'zod';
import { sopViewPrefSchema, skillViewPrefSchema } from './board-filters';
import { CHAT_SESSION_LIMIT, chatSessionSchema } from './chat-sessions';
import { CONFLICT_LIMIT, conflictSchema } from './knowledge-conflict';
import { DEFAULT_PRIMARY_ENGINE, bridgeStateSchema } from './device-bridge';
import { SYNC_TOMBSTONE_LIMIT, syncTombstoneSchema } from './sync-tombstones';
import { tasksViewPrefSchema, WORKFLOW_STATUSES } from './task-tree';

export const viewPrefsSchema = z.object({
  tasks: tasksViewPrefSchema.optional(),
  playbooks: sopViewPrefSchema.optional(),
  skills: skillViewPrefSchema.optional(),
}).catch({}).default({});
export type ViewPrefs = z.infer<typeof viewPrefsSchema>;

export const kbShape = z.object({
  roots: z.array(z.string().max(200)).max(30).default([]),
  folders: z.array(z.string().max(130)).max(200).default([]),
  workspace: z.string().max(200).default(''),
  chat: z.array(z.object({ role: z.enum(['user', 'ai']), text: z.string() })).default([]),
  fixedAt: z.string().nullable().default(null),
  skillDirs: z.array(z.string().max(300)).max(20).default([]),
  dupOk: z.array(z.string().max(80)).max(500).default([]),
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
      updatedAt: z.string().max(40).nullable().optional(),
    }),
  ).catch({}).default({}),
  viewPrefs: viewPrefsSchema,
  systemDefaultSops: z.object({
    knowledge: z.string().uuid().optional(),
    sop: z.string().uuid().optional(),
    tasks: z.string().uuid().optional(),
  }).catch({}).default({}),
  bridge: bridgeStateSchema.catch({ devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE }).default({ devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE }),
}).catch({ roots: [], folders: [], workspace: '', chat: [], fixedAt: null, skillDirs: [], dupOk: [], conflicts: [], conflictChecked: {}, conflictMutedPairs: [], syncTombstones: [], chatSessions: [], mirrorEnabled: true, mirrorDir: '', mirrorSyncedAt: null, taskMeta: {}, viewPrefs: {}, systemDefaultSops: {}, bridge: { devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE } });
