import { useWebMCP } from 'use-webmcp-tool';
import { addTaskInput, noInputSchema, noToolInput, readResultInput } from '@/lib/browser-tool-contracts';
import { runWebMCPTool } from '@/lib/webmcp-telemetry';
import { stateOf, useWorkbench, type Material } from '@/lib/workbench-store';
import type { ResultItem } from '@/lib/mock/types';

// 页面工具只读取当前页面显示的内容或创建待确认的任务；确认、发布、联系、花钱等动作不通过这里暴露。
export function TaskListTools({ tasks }: { tasks: ReturnType<typeof useWorkbench>['tasks'] }) {
  const wb = useWorkbench();
  useWebMCP({ name: 'list_tasks', description: '读取当前页面显示的任务与进度，不改变任务状态。', enabled: !!wb.userId, inputSchema: noInputSchema, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute: (args) => runWebMCPTool('list_tasks', () => {
    noToolInput.parse(args);
    return tasks.length ? tasks.map((t) => { const s = stateOf(t); return `${t.id}: ${wb.mask(t.title)}；${s.paused ? '已暂停' : s.status}；已完成 ${s.steps.filter((x) => x.status === 'done').length}/${s.steps.length} 步${s.sample ? '；示例' : ''}`; }).join('\n') : '当前没有显示的任务。';
  }) });
  return null;
}
export function HomeTools({ create }: { create: (input: string, playbookId: string | null) => Promise<string | null> }) {
  const wb = useWorkbench();
  useWebMCP({ name: 'create_task', description: '根据给定说明创建一件事。AI 会先给出理解并等待用户确认，不会自动开始执行。', enabled: !!wb.userId, inputSchema: { type: 'object', properties: { input: { type: 'string', minLength: 1, maxLength: 20000, description: '交给工作台的任务说明' }, playbookId: { type: ['string', 'null'], description: '页面列出的SOP ID；省略则由工作台自行判断用哪套SOP' } }, required: ['input'], additionalProperties: false }, execute: (args) => runWebMCPTool('create_task', async () => {
    const input = addTaskInput.parse(args);
    if (input.playbookId && !wb.playbooks.some((p) => p.id === input.playbookId)) throw new Error('当前页面没有这份SOP');
    const id = await create(input.input, input.playbookId ?? null);
    if (!id) throw new Error('创建未完成，请检查页面提示');
    return `任务已创建，ID ${id}，等待用户确认理解，不会自动执行。`;
  }) });
  useWebMCP({ name: 'list_pending_decisions', description: '读取首页显示的待确认事项，不替用户做决定。', enabled: !!wb.userId, inputSchema: noInputSchema, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute: (args) => runWebMCPTool('list_pending_decisions', () => {
    noToolInput.parse(args);
    return wb.tasks.flatMap((t) => { const s = stateOf(t); return [...(s.status === 'confirming' ? [`${t.id}: 等待确认任务理解`] : []), ...s.decisions.filter((d) => !d.resolved).map((d) => `${t.id}: ${d.title}`)]; }).join('\n') || '没有待确认事项。';
  }) });
  return null;
}
export function ResultTools({ results }: { results: ResultItem[] }) {
  const wb = useWorkbench();
  useWebMCP({ name: 'read_result', description: '读取当前页面展示的一份成果；使用页面列出的成果 ID。', enabled: !!wb.userId, inputSchema: { type: 'object', properties: { id: { type: 'string', description: '当前页面成果的 ID' } }, required: ['id'], additionalProperties: false }, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute: (args) => runWebMCPTool('read_result', () => {
    const input = readResultInput.parse(args); const result = results.find((r) => r.id === input.id);
    if (!result) throw new Error('当前页面没有这份成果');
    return `${wb.mask(result.title)}\n${wb.mask(result.content)}`;
  }) });
  useWebMCP({ name: 'list_results', description: '列出当前页面展示的成果 ID 与标题。', enabled: !!wb.userId, inputSchema: noInputSchema, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute: (args) => runWebMCPTool('list_results', () => { noToolInput.parse(args); return results.map((r) => `${r.id}: ${wb.mask(r.title)}${r.sample ? '（示例）' : ''}`).join('\n') || '当前没有成果。'; }) });
  return null;
}
export function MaterialTools({ materials }: { materials: Material[] }) {
  const wb = useWorkbench();
  useWebMCP({ name: 'list_materials', description: '列出知识库页当前显示的资料类别与标题，不返回正文，不修改资料。', enabled: !!wb.userId, inputSchema: noInputSchema, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute: (args) => runWebMCPTool('list_materials', () => {
    noToolInput.parse(args);
    return materials.map((m) => `${m.id}: ${m.kind === 'client' ? '客户资料' : '我的业务'}；${wb.demoMode && m.kind === 'client' ? m.alias || '客户' : m.title}`).join('\n') || '当前没有资料。';
  }) });
  return null;
}
