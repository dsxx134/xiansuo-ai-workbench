// 设置里 kb 一栏的形状：知识库目录、手动分类、本机 Skill 文件夹等；读不懂时按空读取。
import { z } from 'zod';
import { CONFLICT_LIMIT, conflictSchema } from './knowledge-conflict';

export const kbShape = z.object({ roots: z.array(z.string().max(200)).max(30).default([]), folders: z.array(z.string().max(130)).max(200).default([]), workspace: z.string().max(200).default(''), chat: z.array(z.object({ role: z.enum(['user', 'ai']), text: z.string() })).default([]), fixedAt: z.string().nullable().default(null), skillDirs: z.array(z.string().max(300)).max(20).default([]), dupOk: z.array(z.string().max(80)).max(500).default([]), conflicts: z.array(conflictSchema).max(CONFLICT_LIMIT).catch([]).default([]), conflictChecked: z.record(z.string().max(80), z.string().max(40)).catch({}).default({}) }).catch({ roots: [], folders: [], workspace: '', chat: [], fixedAt: null, skillDirs: [], dupOk: [], conflicts: [], conflictChecked: {} });
