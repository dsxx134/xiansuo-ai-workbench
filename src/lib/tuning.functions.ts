// 调优意见、记忆结算与四板块自检处置的薄适配服务端函数：校验登录态与入参后全部委托给 TuningStore / WorkbenchAudit。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { MEMORY_CATEGORIES } from './memory-preferences';
import { requireUser } from './require-user';
import { TUNE_TARGETS } from './tuning';

const settleTuningItemInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('confirm'),
    id: z.string().uuid(),
    rule: z.string().trim().min(2).max(600).optional(),
    category: z.enum(MEMORY_CATEGORIES).optional(),
  }),
  z.object({
    action: z.literal('dismiss'),
    id: z.string().uuid(),
  }),
  z.object({
    action: z.literal('restore'),
    id: z.string().uuid(),
  }),
  z.object({
    action: z.literal('toggle'),
    id: z.string().uuid(),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal('retarget'),
    id: z.string().uuid(),
    target: z.enum(TUNE_TARGETS),
    targetRef: z.string().max(300).default(''),
    rule: z.string().trim().min(2).max(600).optional(),
    stepId: z.string().max(120).optional(),
    stepTitle: z.string().max(120).optional(),
    playbookId: z.string().uuid().nullable().optional(),
    playbookTitle: z.string().max(120).optional(),
  }),
  z.object({
    action: z.literal('apply'),
    id: z.string().uuid(),
    rule: z.string().trim().min(2).max(600).optional(),
    newSkillName: z.string().trim().min(1).max(60).optional(),
    knowledgeCategory: z.string().max(130).optional(),
  }),
  z.object({
    action: z.literal('adopt_to_sop'),
    id: z.string().uuid(),
    playbookId: z.string().uuid().optional(),
    newSopTitle: z.string().trim().min(1).max(120).optional(),
    rule: z.string().trim().min(2).max(600).optional(),
    category: z.enum(MEMORY_CATEGORIES).optional(),
  }),
  z.object({
    action: z.literal('convert_to_skill'),
    id: z.string().uuid(),
    skillName: z.string().trim().min(1).max(60).optional(),
    rule: z.string().trim().min(2).max(600).optional(),
    overwrite: z.boolean().default(false),
  }),
]);

// 统一调优结算入口（确认 / 忽略 / 恢复 / 启停 / 改去向 / 写回知识库或 Skill / 写回 SOP / 转为 Skill）。
export const settleTuningItemFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => settleTuningItemInputSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { settleTuningItem } = await import('./tuning-store.server');
    return settleTuningItem(context.supabase, context.userId, data);
  });

// 改一条意见的去向和文字（还没生效，只是改提议）。
export const retargetTuning = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().uuid(),
        target: z.enum(TUNE_TARGETS),
        targetRef: z.string().max(300).default(''),
        rule: z.string().trim().min(2).max(600).optional(),
        stepId: z.string().max(120).optional(),
        stepTitle: z.string().max(120).optional(),
        playbookId: z.string().uuid().nullable().optional(),
        playbookTitle: z.string().max(120).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { settleTuningItem } = await import('./tuning-store.server');
    const res = await settleTuningItem(context.supabase, context.userId, { action: 'retarget', ...data });
    return res.memory;
  });

// 机主确认后，把这条增量写进知识库（优先复用/更新）、追加到存量 Skill，或直接新建为一个增量 Skill。
export const applyTuning = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().uuid(),
        rule: z.string().trim().min(2).max(600).optional(),
        newSkillName: z.string().trim().min(1).max(60).optional(),
        knowledgeCategory: z.string().max(130).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { settleTuningItem } = await import('./tuning-store.server');
    const res = await settleTuningItem(context.supabase, context.userId, { action: 'apply', ...data });
    return { memory: res.memory, where: res.where ?? '' };
  });

// 自检页/板块横幅一键操作（仅机主主动点击触发）：单步 SOP 转为通用 Skill。
export const convertAuditSopToSkillFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        playbookId: z.string().uuid(),
        skillName: z.string().max(120).optional(),
        removeSop: z.boolean().default(false),
        overwrite: z.boolean().default(false),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { convertAuditSopToSkill } = await import('./workbench-audit.server');
    return convertAuditSopToSkill({ db: context.supabase, userId: context.userId }, data);
  });

// 自检页/任务板块横幅一键操作（仅机主主动点击触发）：释放超时锁或将滞留草稿任务归档为已取消。
export const cleanupStaleTasksFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(50),
        mode: z.enum(['release_lock', 'archive']),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { cleanupStaleTasks } = await import('./workbench-audit.server');
    return cleanupStaleTasks({ db: context.supabase, userId: context.userId }, data);
  });

// 一条意见的来龙去脉：它来自哪句原话，那句话前后还说了什么（同一件事同一步里的一条线）。
export const getRemarkThread = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ remarkId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const one = await db.from('workbench_remarks').select('task_id').eq('id', data.remarkId).maybeSingle();
    if (!one.data) return { lines: [] };
    const { threadOf } = await import('./remark-graph');
    const all = await db
      .from('workbench_remarks')
      .select('id,task_id,step_id,step_title,kind,said,asked,parent_id,status,created_at')
      .eq('task_id', one.data.task_id)
      .order('created_at')
      .limit(300);
    return {
      lines: threadOf(all.data ?? [], data.remarkId).map((r) => ({
        id: r.id,
        kind: r.kind,
        stepTitle: r.step_title,
        asked: r.asked,
        said: r.said,
        status: r.status,
        at: r.created_at,
      })),
    };
  });

// 一件事聊天框里的对话（刷新后还在）。只读这件事自己的，最近 120 句，按时间正序。
export const getTaskChat = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const r = await context.supabase
      .from('workbench_chat_messages')
      .select('id,role,content,created_at')
      .eq('task_id', data.taskId)
      .order('created_at', { ascending: false })
      .limit(120);
    return {
      messages: (r.data ?? [])
        .reverse()
        .map((m) => ({ id: m.id, role: m.role === 'user' ? ('me' as const) : ('ai' as const), text: m.content, created_at: m.created_at })),
    };
  });

// 一件事里机主说过的话（回答问题 / 补充 / 重做意见），用于对话栏吸附层里按「意见 → 调优」上下级展示。
export const getTaskRemarks = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const r = await context.supabase
      .from('workbench_remarks')
      .select('id,step_id,step_title,kind,said,asked,status,created_at')
      .eq('task_id', data.taskId)
      .order('created_at', { ascending: false })
      .limit(80);
    return {
      remarks: (r.data ?? []).map((x) => ({
        id: x.id,
        stepId: x.step_id,
        stepTitle: x.step_title,
        kind: x.kind,
        said: x.said,
        asked: x.asked,
        status: x.status,
        at: x.created_at,
      })),
    };
  });
