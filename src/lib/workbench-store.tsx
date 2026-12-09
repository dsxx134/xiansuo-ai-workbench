import type { RemarkInput } from './remark-graph';
import type { Conflict } from './knowledge-conflict';
import type { ChatSessionRecord } from './chat-sessions';
import { Component, createContext, useContext, useEffect, useRef, useState, Suspense, type ReactNode } from 'react';
import { useLocation, useParams } from '@tanstack/react-router';
import { useMutation, useSuspenseQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { toast } from 'sonner';
import { PAST_RESULTS } from './mock/demo';
import type { ResultItem } from './mock/types';
import { aiStream, isAbortError } from './ai-stream';
import { isAuthError } from './preview-session';
import type { ImportedMaterial } from './csv';
import { applyAction, initialTask, needsUnderstanding, pendingWork, restoreTask, resultsFor, upgradeState, type ImageRef, type TaskState, type UserAction } from './workbench-engine';
import { isDeviceExecutor, isPrimaryDeviceEngine, type PrimaryEngineConfig } from './device-bridge';
import { dispatchChatTurnFn } from './bridge.functions';
import { addKnowledgeFolder, adoptMemoryToSop, adoptSop, changeTaskLayout, clearChat, createKnowledgeFile, createTask, deleteCategory, deleteMaterial, deleteMaterials, deleteMemory, deletePlaybook, deleteResult, deleteTasks, emptyTrash, wipeMyData, getWorkspace, getWorkspaceWatermark, importMaterials, mutateTask, purgeMaterials, restoreMaterials, saveMaterial, saveMemory, saveResult, saveSettings, saveViewPrefs, settleMemory, suggestKnowledgePlacement } from './workbench.functions';
import { notifyLocalWorkspaceWrite } from '@/hooks/use-cloud-auto-sync';
import { createWorkspaceBroadcaster, isConflictError } from './workspace-sync';
import { applyChanges, stageOf, turnOf, type Layout, type LayoutChange, type TaskViewPref, type WorkflowStatus } from './task-tree';
import { type SkillViewPref, type SopViewPref } from './board-filters';
import { kbShape, viewPrefsSchema, type ViewPrefs } from './settings-shape';
import { findKnowledgeDuplicates } from './knowledge-dedupe.functions';
import { askDuplicates } from './duplicate-ask';
import type { WorkflowStep } from './workbench-engine';
import { LEGACY_OFFICE_HINT, MAX_CHARS, MAX_FILE_BYTES, UNSORTED, cleanCategory, isImageFileName, isLegacyOfficeFile, isReadable, knownPaths } from './knowledge';
import { parseDocumentBytes } from './doc-parser';
import { isImageFile, readImageAttachment } from './image-upload';
import { extractKnowledgeImageFn } from './ocr.functions';
import type { MemoryCategory } from './memory-preferences';
import { useAuth } from './auth-context';
import type { Json, Tables } from '@/integrations/supabase/types';

type Workspace = Awaited<ReturnType<typeof getWorkspace>>;
type TaskRecord = Tables<'workbench_tasks'>;
export type Material = Workspace['materials'][number];
export type MemoryItem = Workspace['memories'][number];
export type SaveMemoryInput = {
  id?: string; playbookId?: string | null; playbookTitle?: string; stepId?: string; stepTitle?: string;
  category?: string; rule: string; rationale?: string; enabled?: boolean;
  signal?: 'positive' | 'negative'; exemplarRef?: string; exemplarSnippet?: string;
  taskId?: string | null; target?: 'preference' | 'sop' | 'knowledge' | 'skill'; status?: 'pending' | 'confirmed'; said?: string;
};
export type SettleMemoryInput = { id: string; status?: 'pending' | 'confirmed' | 'dismissed'; enabled?: boolean; rule?: string; category?: MemoryCategory };
export type AdoptMemoryInput = { id: string; playbookId?: string; newSopTitle?: string; rule?: string; category?: MemoryCategory };
export type MaterialDraft = { id?: string; kind: 'business' | 'client'; category: string; title: string; content: string; alias: string; real_name: string; expectedUpdatedAt?: string };
export type TaskMetaEntry = {
  parentId?: string | null;
  startAt?: string | null;
  dueDate?: string | null;
  workflowStatus?: WorkflowStatus | null;
  fanOutOrigin?: { sourceTaskId: string; sourceStepId: string; sourceItemId: string } | null;
};
export interface KbState { roots: string[]; folders: string[]; workspace: string; chat: { role: 'user' | 'ai'; text: string }[]; fixedAt: string | null; conflicts: Conflict[]; conflictMutedPairs: string[]; chatSessions: ChatSessionRecord[]; taskMeta: Record<string, TaskMetaEntry>; viewPrefs: ViewPrefs; systemDefaultSops: Partial<Record<'knowledge' | 'sop' | 'tasks', string | undefined>> }
export interface ChatHandoff { target: 'sop' | 'knowledge' | 'tasks'; title: string; prompt: string; taskId?: string; playbookId?: string | null }
export const materialName = (m: Material, demo: boolean) => (demo && m.kind === 'client' ? m.alias || '客户' : m.title);
export const materialGroup = (m: Material) => (m.kind === 'client' ? '客户资料' : m.kind === 'business' ? `我的业务${m.category ? ` · ${m.category}` : ''}` : `知识库 · ${m.category || '未分类'}`);
// 一份资料在知识库这棵树里的位置。
export const materialPath = (m: Pick<Material, 'kind' | 'category'>) => (m.kind === 'business' ? `我的业务/${m.category || '其他'}` : m.kind === 'client' ? '客户资料' : m.category || UNSORTED);
export type Surface = 'home' | 'tasks' | 'sop' | 'knowledge';
export type ChatMessage = Workspace['chat'][number];
export interface SopProposal { mode: 'create' | 'update'; playbookId: string | null; title: string; purpose: string; note: string; steps: WorkflowStep[] }
export interface SopDraftSeed { title: string; purpose: string; note: string; steps: WorkflowStep[] }
export const layoutOf = (t: TaskRecord, taskMeta?: Record<string, TaskMetaEntry>): Layout => {
  const m = taskMeta?.[t.id];
  return {
    id: t.id,
    project: t.project,
    priority: t.priority === 'high' || t.priority === 'low' ? t.priority : 'medium',
    horizon: t.horizon === 'long' ? 'long' : 'short',
    ...(m?.parentId ? { parentId: m.parentId } : {}),
    ...(m?.startAt ? { startAt: m.startAt } : {}),
    ...(m?.dueDate ? { dueDate: m.dueDate } : {}),
    ...(m?.workflowStatus ? { workflowStatus: m.workflowStatus } : {}),
  };
};
export const stateOf = (t: { state: unknown }) => t.state as TaskState;

interface Ctx {
  userId: string | null; askLogin: (reason?: string) => void; currentId: string; task: TaskState; hasTask: boolean;
  tasks: TaskRecord[]; results: ResultItem[]; playbooks: Workspace['playbooks']; versions: Workspace['versions']; materials: Material[]; trashedMaterials: Material[]; memories: MemoryItem[];
  composer: string; setComposer: (v: string) => void;
  busy: boolean; saveStatus: string; pendingCount: number; hasMore: boolean;
  ai: { active: boolean; status: string; text: string; trace: { text: string; at: string }[] };
  demoMode: boolean; setDemoMode: (on: boolean) => Promise<void>; mask: (text: string) => string;
  submit: (input: string, opts?: { playbookId?: string | null; sample?: boolean; materialIds?: string[]; images?: ImageRef[] }) => Promise<string | null>;
  act: (action: UserAction, remarks?: RemarkInput[]) => Promise<boolean>;
  primaryEngine: PrimaryEngineConfig;
  runUnderstandNow: () => Promise<void>;
  runStepNow: () => Promise<void>;
  // 把确认页里的步骤定成你自己的 SOP 或单点 Skill 直跑；已有相近的一套时先返回它们，让你选并入还是新建。
  adoptSop: (o: { mode: 'new' | 'version' | 'original' | 'skill' | 'save_skills'; title?: string; targetId?: string; force?: boolean; saveSkills?: { proposalId?: string; name: string; content: string; stepIds: string[] }[] }) => Promise<{ ok: boolean; similar: { id: string; title: string }[] }>;
  kbPaths: string[]; addFolder: (path: string) => Promise<boolean>;
  // 跨板块办事时记住从哪件事过来的，顶部留一条“回到刚才那件事”；也可带着上下文在目标板块开专门会话。
  returnTo: { taskId: string; label: string; confirm: boolean } | null; setReturnTo: (r: Ctx['returnTo']) => void;
  chatHandoff: ChatHandoff | null; setChatHandoff: (h: ChatHandoff | null) => void;
  syncChatSessions: (sessions: ChatSessionRecord[]) => void;
  updateResult: (id: string, content: string) => Promise<boolean>;
  kb: KbState; addFile: (file: File, opts?: { allowTruncate?: boolean; category?: string }) => Promise<string | null>;
  saveMaterial: (m: MaterialDraft) => Promise<boolean>; removeMaterial: (id: string) => Promise<boolean>; importClients: (rows: ImportedMaterial[], source: string) => Promise<number>;
  saveMemory: (m: SaveMemoryInput) => Promise<boolean>;
  settleMemory: (m: SettleMemoryInput) => Promise<boolean>;
  adoptMemoryToSop: (m: AdoptMemoryInput) => Promise<{ playbookTitle: string; version: number; stepTitle: string; changed: boolean } | null>;
  removeMemory: (id: string) => Promise<boolean>;
  // 删除：只删自己的；连带删什么由各处的确认窗口写明。
  removeTasks: (ids: string[], withFiles: boolean) => Promise<boolean>; removeResult: (id: string) => Promise<boolean>; removePlaybook: (id: string) => Promise<boolean>;
  removeMaterials: (ids: string[]) => Promise<boolean>; removeCategory: (path: string) => Promise<boolean>; wipeAll: () => Promise<boolean>;
  restoreMaterials: (ids: string[]) => Promise<boolean>; purgeMaterials: (ids: string[]) => Promise<boolean>; emptyTrash: () => Promise<boolean>;
  createKnowledgeFile: (input: { title: string; content: string; category: string; source?: string; path?: string }) => Promise<boolean>;
  suggestKnowledgePlacement: (input: { title: string; content: string }) => Promise<{ category: string; isNewFolder: boolean; reason: string; alternatives: string[] } | null>;
  refresh: () => Promise<void>; loadMore: () => Promise<void>;
  // 和 AI 的对话：统一右侧对话栏，按板块/任务分会话；支持打断和引用资料/图片；方案先放在这里，等你点头才生效。
  chat: ChatMessage[]; assistant: { busy: boolean; status: string; partial: string; pending: string };
  ask: (surface: Surface, text: string, focus?: { taskId?: string | null; playbookId?: string | null; sessionId?: string | null; sessionTitle?: string; materialIds?: string[]; images?: ImageRef[]; forceBuiltin?: boolean }) => Promise<string | null>;
  stopAsk: () => void;
  resetChat: () => Promise<void>;
  layoutProposal: LayoutChange[] | null; setLayoutProposal: (p: LayoutChange[] | null) => void;
  // AI 在任务清单里提的新建 / 删除方案：只是清单，逐项点了才做。
  taskPlan: { create: string[]; remove: string[] } | null; setTaskPlan: (p: { create: string[]; remove: string[] } | null) => void;
  sopProposal: SopProposal | null; setSopProposal: (p: SopProposal | null) => void;
  sopDraft: SopDraftSeed | null; setSopDraft: (d: SopDraftSeed | null) => void;
  changeLayout: (changes: LayoutChange[], reason?: string) => Promise<boolean>;
  saveViewPref: <B extends 'tasks' | 'playbooks' | 'skills'>(
    board: B,
    pref: (B extends 'tasks' ? TaskViewPref : B extends 'playbooks' ? SopViewPref : SkillViewPref) | null,
  ) => Promise<boolean>;
}
export const WIPE_WORD = '删除全部';
const WorkbenchContext = createContext<Ctx | null>(null);
const guestWorkspace: Workspace = { tasks: [], results: [], playbooks: [], versions: [], settings: null, materials: [], trashedMaterials: [], taskCount: 0, resultCount: 0, chat: [], memories: [] };
const GUEST = '访客体验 · 不保存';
const plain = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v)) as NonNullable<Json>;

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return <Suspense fallback={<div className="p-12 text-muted-foreground" role="status">正在恢复你的工作台…</div>}>
    {user
      ? <WorkspaceAuthBoundary key={user.id} fallback={<WorkbenchState key="guest" initial={guestWorkspace} userId={null}>{children}</WorkbenchState>}><CloudWorkbench userId={user.id}>{children}</CloudWorkbench></WorkspaceAuthBoundary>
      : <WorkbenchState key="guest" initial={guestWorkspace} userId={null}>{children}</WorkbenchState>}
  </Suspense>;
}
class WorkspaceAuthBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { authLost: boolean }> {
  override state = { authLost: false };
  static getDerivedStateFromError(error: unknown) {
    if (isAuthError(error)) return { authLost: true };
    throw error;
  }
  override render() { return this.state.authLost ? this.props.fallback : this.props.children; }
}
function CloudWorkbench({ children, userId }: { children: ReactNode; userId: string }) {
  const get = useServerFn(getWorkspace);
  const { data } = useSuspenseQuery({ queryKey: ['workspace', userId], queryFn: () => get({ data: { offset: 0 } }), staleTime: Infinity, refetchOnWindowFocus: false, retry: (count, err) => !isAuthError(err) && count < 1 });
  return <WorkbenchState initial={data} userId={userId}>{children}</WorkbenchState>;
}

const PENDING_INPUT = 'xiansuo-pending-input';
const VIEW_PREFS_LS_KEY = 'xiansuo-view-prefs-v1';
function WorkbenchState({ children, initial, userId }: { children: ReactNode; initial: Workspace; userId: string | null }) {
  const { askLogin } = useAuth();
  // 重新打开页面时，正在执行的事先停住，等你点“继续”，不会自动再次调用 AI。
  const [workspace, setWorkspace] = useState(() => ({ ...initial, tasks: initial.tasks.map((t) => ({ ...t, state: plain(restoreTask(upgradeState(t.state))) })) }));
  const [guestViewPrefs, setGuestViewPrefs] = useState<ViewPrefs>({});
  useEffect(() => {
    if (userId || typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(VIEW_PREFS_LS_KEY);
      if (raw) setGuestViewPrefs(viewPrefsSchema.parse(JSON.parse(raw)));
    } catch { /* ignore */ }
  }, [userId]);
  const [composer, setComposer] = useState(initial.settings?.composer ?? '');
  const [lastId, setLastId] = useState(initial.settings?.last_task_id ?? initial.tasks[0]?.id ?? '');
  const [pageOffset, setPageOffset] = useState(50);
  const [saveStatus, setSaveStatus] = useState(userId ? '已保存到云端' : GUEST);
  const [demoMode, setDemo] = useState(initial.settings?.demo_mode ?? false);
  const [ai, setAi] = useState<{ active: boolean; status: string; text: string; trace: { text: string; at: string }[] }>({ active: false, status: '', text: '', trace: [] });
  const [assistant, setAssistant] = useState({ busy: false, status: '', partial: '', pending: '' });
  const assistantAbort = useRef<AbortController | null>(null);
  const [layoutProposal, setLayoutProposal] = useState<LayoutChange[] | null>(null);
  const [taskPlan, setTaskPlan] = useState<{ create: string[]; remove: string[] } | null>(null);
  const [sopProposal, setSopProposal] = useState<SopProposal | null>(null);
  const [sopDraft, setSopDraft] = useState<SopDraftSeed | null>(null);
  const [returnTo, setReturnTo] = useState<Ctx['returnTo']>(null);
  const [chatHandoff, setChatHandoff] = useState<ChatHandoff | null>(null);
  const params = useParams({ strict: false }); const location = useLocation();
  const routeId = 'id' in params ? params.id : undefined;
  const inTask = location.pathname.startsWith('/tasks/');
  const currentId = inTask && routeId ? routeId : lastId;
  const selected = workspace.tasks.find((t) => t.id === currentId);
  const task: TaskState = selected ? stateOf(selected) : { ...initialTask(), status: 'draft' };
  const cloudCreate = useServerFn(createTask); const cloudMutate = useServerFn(mutateTask); const settings = useServerFn(saveSettings);
  const resultSave = useServerFn(saveResult); const get = useServerFn(getWorkspace); const watermarkGet = useServerFn(getWorkspaceWatermark);
  const sopAdopt = useServerFn(adoptSop); const folderAdd = useServerFn(addKnowledgeFolder);
  const layoutSave = useServerFn(changeTaskLayout); const viewPrefsSave = useServerFn(saveViewPrefs); const chatClear = useServerFn(clearChat);
  const tasksDelete = useServerFn(deleteTasks); const resultDelete = useServerFn(deleteResult); const sopDelete = useServerFn(deletePlaybook); const matsDelete = useServerFn(deleteMaterials); const catDelete = useServerFn(deleteCategory); const wipe = useServerFn(wipeMyData);
  const matsRestore = useServerFn(restoreMaterials); const matsPurge = useServerFn(purgeMaterials); const trashEmpty = useServerFn(emptyTrash);
  const fileCreate = useServerFn(createKnowledgeFile); const placementSuggest = useServerFn(suggestKnowledgePlacement);
  const dupFind = useServerFn(findKnowledgeDuplicates);
  const matSave = useServerFn(saveMaterial); const matDelete = useServerFn(deleteMaterial); const matImport = useServerFn(importMaterials);
  const imageExtract = useServerFn(extractKnowledgeImageFn);
  const memSave = useServerFn(saveMemory); const memSettle = useServerFn(settleMemory); const memAdopt = useServerFn(adoptMemoryToSop); const memDelete = useServerFn(deleteMemory);
  const dispatchChatFn = useServerFn(dispatchChatTurnFn);
  const qc = useQueryClient();
  const mutation = useMutation({ mutationFn: cloudMutate }); const create = useMutation({ mutationFn: cloudCreate });
  const busy = mutation.isPending || create.isPending || ai.active;
  const live = useRef({ workspace, currentId, busy }); live.current = { workspace, currentId, busy };
  const assistantBusyRef = useRef(false); assistantBusyRef.current = assistant.busy;
  const attempted = useRef(new Set<string>());
  const layoutSaves = useRef(0); const layoutQueue = useRef<Promise<void>>(Promise.resolve());
  const tabIdRef = useRef(typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
  const watermarkRef = useRef<string | null>(null);
  const lastSyncAtRef = useRef(0);
  const refreshingRef = useRef<Promise<void> | null>(null);
  const broadcasterRef = useRef<{ notify: () => void; close: () => void }>({ notify: () => undefined, close: () => undefined });
  // 登录前写在首页的那句话，登录后放回输入框。
  useEffect(() => {
    if (!userId) return;
    try { const kept = sessionStorage.getItem(PENDING_INPUT); if (kept) { sessionStorage.removeItem(PENDING_INPUT); setComposer((c) => c || kept); } } catch { /* 读不到就算了 */ }
  }, [userId]);
  const idle = userId ? '已保存到云端' : GUEST;

  const notifyPeers = () => {
    broadcasterRef.current.notify();
    notifyLocalWorkspaceWrite();
  };
  const refresh = async () => {
    if (!userId) return;
    if (refreshingRef.current) return refreshingRef.current;
    const p = (async () => {
      const data = await get({ data: { offset: 0 } });
      setWorkspace(data);
      qc.setQueryData(['workspace', userId], data);
      const wm = await watermarkGet().catch(() => null);
      if (wm) watermarkRef.current = wm.watermark;
      lastSyncAtRef.current = Date.now();
    })().finally(() => {
      if (refreshingRef.current === p) refreshingRef.current = null;
    });
    refreshingRef.current = p;
    return p;
  };
  const refreshRef = useRef(refresh); refreshRef.current = refresh;
  const checkAndSync = async (force = false) => {
    if (!userId || live.current.busy || assistantBusyRef.current) return;
    const now = Date.now();
    if (!force && now - lastSyncAtRef.current < 2500) return;
    lastSyncAtRef.current = now;
    const res = await watermarkGet().catch(() => null);
    if (!res) return;
    if (watermarkRef.current === null) { watermarkRef.current = res.watermark; return; }
    if (res.watermark !== watermarkRef.current) {
      watermarkRef.current = res.watermark;
      await refreshRef.current().catch(() => undefined);
    }
  };
  const checkRef = useRef(checkAndSync); checkRef.current = checkAndSync;
  useEffect(() => {
    if (!userId) return;
    const b = createWorkspaceBroadcaster(tabIdRef.current, () => {
      if (!live.current.busy && !assistantBusyRef.current) void refreshRef.current().catch(() => undefined);
    });
    broadcasterRef.current = b;
    void checkRef.current(true);
    const onFocus = () => void checkRef.current(false);
    const onVis = () => { if (document.visibilityState === 'visible') void checkRef.current(false); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void checkRef.current(false);
    }, 12_000);
    return () => {
      b.close();
      broadcasterRef.current = { notify: () => undefined, close: () => undefined };
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
      window.clearInterval(timer);
    };
  }, [userId]);
  const replaceTask = (row: TaskRecord) => setWorkspace((w) => ({ ...w, tasks: w.tasks.map((t) => (t.id === row.id ? row : t)) }));

  const act = async (action: UserAction, remarks: RemarkInput[] = []): Promise<boolean> => {
    const snap = live.current; const row = snap.workspace.tasks.find((t) => t.id === snap.currentId);
    if (!row || snap.busy) return false;
    setSaveStatus(userId ? '保存中…' : GUEST);
    try {
      const prev = stateOf(row); let updated: TaskRecord;
      if (userId) updated = await mutation.mutateAsync({ data: { id: row.id, revision: row.revision, action, ...(remarks.length ? { remarks } : {}) } });
      else { const next = applyAction(prev, action); updated = next === prev ? row : { ...row, state: plain(next), revision: row.revision + 1 }; }
      replaceTask(updated);
      const made = resultsFor(prev, stateOf(updated));
      if (made.length) {
        if (userId) await refresh();
        else setWorkspace((w) => ({ ...w, results: [...made.map((r, i) => ({ ...r, id: `${row.id}-${w.results.length + i}`, owner_id: 'guest', task_id: row.id, material_id: null, created_at: new Date().toISOString() })), ...w.results] }));
      }
      if (userId) notifyPeers();
      setSaveStatus(idle); return true;
    } catch (e) {
      setSaveStatus('没有保存成功，内容仍保留');
      if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '已在其他页面变化'}（已为你拉取最新状态）`); }
      else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '保存失败，请重试');
      return false;
    }
  };

  const runAi = async (path: '/api/understand' | '/api/run-step', row: TaskRecord) => {
    const nowTime = () => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setAi({ active: true, status: 'AI 正在准备…', text: '', trace: [{ text: 'AI 正在准备…', at: nowTime() }] });
    try {
      const data = await aiStream(path, { id: row.id, revision: row.revision }, {
        status: (status) => setAi((a) => ({
          ...a, status,
          trace: a.trace[a.trace.length - 1]?.text === status ? a.trace : [...a.trace, { text: status, at: nowTime() }].slice(-20),
        })),
        delta: (text) => setAi((a) => ({ ...a, text })),
      });
      const next = (data as { row: TaskRecord }).row;
      replaceTask(next);
      if (resultsFor(stateOf(row), stateOf(next)).length) await refresh();
      notifyPeers();
    } catch (e) { if (!isAuthError(e)) { toast.error(e instanceof Error ? e.message : 'AI 这次没有完成'); await refresh().catch(() => undefined); } }
    finally { setAi({ active: false, status: '', text: '', trace: [] }); }
  };
  const actRef = useRef(act); actRef.current = act; const aiRef = useRef(runAi); aiRef.current = runAi;

  const primaryEngine = kbShape.parse(workspace.settings?.kb ?? {}).bridge.primaryEngine;

  // 推进当前这件事：示例任务用内置内容；真实任务轮到 AI 时只调用一次，失败后停住等你决定。
  useEffect(() => {
    if (!inTask || !selected || busy) return;
    const key = `${selected.id}:${selected.revision}`;
    const later = (action: UserAction, ms: number) => { const timer = setTimeout(() => { void actRef.current(action); }, ms); return () => clearTimeout(timer); };
    const once = (path: '/api/understand' | '/api/run-step') => { if (!userId || attempted.current.has(key)) return; attempted.current.add(key); void aiRef.current(path, selected); };
    // 对齐理解和执行在同一个页面：处在哪一段看任务状态，不看地址。
    if (task.status === 'confirming') {
      if (!needsUnderstanding(task) || task.error || task.working) return;
      if (task.sample) return later({ type: 'sample' }, 700);
      if (isPrimaryDeviceEngine(primaryEngine)) return;
      return once('/api/understand');
    }
    if (task.status !== 'running' || task.paused || task.working) return;
    const workStep = pendingWork(task);
    if (workStep) {
      if (task.sample) return later({ type: 'sample' }, 1200);
      // 绑定了远程设备或主引擎切换为 Antigravity 接管时，不自动跑内置 AI，交给任务页卡片处理（支持手动改用内置 DeepSeek）。
      if (isDeviceExecutor(workStep.executor) || isPrimaryDeviceEngine(primaryEngine)) return;
      return once('/api/run-step');
    }
    return later({ type: 'tick' }, 500);
  }, [inTask, selected?.id, selected?.revision, busy, task.status, task.paused, task.working, task.error, primaryEngine.mode, primaryEngine.deviceId]);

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
      if (userId) t = await create.mutateAsync({ data: { input, playbookId: opts.playbookId ?? null, sample: !!opts.sample, materialIds: opts.materialIds ?? [], images: opts.images ?? [] } });
      else if (opts.sample) t = { id: `demo-${Date.now()}`, owner_id: 'guest', title: input.slice(0, 40), state: plain(initialTask(input, { sample: true })), revision: 0, project: '', priority: 'medium', horizon: 'short', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      else { try { sessionStorage.setItem(PENDING_INPUT, input); } catch { /* 存不了就算了，登录后重新输入 */ } askLogin('登录后就把这件事交给 AI，你写的内容会保留'); return null; }
      setWorkspace((w) => ({ ...w, tasks: [t, ...w.tasks], taskCount: w.taskCount + 1 }));
      setLastId(t.id);
      if (!opts.sample) { setComposer(''); if (userId) { void settings({ data: { last_task_id: t.id, composer: '' } }).catch(() => undefined); notifyPeers(); } }
      else if (userId) notifyPeers();
      return t.id;
    } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '没有创建成功，你写的内容还在'); return null; }
  };

  const names = workspace.materials.filter((m) => m.kind === 'client' && m.real_name.trim().length >= 2).map((m) => [m.real_name.trim(), m.alias.trim() || '客户'] as const).sort((a, b) => b[0].length - a[0].length);
  const mask = (text: string) => (demoMode ? names.reduce((t, [name, alias]) => t.split(name).join(alias), text) : text);
  const guard = async (work: () => Promise<unknown>, fallback: string) => {
    try { await work(); await refresh(); notifyPeers(); return true; }
    catch (e) {
      if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '内容已在其他页面更新'}（已为你拉取最新状态）`); }
      else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : fallback);
      return false;
    }
  };

  const results: ResultItem[] = [
    ...workspace.results.map((r) => ({ id: r.id, taskId: r.task_id ?? '', stepId: r.step_id ?? '', title: r.title, business: r.business, kind: r.kind as ResultItem['kind'], summary: r.summary, content: r.content, sample: r.sample, materialId: r.material_id, createdAt: r.created_at.slice(0, 10), createdAtFull: r.created_at })),
    ...(userId ? [] : PAST_RESULTS),
  ];
  const value: Ctx = {
    userId, askLogin, currentId, task, hasTask: !!selected, tasks: workspace.tasks, results, playbooks: workspace.playbooks, versions: workspace.versions, materials: workspace.materials, memories: workspace.memories,
    trashedMaterials: workspace.trashedMaterials,
    composer, setComposer, busy, saveStatus, ai, demoMode, mask,
    // 红点只代表一件事：有几件任务等我处理（和任务清单第一段是同一个数）。
    pendingCount: workspace.tasks.filter((t) => turnOf(stageOf(stateOf(t))) === 'mine').length,
    hasMore: workspace.taskCount > workspace.tasks.length || workspace.resultCount > workspace.results.length,
    submit, act, refresh, returnTo, setReturnTo, chatHandoff, setChatHandoff,
    primaryEngine,
    runUnderstandNow: async () => {
      const snap = live.current;
      const row = snap.workspace.tasks.find((t) => t.id === snap.currentId);
      if (!row || snap.busy) return;
      await aiRef.current('/api/understand', row);
    },
    runStepNow: async () => {
      const snap = live.current;
      const row = snap.workspace.tasks.find((t) => t.id === snap.currentId);
      if (!row || snap.busy) return;
      await aiRef.current('/api/run-step', row);
    },
    syncChatSessions: (chatSessions) => setWorkspace((w) => ({
      ...w,
      settings: w.settings
        ? { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), chatSessions }) }
        : userId ? { owner_id: userId, last_task_id: null, sample_cleared: false, demo_mode: false, composer: '', updated_at: '', kb: plain({ chatSessions }) } : null,
    })),
    adoptSop: async (o) => {
      const snap = live.current; const row = snap.workspace.tasks.find((t) => t.id === snap.currentId);
      if (!row || snap.busy || !userId) return { ok: false, similar: [] };
      setSaveStatus('保存中…');
      try {
        const r = await sopAdopt({ data: { taskId: row.id, revision: row.revision, mode: o.mode, title: o.title ?? '', force: !!o.force, ...(o.targetId ? { targetId: o.targetId } : {}), ...(o.saveSkills?.length ? { saveSkills: o.saveSkills } : {}) } });
        setSaveStatus(idle);
        if (!r.row) return { ok: false, similar: r.similar };
        await refresh(); notifyPeers(); return { ok: true, similar: [] };
      } catch (e) {
        setSaveStatus(idle);
        if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '已在其他页面变化'}（已为你拉取最新状态）`); }
        else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : 'SOP 没有存成功');
        return { ok: false, similar: [] };
      }
    },
    kbPaths: knownPaths(workspace.materials.map(materialPath), ((workspace.settings?.kb ?? {}) as Partial<KbState>).folders ?? []),
    addFolder: (path) => guard(() => folderAdd({ data: { path } }), '没有建成功'),
    chat: workspace.chat, assistant, layoutProposal, setLayoutProposal, taskPlan, setTaskPlan, sopProposal, setSopProposal, sopDraft, setSopDraft,
    stopAsk: () => { assistantAbort.current?.abort(); assistantAbort.current = null; },
    ask: async (surface, text, focus = {}) => {
      const message = text.trim();
      const hasAttach = (focus.materialIds?.length ?? 0) > 0 || (focus.images?.length ?? 0) > 0;
      if ((!message && !hasAttach) || assistant.busy) return null;
      if (!userId) { askLogin('登录后才能和 AI 对话'); return null; }
      if (isPrimaryDeviceEngine(primaryEngine) && !focus.forceBuiltin) {
        const pendingLabel = [message, focus.materialIds?.length ? `（引用了 ${focus.materialIds.length} 份资料）` : '', focus.images?.length ? `（附了 ${focus.images.length} 张图）` : ''].filter(Boolean).join(' ');
        setAssistant({ busy: true, status: '正在转交 Antigravity…', partial: '', pending: pendingLabel });
        try {
          const res = await dispatchChatFn({
            data: {
              surface,
              scope: surface,
              message,
              taskId: focus.taskId ?? null,
              playbookId: focus.playbookId ?? null,
              ...(focus.sessionId ? { sessionId: focus.sessionId } : {}),
              ...(focus.sessionTitle ? { sessionTitle: focus.sessionTitle } : {}),
              ...(focus.materialIds?.length ? { materialIds: focus.materialIds } : {}),
              ...(focus.images?.length ? { images: focus.images } : {}),
            },
          });
          setWorkspace((w) => ({
            ...w,
            chat: [...w.chat, { ...res.userMessage, suggestions: plain([]) } as ChatMessage].slice(-200),
            ...(res.chatSessions && w.settings ? { settings: { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), chatSessions: res.chatSessions }) } } : {}),
          }));
          await qc.invalidateQueries({ queryKey: ['bridge-state'] });
          return res.sessionId;
        } catch (e) {
          if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '转交 Antigravity 失败');
          return null;
        } finally {
          setAssistant({ busy: false, status: '', partial: '', pending: '' });
        }
      }
      const ctrl = new AbortController();
      assistantAbort.current = ctrl;
      const pendingLabel = [message, focus.materialIds?.length ? `（引用了 ${focus.materialIds.length} 份资料）` : '', focus.images?.length ? `（附了 ${focus.images.length} 张图）` : ''].filter(Boolean).join(' ');
      setAssistant({ busy: true, status: 'AI 正在准备…', partial: '', pending: pendingLabel });
      try {
        const data = (await aiStream('/api/assistant', {
          surface,
          message,
          taskId: focus.taskId ?? null,
          playbookId: focus.playbookId ?? null,
          ...(focus.sessionId ? { sessionId: focus.sessionId } : {}),
          ...(focus.sessionTitle ? { sessionTitle: focus.sessionTitle } : {}),
          ...(focus.materialIds?.length ? { materialIds: focus.materialIds } : {}),
          ...(focus.images?.length ? { images: focus.images } : {}),
        }, { status: (status) => setAssistant((a) => ({ ...a, status })), delta: (partial) => setAssistant((a) => ({ ...a, partial })), signal: ctrl.signal })) as { messages: ChatMessage[]; layout: LayoutChange[]; sop: SopProposal | null; kbChanged: number; taskPlan?: { create: string[]; remove: string[] }; sessionId?: string; chatSessions?: ChatSessionRecord[] };
        setWorkspace((w) => ({
          ...w,
          chat: [...w.chat, ...data.messages].slice(-200),
          ...(data.chatSessions && w.settings ? { settings: { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), chatSessions: data.chatSessions }) } } : {}),
        }));
        if (data.layout.length) setLayoutProposal(data.layout);
        if (data.taskPlan && (data.taskPlan.create.length || data.taskPlan.remove.length)) setTaskPlan(data.taskPlan);
        if (data.sop) setSopProposal(data.sop);
        if (data.kbChanged) { await refresh(); notifyPeers(); }
        return data.sessionId ?? null;
      } catch (e) {
        if (!isAuthError(e) && !isAbortError(e)) toast.error(e instanceof Error ? e.message : 'AI 这次没有回答成功');
        return null;
      } finally {
        if (assistantAbort.current === ctrl) assistantAbort.current = null;
        setAssistant({ busy: false, status: '', partial: '', pending: '' });
      }
    },
    resetChat: async () => { if (!userId) return; try { await chatClear(); setWorkspace((w) => ({ ...w, chat: [], ...(w.settings ? { settings: { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), chatSessions: [] }) } } : {}) })); notifyPeers(); } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '没有清空成功'); } },
    // 改任务的归属、母子关系或计划日期：先在页面上生效，后台存一份改动前的结构再保存；没存成功就退回去。
    changeLayout: async (changes, reason) => {
      if (!changes.length) return true;
      setWorkspace((w) => {
        const curKb = (w.settings?.kb ?? {}) as Partial<KbState>;
        const curMeta = curKb.taskMeta ?? {};
        const afterList = applyChanges(w.tasks.map((t) => layoutOf(t, curMeta)), changes);
        const next = new Map(afterList.map((l) => [l.id, l]));
        const nextMeta: Record<string, TaskMetaEntry> = { ...curMeta };
        for (const l of afterList) {
          const prevOrigin = curMeta[l.id]?.fanOutOrigin;
          if (l.parentId || l.startAt || l.dueDate || l.workflowStatus || prevOrigin) {
            nextMeta[l.id] = {
              ...(l.parentId ? { parentId: l.parentId } : {}),
              ...(l.startAt ? { startAt: l.startAt } : {}),
              ...(l.dueDate ? { dueDate: l.dueDate } : {}),
              ...(l.workflowStatus ? { workflowStatus: l.workflowStatus } : {}),
              ...(prevOrigin ? { fanOutOrigin: prevOrigin } : {}),
            };
          } else {
            delete nextMeta[l.id];
          }
        }
        return {
          ...w,
          tasks: w.tasks.map((t) => {
            const m = next.get(t.id);
            return m ? { ...t, project: m.project, priority: m.priority, horizon: m.horizon } : t;
          }),
          settings: w.settings
            ? { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), taskMeta: nextMeta }) }
            : userId ? { owner_id: userId, last_task_id: null, sample_cleared: false, demo_mode: false, composer: '', updated_at: '', kb: plain({ taskMeta: nextMeta }) } : null,
        };
      });
      if (!userId) return true;
      layoutSaves.current += 1; setSaveStatus('保存中…');
      // 连续的改动按先后顺序一件件保存，后点的不会被先点的盖掉。
      const run = layoutQueue.current.then(() => layoutSave({ data: { changes, ...(reason ? { reason } : {}) } }));
      layoutQueue.current = run.then(() => undefined, () => undefined);
      try { await run; notifyPeers(); return true; }
      catch (e) { if (!isAuthError(e)) { toast.error(e instanceof Error ? e.message : '没有改成功'); await refresh().catch(() => undefined); } return false; }
      finally { layoutSaves.current -= 1; if (!layoutSaves.current) setSaveStatus(idle); }
    },
    saveViewPref: async (board, pref) => {
      const applyPrefs = (cur: ViewPrefs): ViewPrefs => {
        const next: ViewPrefs = { ...cur };
        if (pref === null) delete next[board];
        else (next as Record<string, unknown>)[board] = pref;
        return next;
      };
      if (!userId) {
        const next = applyPrefs(guestViewPrefs);
        setGuestViewPrefs(next);
        try { if (typeof window !== 'undefined') window.localStorage.setItem(VIEW_PREFS_LS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
        return true;
      }
      setWorkspace((w) => {
        const curKb = (w.settings?.kb ?? {}) as Partial<KbState>;
        const nextPrefs = applyPrefs(curKb.viewPrefs ?? {});
        return {
          ...w,
          settings: w.settings
            ? { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), viewPrefs: nextPrefs }) }
            : { owner_id: userId, last_task_id: null, sample_cleared: false, demo_mode: false, composer: '', updated_at: '', kb: plain({ viewPrefs: nextPrefs }) },
        };
      });
      try {
        const res = await viewPrefsSave({ data: { board, pref } });
        setWorkspace((w) => (
          w.settings
            ? { ...w, settings: { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), viewPrefs: res.viewPrefs }) } }
            : w
        ));
        notifyPeers();
        return true;
      } catch (e) {
        if (!isAuthError(e)) {
          toast.error(e instanceof Error ? e.message : '展示规则没有保存成功');
          await refresh().catch(() => undefined);
        }
        return false;
      }
    },
    setDemoMode: async (on) => { setDemo(on); if (userId) await settings({ data: { demo_mode: on } }).catch((e) => { if (!isAuthError(e)) toast.error('开关没有保存成功'); }); },
    updateResult: async (id, content) => {
      if (!userId || !workspace.results.some((r) => r.id === id)) { toast.info('示例内容不能保存修改，登录后做一件真实的事再改'); return false; }
      const expectedContent = workspace.results.find((r) => r.id === id)?.content;
      try {
        const saved = await resultSave({ data: { id, content, ...(expectedContent !== undefined ? { expectedContent } : {}) } });
        setWorkspace((w) => ({ ...w, results: w.results.map((r) => (r.id === id ? saved : r)) }));
        notifyPeers();
        return true;
      } catch (e) {
        if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '已在其他页面更新'}（已为你拉取最新状态）`); }
        else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '保存失败');
        return false;
      }
    },
    kb: (() => {
      const k = {
        roots: [] as string[],
        folders: [],
        workspace: '',
        chat: [],
        fixedAt: null,
        conflicts: [] as Conflict[],
        conflictMutedPairs: [] as string[],
        chatSessions: [] as ChatSessionRecord[],
        taskMeta: {} as Record<string, TaskMetaEntry>,
        viewPrefs: (userId ? {} : guestViewPrefs) as ViewPrefs,
        systemDefaultSops: {} as KbState['systemDefaultSops'],
        ...((workspace.settings?.kb ?? {}) as Partial<KbState>),
      };
      return {
        ...k,
        roots: k.roots.length ? k.roots : k.workspace ? [k.workspace] : [],
        viewPrefs: userId ? (k.viewPrefs ?? {}) : guestViewPrefs,
        systemDefaultSops: k.systemDefaultSops ?? {},
      };
    })(),
    // 直接上传文件或图片：文档在浏览器端抽出纯文字、图片走双轨识图，只保存文字入知识库。
    addFile: async (file, opts) => {
      if (!userId) { askLogin('登录后才能上传资料'); return null; }
      if (isLegacyOfficeFile(file.name)) { toast.error(LEGACY_OFFICE_HINT); return null; }
      if (!isImageFile(file) && !isReadable(file.name)) { toast.error('暂不支持这种格式，请传 PNG/JPG/WebP 图片，或 HTML、PDF、DOCX、PPTX、XLSX、MD、TXT 文档'); return null; }
      if (file.size > MAX_FILE_BYTES) { toast.error('这个文件超过 20 MB 上限，请先拆分或压缩后再传'); return null; }
      try {
        let title = file.name.replace(/\.[^.]+$/, '').slice(0, 120) || '上传的资料';
        let content = '';
        const isImg = isImageFile(file) || isImageFileName(file.name);
        const source = `${isImg ? '上传原图' : '上传文件'}：${file.name}`.slice(0, 200);
        const path = file.name.slice(0, 300);
        let okMsg = '已读取并存入知识库';
        if (isImg) {
          const img = await readImageAttachment(file, { preservePng: true, maxUrl: 900_000, maxDim: 1600 });
          if (!img) return null;
          const ocr = await imageExtract({ data: { image: img, note: '' } });
          if (!ocr.content.trim()) {
            toast.error(ocr.warnings[0] || '这张图片里没有识别到文字');
            return null;
          }
          title = ocr.title.slice(0, 120) || title;
          content = ocr.content.trim().slice(0, MAX_CHARS);
          okMsg = ocr.engine === 'macos_vision'
            ? `已读取「${file.name}」（macOS 本机 OCR）并存入知识库`
            : `已读取「${file.name}」并存入知识库`;
        } else {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const parsed = await parseDocumentBytes(file.name, bytes);
          if (parsed.kind !== 'ok') {
            toast.error('message' in parsed ? parsed.message : '这个文件里没有读到文字');
            return null;
          }
          if (parsed.overCap && !opts?.allowTruncate) {
            toast.error(`「${file.name}」约 ${(parsed.totalChars / 10000).toFixed(1)} 万字，超过了单份 4 万字上限；请先在知识库页导入引导或等大文件拆分后再切分`, { duration: 6000 });
            return null;
          }
          content = parsed.text.slice(0, MAX_CHARS);
          if (parsed.overCap) okMsg = '文件超过 4 万字，已按你的选择存入开头 4 万字';
        }
        const saved = await matSave({ data: { kind: 'knowledge', category: cleanCategory(opts?.category ?? ''), path, title, content, alias: '', real_name: '', source } });
        await refresh();
        notifyPeers();
        toast.success(okMsg);
        const groups = await dupFind({ data: { ids: [saved.id] } }).catch(() => []);
        const moved = groups.length ? await askDuplicates(groups) : {};
        return moved[saved.id] ?? saved.id;
      } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '文件没有保存成功'); return null; }
    },
    saveMaterial: (m) => guard(() => matSave({ data: m }), '资料没有保存成功'),
    removeMaterial: (id) => guard(() => matDelete({ data: { id } }), '删除失败'),
    saveMemory: (m) => guard(() => memSave({ data: m }), '偏好记忆没有保存成功'),
    settleMemory: (m) => guard(() => memSettle({ data: m }), '偏好状态没有更新成功'),
    adoptMemoryToSop: async (m) => {
      try { const res = await memAdopt({ data: m }); await refresh(); notifyPeers(); return { playbookTitle: res.playbookTitle, version: res.version, stepTitle: res.stepTitle, changed: res.changed }; }
      catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '写入 SOP 失败'); return null; }
    },
    removeMemory: (id) => guard(() => memDelete({ data: { id } }), '删除偏好失败'),
    removeTasks: async (ids, withFiles) => {
      if (!ids.length) return true;
      // 访客的示例只在这个页面里，直接拿掉。
      if (!userId) { setWorkspace((w) => ({ ...w, tasks: w.tasks.filter((t) => !ids.includes(t.id)), results: w.results.filter((r) => !r.task_id || !ids.includes(r.task_id)) })); return true; }
      const ok = await guard(() => tasksDelete({ data: { ids, withFiles } }), '删除失败');
      if (ok && ids.includes(lastId)) setLastId('');
      return ok;
    },
    removeResult: (id) => (userId ? guard(() => resultDelete({ data: { id } }), '删除失败') : Promise.resolve(false)),
    removePlaybook: (id) => guard(() => sopDelete({ data: { id } }), '删除失败'),
    removeMaterials: (ids) => guard(() => matsDelete({ data: { ids } }), '删除失败'),
    removeCategory: (path) => guard(() => catDelete({ data: { path } }), '删除失败'),
    restoreMaterials: (ids) => guard(() => matsRestore({ data: { ids } }), '恢复失败'),
    purgeMaterials: (ids) => guard(() => matsPurge({ data: { ids } }), '彻底删除失败'),
    emptyTrash: () => guard(() => trashEmpty(), '清空回收站失败'),
    createKnowledgeFile: (input) => guard(() => fileCreate({ data: input }), '文件没有保存成功'),
    suggestKnowledgePlacement: async (input) => {
      try { return await placementSuggest({ data: input }); }
      catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '没有给出归档建议，请稍后再试'); return null; }
    },
    wipeAll: async () => { const ok = await guard(() => wipe({ data: { confirm: WIPE_WORD } }), '没有清空成功'); if (ok) { setLastId(''); setComposer(''); } return ok; },
    importClients: async (rows, source) => { try { const r = await matImport({ data: { rows, source } }); await refresh(); notifyPeers(); return r.count; } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '导入没有成功'); return 0; } },
    loadMore: async () => {
      if (!userId) return;
      const more = await get({ data: { offset: pageOffset } }); setPageOffset((v) => v + 50);
      setWorkspace((w) => ({ ...w, tasks: [...w.tasks, ...more.tasks.filter((t) => !w.tasks.some((x) => x.id === t.id))], results: [...w.results, ...more.results.filter((t) => !w.results.some((x) => x.id === t.id))] }));
    },
  };
  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>;
}
export function useWorkbench() { const c = useContext(WorkbenchContext); if (!c) throw new Error('缺少工作台'); return c; }
