// 对齐理解页选 SOP 的 AI 语义检索：只从机主自己的 SOP 里按意思挑，只返回经过服务端核对的 id 和一句话理由。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';
import { stepSchema } from './workbench-engine';

const matchOutput = z.object({
  matches: z.array(z.object({ id: z.string(), reason: z.string() })).default([]),
});
const matchJson = {
  type: 'object',
  properties: {
    matches: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
        required: ['id', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['matches'],
  additionalProperties: false,
};

export const searchSopsByMeaning = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ query: z.string().trim().min(1).max(200), taskInput: z.string().max(1000).default('') }).parse(d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const [pbs, vs] = await Promise.all([
      db.from('workbench_playbooks').select('id,title,purpose,status,current_version').order('created_at', { ascending: false }).limit(80),
      db.from('workbench_versions').select('playbook_id,version,steps').order('version', { ascending: false }).limit(240),
    ]);
    if (pbs.error || vs.error) throw new Error('读取你的 SOP 失败，请重试');
    const own = pbs.data ?? [];
    if (!own.length) return { matches: [] as { id: string; reason: string }[] };
    const candidates = own.map((p) => {
      const v = (vs.data ?? []).find((x) => x.playbook_id === p.id && x.version === p.current_version);
      const parsed = stepSchema.array().safeParse(v?.steps);
      const steps = parsed.success ? parsed.data.map((s) => s.title).slice(0, 8) : [];
      return { id: p.id, 名称: p.title, 状态: p.status === 'fixed' ? '已固化' : '试跑中', 适用情况: p.purpose, 步骤: steps };
    });
    const allowed = new Set(own.map((p) => p.id));
    const { ModelError, askJson } = await import('./model.server');
    try {
      const out = await askJson({
        name: 'sop_semantic_search',
        schema: matchJson,
        parse: (v) => matchOutput.parse(v),
        system: '你在帮一人公司老板从他自己的业务 SOP 里按意思检索最贴合的流程。\n规则：\n1. 按语义、业务场景和步骤内容匹配，不只看字面是否包含（例如搜“发圈”“日常种草”可匹配“朋友圈日更”，搜“获客”“谈单”可匹配相关引流或成交流程）。\n2. 只能返回“可用 SOP”列表里真实存在的 id，按贴合度从高到低排，最多 6 个；已固化优先于同等贴合的试跑中。\n3. reason 用 16 个字以内的大白话说明为什么贴合。\n4. 确实没有贴合的就返回空数组，不要硬凑。',
        user: { 老板搜的词: data.query, ...(data.taskInput ? { 当前这件事: data.taskInput } : {}), 可用SOP: candidates },
      });
      const seen = new Set<string>();
      const matches = out.matches.flatMap((m) => {
        if (!allowed.has(m.id) || seen.has(m.id)) return [];
        seen.add(m.id);
        return [{ id: m.id, reason: m.reason.trim().slice(0, 60) }];
      }).slice(0, 6);
      return { matches };
    } catch (e) {
      if (e instanceof ModelError && e.status === 400) {
        const [{ kbShape }, { isPrimaryDeviceEngine }] = await Promise.all([import('./settings-shape'), import('./device-bridge')]);
        const st = await db.from('workbench_settings').select('kb').maybeSingle();
        if (isPrimaryDeviceEngine(kbShape.parse(st.data?.kb ?? {}).bridge.primaryEngine)) {
          return { matches: [] as { id: string; reason: string }[] };
        }
      }
      throw e;
    }
  });
