import { createContext, useContext, useEffect, useRef, useState, Suspense, type ReactNode } from 'react';
import { useLocation, useParams } from '@tanstack/react-router';
import { useMutation, useSuspenseQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { toast } from 'sonner';
import { PAST_RESULTS } from './mock/demo';
import type { ResultItem } from './mock/types';
import { aiStream } from './ai-stream';
import type { ImportedMaterial } from './csv';
import { applyAction, initialTask, needsUnderstanding, pendingWork, restoreTask, resultsFor, upgradeState, type TaskState, type UserAction } from './workbench-engine';
import { addKnowledgeFolder, adoptSop, changeTaskLayout, clearChat, createTask, deleteMaterial, getWorkspace, importMaterials, mutateTask, saveMaterial, saveResult, saveSettings } from './workbench.functions';
import { applyChanges, type Layout, type LayoutChange } from './task-tree';
import type { WorkflowStep } from './workbench-engine';
import { MAX_CHARS, UNSORTED, isReadable, knownPaths } from './knowledge';
import { useAuth } from './auth-context';
import type { Json, Tables } from '@/integrations/supabase/types';

type Workspace = Awaited<ReturnType<typeof getWorkspace>>;
type TaskRecord = Tables<'workbench_tasks'>;
export type Material = Workspace['materials'][number];
export type MaterialDraft = { id?: string; kind: 'business' | 'client'; category: string; title: string; content: string; alias: string; real_name: string };
export interface KbState { roots: string[]; folders: string[]; workspace: string; chat: { role: 'user' | 'ai'; text: string }[]; fixedAt: string | null }
export const materialName = (m: Material, demo: boolean) => (demo && m.kind === 'client' ? m.alias || '客户' : m.title);
export const materialGroup = (m: Material) => (m.kind === 'client' ? '客户资料' : m.kind === 'business' ? `我的业务${m.category ? ` · ${m.category}` : ''}` : `知识库 · ${m.category || '未分类'}`);
// 一份资料在知识库这棵树里的位置。
export const materialPath = (m: Pick<Material, 'kind' | 'category'>) => (m.kind === 'business' ? `我的业务/${m.category || '其他'}` : m.kind === 'client' ? '客户资料' : m.category || UNSORTED);
export type Surface = 'home' | 'tasks' | 'sop' | 'knowledge';
export type ChatMessage = Workspace['chat'][number];
export interface SopProposal { playbookId: string; title: string; note: string; steps: WorkflowStep[] }
export const layoutOf = (t: TaskRecord): Layout => ({ id: t.id, project: t.project, priority: t.priority === 'high' || t.priority === 'low' ? t.priority : 'medium', horizon: t.horizon === 'long' ? 'long' : 'short' });
export const stateOf = (t: { state: unknown }) => t.state as TaskState;

interface Ctx {
  userId: string | null; currentId: string; task: TaskState; hasTask: boolean;
  tasks: TaskRecord[]; results: ResultItem[]; playbooks: Workspace['playbooks']; versions: Workspace['versions']; materials: Material[];
  composer: string; setComposer: (v: string) => void;
  busy: boolean; saveStatus: string; pendingCount: number; hasMore: boolean;
  ai: { active: boolean; status: string; text: string };
  demoMode: boolean; setDemoMode: (on: boolean) => Promise<void>; mask: (text: string) => string;
  submit: (input: string, opts?: { playbookId?: string | null; sample?: boolean }) => Promise<string | null>;
  act: (action: UserAction) => Promise<boolean>;
  // 把确认页里的步骤定成你自己的 SOP；已有相近的一套时先返回它们，让你选并入还是新建。
  adoptSop: (o: { mode: 'new' | 'version' | 'original'; title?: string; targetId?: string; force?: boolean }) => Promise<{ ok: boolean; similar: { id: string; title: string }[] }>;
  kbPaths: string[]; addFolder: (path: string) => Promise<boolean>;
  // 跨板块办事时记住从哪件事过来的，顶部留一条“回到刚才那件事”。
  // 右侧栏显示哪一页：和 AI 对话，或看 AI 这件事的工作过程。
  panel: { tab: 'chat' | 'process'; tick: number }; showPanel: (tab: 'chat' | 'process') => void;
  returnTo: { taskId: string; label: string; confirm: boolean } | null; setReturnTo: (r: Ctx['returnTo']) => void;
  updateResult: (id: string, content: string) => Promise<boolean>;
  kb: KbState; addFile: (file: File) => Promise<string | null>;
  saveMaterial: (m: MaterialDraft) => Promise<boolean>; removeMaterial: (id: string) => Promise<boolean>; importClients: (rows: ImportedMaterial[], source: string) => Promise<number>;
  refresh: () => Promise<void>; loadMore: () => Promise<void>;
  // 右侧对话栏：四个板块共用一段对话；方案先放在这里，等你点头才生效。
  chat: ChatMessage[]; assistant: { busy: boolean; status: string; partial: string; pending: string };
  ask: (surface: Surface, text: string, focus?: { taskId?: string | null; playbookId?: string | null }) => Promise<void>; resetChat: () => Promise<void>;
  layoutProposal: LayoutChange[] | null; setLayoutProposal: (p: LayoutChange[] | null) => void;
  sopProposal: SopProposal | null; setSopProposal: (p: SopProposal | null) => void;
  changeLayout: (changes: LayoutChange[], reason?: string) => Promise<boolean>;
}
const WorkbenchContext = createContext<Ctx | null>(null);
const guestWorkspace: Workspace = { tasks: [], results: [], playbooks: [], versions: [], settings: null, materials: [], taskCount: 0, resultCount: 0, chat: [] };
const GUEST = '访客体验 · 不保存';
const plain = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v)) as NonNullable<Json>;

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return <Suspense fallback={<div className="p-12 text-muted-foreground" role="status">正在恢复你的工作台…</div>}>
    {user ? <CloudWorkbench key={user.id} userId={user.id}>{children}</CloudWorkbench> : <WorkbenchState key="guest" initial={guestWorkspace} userId={null}>{children}</WorkbenchState>}
  </Suspense>;
}
function CloudWorkbench({ children, userId }: { children: ReactNode; userId: string }) {
  const get = useServerFn(getWorkspace);
  const { data } = useSuspenseQuery({ queryKey: ['workspace', userId], queryFn: () => get({ data: { offset: 0 } }), staleTime: Infinity, refetchOnWindowFocus: false, retry: 1 });
  return <WorkbenchState initial={data} userId={userId}>{children}</WorkbenchState>;
}

function WorkbenchState({ children, initial, userId }: { children: ReactNode; initial: Workspace; userId: string | null }) {
  // 重新打开页面时，正在执行的事先停住，等你点“继续”，不会自动再次调用 AI。
  const [workspace, setWorkspace] = useState(() => ({ ...initial, tasks: initial.tasks.map((t) => ({ ...t, state: plain(restoreTask(upgradeState(t.state))) })) }));
  const [composer, setComposer] = useState(initial.settings?.composer ?? '');
  const [lastId, setLastId] = useState(initial.settings?.last_task_id ?? initial.tasks[0]?.id ?? '');
  const [pageOffset, setPageOffset] = useState(50);
  const [saveStatus, setSaveStatus] = useState(userId ? '已保存到云端' : GUEST);
  const [demoMode, setDemo] = useState(initial.settings?.demo_mode ?? false);
  const [ai, setAi] = useState({ active: false, status: '', text: '' });
  const [assistant, setAssistant] = useState({ busy: false, status: '', partial: '', pending: '' });
  const [layoutProposal, setLayoutProposal] = useState<LayoutChange[] | null>(null);
  const [sopProposal, setSopProposal] = useState<SopProposal | null>(null);
  const [returnTo, setReturnTo] = useState<Ctx['returnTo']>(null);
  const [panel, setPanel] = useState<Ctx['panel']>({ tab: 'chat', tick: 0 });
  const params = useParams({ strict: false }); const location = useLocation();
  const routeId = 'id' in params ? params.id : undefined;
  const inTask = location.pathname.startsWith('/tasks/'); const onConfirm = location.pathname.endsWith('/confirm');
  const currentId = inTask && routeId ? routeId : lastId;
  const selected = workspace.tasks.find((t) => t.id === currentId);
  const task: TaskState = selected ? stateOf(selected) : { ...initialTask(), status: 'draft' };
  const cloudCreate = useServerFn(createTask); const cloudMutate = useServerFn(mutateTask); const settings = useServerFn(saveSettings);
  const resultSave = useServerFn(saveResult); const get = useServerFn(getWorkspace);
  const sopAdopt = useServerFn(adoptSop); const folderAdd = useServerFn(addKnowledgeFolder);
  const layoutSave = useServerFn(changeTaskLayout); const chatClear = useServerFn(clearChat);
  const matSave = useServerFn(saveMaterial); const matDelete = useServerFn(deleteMaterial); const matImport = useServerFn(importMaterials);
  const qc = useQueryClient();
  const mutation = useMutation({ mutationFn: cloudMutate }); const create = useMutation({ mutationFn: cloudCreate });
  const busy = mutation.isPending || create.isPending || ai.active;
  const live = useRef({ workspace, currentId, busy }); live.current = { workspace, currentId, busy };
  const attempted = useRef(new Set<string>());
  const layoutSaves = useRef(0); const layoutQueue = useRef<Promise<void>>(Promise.resolve());
  const idle = userId ? '已保存到云端' : GUEST;

  const refresh = async () => { if (!userId) return; const data = await get({ data: { offset: 0 } }); setWorkspace(data); qc.setQueryData(['workspace', userId], data); };
  const replaceTask = (row: TaskRecord) => setWorkspace((w) => ({ ...w, tasks: w.tasks.map((t) => (t.id === row.id ? row : t)) }));

  const act = async (action: UserAction): Promise<boolean> => {
    const snap = live.current; const row = snap.workspace.tasks.find((t) => t.id === snap.currentId);
    if (!row || snap.busy) return false;
    setSaveStatus(userId ? '保存中…' : GUEST);
    try {
      const prev = stateOf(row); let updated: TaskRecord;
      if (userId) updated = await mutation.mutateAsync({ data: { id: row.id, revision: row.revision, action } });
      else { const next = applyAction(prev, action); updated = next === prev ? row : { ...row, state: plain(next), revision: row.revision + 1 }; }
      replaceTask(updated);
      const made = resultsFor(prev, stateOf(updated));
      if (made.length) {
        if (userId) await refresh();
        else setWorkspace((w) => ({ ...w, results: [...made.map((r, i) => ({ ...r, id: `${row.id}-${w.results.length + i}`, owner_id: 'guest', task_id: row.id, material_id: null, created_at: new Date().toISOString() })), ...w.results] }));
      }
      setSaveStatus(idle); return true;
    } catch (e) { setSaveStatus('没有保存成功，内容仍保留'); toast.error(e instanceof Error ? e.message : '保存失败，请重试'); return false; }
  };

  const runAi = async (path: '/api/understand' | '/api/run-step', row: TaskRecord) => {
    setAi({ active: true, status: 'AI 正在准备…', text: '' });
    try {
      const data = await aiStream(path, { id: row.id, revision: row.revision }, { status: (status) => setAi((a) => ({ ...a, status })), delta: (text) => setAi((a) => ({ ...a, text })) });
      const next = (data as { row: TaskRecord }).row;
      replaceTask(next);
      if (resultsFor(stateOf(row), stateOf(next)).length) await refresh();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'AI 这次没有完成'); await refresh().catch(() => undefined); }
    finally { setAi({ active: false, status: '', text: '' }); }
  };
  const actRef = useRef(act); actRef.current = act; const aiRef = useRef(runAi); aiRef.current = runAi;

  // 推进当前这件事：示例任务用内置内容；真实任务轮到 AI 时只调用一次，失败后停住等你决定。
  useEffect(() => {
    if (!inTask || !selected || busy) return;
    const key = `${selected.id}:${selected.revision}`;
    const later = (action: UserAction, ms: number) => { const timer = setTimeout(() => { void actRef.current(action); }, ms); return () => clearTimeout(timer); };
    const once = (path: '/api/understand' | '/api/run-step') => { if (!userId || attempted.current.has(key)) return; attempted.current.add(key); void aiRef.current(path, selected); };
    if (onConfirm) {
      if (!needsUnderstanding(task) || task.error || task.working) return;
      if (task.sample) return later({ type: 'sample' }, 700);
      return once('/api/understand');
    }
    if (task.status !== 'running' || task.paused || task.working) return;
    if (pendingWork(task)) { if (task.sample) return later({ type: 'sample' }, 1200); return once('/api/run-step'); }
    return later({ type: 'tick' }, 500);
  }, [inTask, onConfirm, selected?.id, selected?.revision, busy, task.status, task.paused, task.working, task.error]);

  useEffect(() => {
    if (!userId || composer === (workspace.settings?.composer ?? '')) return;
    const timer = setTimeout(() => {
      void settings({ data: { composer } }).then(() => setWorkspace((w) => ({ ...w, settings: { ...(w.settings ?? { owner_id: userId, last_task_id: null, sample_cleared: false, demo_mode: false, updated_at: '', kb: {} }), composer } }))).catch(() => setSaveStatus('草稿没有保存成功，输入仍保留'));
    }, 600);
    return () => clearTimeout(timer);
  }, [composer, userId]);
  useEffect(() => {
    if (!userId || !inTask || !selected || currentId === lastId) return;
    setLastId(currentId);
    void settings({ data: { last_task_id: currentId } }).catch(() => undefined);
  }, [currentId, userId, inTask, selected?.id]);

  const submit: Ctx['submit'] = async (input, opts = {}) => {
    if (!input.trim()) return null;
    try {
      let t: TaskRecord;
      if (userId) t = await create.mutateAsync({ data: { input, playbookId: opts.playbookId ?? null, sample: !!opts.sample } });
      else if (opts.sample) t = { id: `demo-${Date.now()}`, owner_id: 'guest', title: input.slice(0, 40), state: plain(initialTask(input, { sample: true })), revision: 0, project: '', priority: 'medium', horizon: 'short', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      else { toast.info('登录后才能把真实的事交给 AI'); return null; }
      setWorkspace((w) => ({ ...w, tasks: [t, ...w.tasks], taskCount: w.taskCount + 1 }));
      setLastId(t.id);
      if (!opts.sample) { setComposer(''); if (userId) void settings({ data: { last_task_id: t.id, composer: '' } }).catch(() => undefined); }
      return t.id;
    } catch (e) { toast.error(e instanceof Error ? e.message : '没有创建成功，你写的内容还在'); return null; }
  };

  const names = workspace.materials.filter((m) => m.kind === 'client' && m.real_name.trim().length >= 2).map((m) => [m.real_name.trim(), m.alias.trim() || '客户'] as const).sort((a, b) => b[0].length - a[0].length);
  const mask = (text: string) => (demoMode ? names.reduce((t, [name, alias]) => t.split(name).join(alias), text) : text);
  const guard = async (work: () => Promise<unknown>, fallback: string) => { try { await work(); await refresh(); return true; } catch (e) { toast.error(e instanceof Error ? e.message : fallback); return false; } };

  const results: ResultItem[] = [
    ...workspace.results.map((r) => ({ id: r.id, taskId: r.task_id ?? '', title: r.title, business: r.business, kind: r.kind as ResultItem['kind'], summary: r.summary, content: r.content, sample: r.sample, materialId: r.material_id, createdAt: r.created_at.slice(0, 10) })),
    ...(userId ? [] : PAST_RESULTS),
  ];
  const value: Ctx = {
    userId, currentId, task, hasTask: !!selected, tasks: workspace.tasks, results, playbooks: workspace.playbooks, versions: workspace.versions, materials: workspace.materials,
    composer, setComposer, busy, saveStatus, ai, demoMode, mask,
    pendingCount: workspace.tasks.reduce((n, t) => n + stateOf(t).decisions.filter((d) => !d.resolved).length + (stateOf(t).status === 'confirming' ? 1 : 0), 0),
    hasMore: workspace.taskCount > workspace.tasks.length || workspace.resultCount > workspace.results.length,
    submit, act, refresh, returnTo, setReturnTo, panel, showPanel: (tab) => setPanel((p) => ({ tab, tick: p.tick + 1 })),
    adoptSop: async (o) => {
      const snap = live.current; const row = snap.workspace.tasks.find((t) => t.id === snap.currentId);
      if (!row || snap.busy || !userId) return { ok: false, similar: [] };
      setSaveStatus('保存中…');
      try {
        const r = await sopAdopt({ data: { taskId: row.id, revision: row.revision, mode: o.mode, title: o.title ?? '', force: !!o.force, ...(o.targetId ? { targetId: o.targetId } : {}) } });
        setSaveStatus(idle);
        if (!r.row) return { ok: false, similar: r.similar };
        await refresh(); return { ok: true, similar: [] };
      } catch (e) { setSaveStatus(idle); toast.error(e instanceof Error ? e.message : 'SOP 没有存成功'); return { ok: false, similar: [] }; }
    },
    kbPaths: knownPaths(workspace.materials.map(materialPath), ((workspace.settings?.kb ?? {}) as Partial<KbState>).folders ?? []),
    addFolder: (path) => guard(() => folderAdd({ data: { path } }), '没有建成功'),
    chat: workspace.chat, assistant, layoutProposal, setLayoutProposal, sopProposal, setSopProposal,
    ask: async (surface, text, focus = {}) => {
      const message = text.trim();
      if (!message || assistant.busy) return;
      if (!userId) { toast.info('登录后才能和 AI 对话'); return; }
      setAssistant({ busy: true, status: 'AI 正在准备…', partial: '', pending: message });
      try {
        const data = (await aiStream('/api/assistant', { surface, message, taskId: focus.taskId ?? null, playbookId: focus.playbookId ?? null }, { status: (status) => setAssistant((a) => ({ ...a, status })), delta: (partial) => setAssistant((a) => ({ ...a, partial })) })) as { messages: ChatMessage[]; layout: LayoutChange[]; sop: SopProposal | null; kbChanged: number };
        setWorkspace((w) => ({ ...w, chat: [...w.chat, ...data.messages].slice(-80) }));
        if (data.layout.length) setLayoutProposal(data.layout);
        if (data.sop) setSopProposal(data.sop);
        if (data.kbChanged) await refresh();
      } catch (e) { toast.error(e instanceof Error ? e.message : 'AI 这次没有回答成功'); }
      finally { setAssistant({ busy: false, status: '', partial: '', pending: '' }); }
    },
    resetChat: async () => { if (!userId) return; try { await chatClear(); setWorkspace((w) => ({ ...w, chat: [] })); } catch (e) { toast.error(e instanceof Error ? e.message : '没有清空成功'); } },
    // 改任务的归属：先在页面上生效，后台存一份改动前的结构再保存；没存成功就退回去。
    changeLayout: async (changes, reason) => {
      if (!changes.length) return true;
      const next = new Map(applyChanges(workspace.tasks.map(layoutOf), changes).map((l) => [l.id, l]));
      setWorkspace((w) => ({ ...w, tasks: w.tasks.map((t) => ({ ...t, ...(next.get(t.id) ?? {}) })) }));
      if (!userId) return true;
      layoutSaves.current += 1; setSaveStatus('保存中…');
      // 连续的改动按先后顺序一件件保存，后点的不会被先点的盖掉。
      const run = layoutQueue.current.then(() => layoutSave({ data: { changes, ...(reason ? { reason } : {}) } }));
      layoutQueue.current = run.then(() => undefined, () => undefined);
      try { await run; return true; }
      catch (e) { toast.error(e instanceof Error ? e.message : '没有改成功'); await refresh().catch(() => undefined); return false; }
      finally { layoutSaves.current -= 1; if (!layoutSaves.current) setSaveStatus(idle); }
    },
    setDemoMode: async (on) => { setDemo(on); if (userId) await settings({ data: { demo_mode: on } }).catch(() => toast.error('开关没有保存成功')); },
    updateResult: async (id, content) => {
      if (!userId || !workspace.results.some((r) => r.id === id)) { toast.info('示例内容不能保存修改，登录后做一件真实的事再改'); return false; }
      try { const saved = await resultSave({ data: { id, content } }); setWorkspace((w) => ({ ...w, results: w.results.map((r) => (r.id === id ? saved : r)) })); return true; }
      catch (e) { toast.error(e instanceof Error ? e.message : '保存失败'); return false; }
    },
    kb: (() => { const k = { roots: [] as string[], folders: [], workspace: '', chat: [], fixedAt: null, ...((workspace.settings?.kb ?? {}) as Partial<KbState>) }; return { ...k, roots: k.roots.length ? k.roots : k.workspace ? [k.workspace] : [] }; })(),
    // 任务里直接传的文件：只读取文字存进知识库，返回这份资料的编号。
    addFile: async (file) => {
      if (!userId) { toast.info('登录后才能上传资料'); return null; }
      if (!isReadable(file.name)) { toast.error('目前只能读文字类文件：.txt .md .csv .json .html。Word、PDF、Excel 请先另存为文字或表格（csv）。'); return null; }
      if (file.size > 400_000) { toast.error('这个文件太大了，请控制在 400KB 以内'); return null; }
      try {
        const content = (await file.text()).trim().slice(0, MAX_CHARS);
        if (!content) { toast.error('这个文件里没有读到文字'); return null; }
        const saved = await matSave({ data: { kind: 'knowledge', category: '', title: file.name.replace(/\.[^.]+$/, '').slice(0, 120) || '上传的文件', content, alias: '', real_name: '', source: `上传：${file.name}`.slice(0, 200) } });
        await refresh(); return saved.id;
      } catch (e) { toast.error(e instanceof Error ? e.message : '文件没有保存成功'); return null; }
    },
    saveMaterial: (m) => guard(() => matSave({ data: m }), '资料没有保存成功'),
    removeMaterial: (id) => guard(() => matDelete({ data: { id } }), '删除失败'),
    importClients: async (rows, source) => { try { const r = await matImport({ data: { rows, source } }); await refresh(); return r.count; } catch (e) { toast.error(e instanceof Error ? e.message : '导入没有成功'); return 0; } },
    loadMore: async () => {
      if (!userId) return;
      const more = await get({ data: { offset: pageOffset } }); setPageOffset((v) => v + 50);
      setWorkspace((w) => ({ ...w, tasks: [...w.tasks, ...more.tasks.filter((t) => !w.tasks.some((x) => x.id === t.id))], results: [...w.results, ...more.results.filter((t) => !w.results.some((x) => x.id === t.id))] }));
    },
  };
  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>;
}
export function useWorkbench() { const c = useContext(WorkbenchContext); if (!c) throw new Error('缺少工作台'); return c; }
