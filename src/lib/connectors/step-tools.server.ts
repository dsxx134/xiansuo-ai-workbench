// SOP 步骤级「产前自动读取工具」服务端执行器：
// 严格只放行 canAutoRunStepTool（timing=before_step && risk=read），任何未配置/失败均优雅留痕不崩溃主步骤。
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/integrations/supabase/types';
import { serverAuthMode } from '../hosting';
import { log } from '../log.server';
import type { ExternalCall } from '../skills';
import type { StepToolBinding, WorkflowStep } from '../workbench-engine';
import { canAutoRunStepTool, ownerAllowed } from './connector';
import { DEDAO_OPENAPI_BASE, extractDedaoSnippets } from './dedao';

type Db = SupabaseClient<Database>;

const SPROUT_HINT = /(发芽|灵感|启发)/;

async function runDedaoSproutArchive(
  db: Db,
  hint: string,
): Promise<{ blocks: { title: string; content: string }[]; chars: number }> {
  const res = await db
    .from('workbench_materials')
    .select('id,title,category,content,updated_at')
    .eq('kind', 'knowledge')
    .is('deleted_at' as never, null)
    .order('updated_at', { ascending: false })
    .limit(120);
  if (res.error || !res.data?.length) return { blocks: [], chars: 0 };

  const tokens = hint
    .toLowerCase()
    .split(/[\s,，、；;]+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2)
    .slice(0, 6);

  const scored = res.data
    .filter((m) => SPROUT_HINT.test(m.category) || SPROUT_HINT.test(m.title))
    .map((m) => {
      const hay = `${m.title} ${m.category} ${m.content.slice(0, 800)}`.toLowerCase();
      const hits = tokens.reduce((n, kw) => (hay.includes(kw) ? n + 1 : n), 0);
      return { m, hits };
    })
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 3);

  const blocks = scored
    .map(({ m }) => ({
      title: `历史灵感发芽 · ${m.title}`,
      content: m.content.trim().slice(0, 1500),
    }))
    .filter((b) => b.content.length > 0);
  const chars = blocks.reduce((n, b) => n + b.content.length, 0);
  return { blocks, chars };
}

async function runDedaoOpenApi(
  actionId: 'recall' | 'notes' | 'detail',
  query: string,
): Promise<{ blocks: { title: string; content: string }[]; chars: number; ok: boolean }> {
  const token = (process.env['DEDAO_OPENAPI_TOKEN'] ?? '').trim();
  if (!token) return { blocks: [], chars: 0, ok: false };

  const path =
    actionId === 'notes'
      ? '/open/api/v1/note/list'
      : actionId === 'detail'
        ? '/open/api/v1/note/detail'
        : '/open/api/v1/note/search';
  const payload =
    actionId === 'notes'
      ? { page: 1, page_size: 5 }
      : actionId === 'detail'
        ? { id: query.trim() }
        : { query: query.trim().slice(0, 60), page: 1, page_size: 5 };

  try {
    const res = await fetch(`${DEDAO_OPENAPI_BASE}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { blocks: [], chars: 0, ok: false };
    const jsonBody: unknown = await res.json();
    const snippets = extractDedaoSnippets(jsonBody, 3);
    const blocks = snippets.map((s) => ({
      title: `得到 · ${s.title}`,
      content: s.content,
    }));
    return { blocks, chars: blocks.reduce((n, b) => n + b.content.length, 0), ok: true };
  } catch {
    return { blocks: [], chars: 0, ok: false };
  }
}

async function runFeishuSearchTool(
  userId: string,
  query: string,
): Promise<{ blocks: { title: string; content: string }[]; chars: number; ok: boolean }> {
  const allowed = serverAuthMode() === 'local' || ownerAllowed(process.env['CONNECTOR_OWNER_IDS'], userId);
  if (!allowed) return { blocks: [], chars: 0, ok: false };
  const cleanQ = query.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 30);
  if (!cleanQ) return { blocks: [], chars: 0, ok: false };
  try {
    const { readFeishu, searchDocs } = await import('./feishu.server');
    const items = await searchDocs(cleanQ);
    const first = items.slice(0, 2);
    const blocks: { title: string; content: string }[] = [];
    for (const item of first) {
      if (item.type !== 'folder') {
        const ref = {
          type: item.type,
          token: item.token,
          ...(item.table ? { table: item.table } : {}),
          ...(item.tab ? { tab: item.tab } : {}),
        };
        const docs = await readFeishu(ref, item.title).catch(() => []);
        for (const d of docs.slice(0, 1)) {
          if (d.content.trim()) blocks.push({ title: `飞书 · ${d.title}`, content: d.content.trim().slice(0, 1500) });
        }
      }
    }
    return { blocks, chars: blocks.reduce((n, b) => n + b.content.length, 0), ok: true };
  } catch {
    return { blocks: [], chars: 0, ok: false };
  }
}

export async function runBeforeStepTools(input: {
  db: Db;
  userId: string;
  step: Pick<WorkflowStep, 'kind' | 'title' | 'tools'>;
  taskTitle: string;
  taskInput: string;
}): Promise<{ blocks: { title: string; content: string }[]; calls: ExternalCall[] }> {
  const tools: StepToolBinding[] = input.step.tools ?? [];
  if (!tools.length || input.step.kind !== 'work') return { blocks: [], calls: [] };

  const allBlocks: { title: string; content: string }[] = [];
  const calls: ExternalCall[] = [];
  const query = (input.taskTitle || input.taskInput || input.step.title).trim();

  for (const b of tools.slice(0, 6)) {
    const opt = canAutoRunStepTool(b);
    if (!opt) continue;
    const hint = (b.inputHint || query).trim();
    const at = new Date().toISOString();

    if (b.connectorId === 'dedao' && b.actionId === 'sprout_archive') {
      const r = await runDedaoSproutArchive(input.db, hint);
      allBlocks.push(...r.blocks);
      calls.push({ kind: 'connector', name: opt.title, at, ok: true, chars: r.chars });
      log('info', 'step_tool.run', { connector: b.connectorId, action: b.actionId, ok: true, chars: r.chars });
      continue;
    }

    if (b.connectorId === 'dedao' && (b.actionId === 'recall' || b.actionId === 'notes' || b.actionId === 'detail')) {
      const r = await runDedaoOpenApi(b.actionId, hint);
      allBlocks.push(...r.blocks);
      calls.push({ kind: 'connector', name: opt.title, at, ok: r.ok, chars: r.chars });
      log('info', 'step_tool.run', { connector: b.connectorId, action: b.actionId, ok: r.ok, chars: r.chars });
      continue;
    }

    if (b.connectorId === 'feishu' && b.actionId === 'search') {
      const r = await runFeishuSearchTool(input.userId, hint);
      allBlocks.push(...r.blocks);
      calls.push({ kind: 'connector', name: opt.title, at, ok: r.ok, chars: r.chars });
      log('info', 'step_tool.run', { connector: b.connectorId, action: b.actionId, ok: r.ok, chars: r.chars });
    }
  }

  return { blocks: allBlocks, calls };
}
