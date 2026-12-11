import { Component, createContext, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useParams } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { toast } from 'sonner';
import type { Json, Tables } from '@/integrations/supabase/types';
import { notifyLocalWorkspaceWrite } from '@/hooks/use-cloud-auto-sync';
import { aiStream, isAbortError } from './ai-stream';
import { useAuth } from './auth-context';
import { dispatchChatTurnFn } from './bridge.functions';
import { isDeviceExecutor, isPrimaryDeviceEngine } from './device-bridge';
import { parseDocumentBytes } from './doc-parser';
import { askDuplicates } from './duplicate-ask';
import { isImageFile, readImageAttachment } from './image-upload';
import { LEGACY_OFFICE_HINT, MAX_CHARS, MAX_FILE_BYTES, UNSORTED, cleanCategory, isImageFileName, isLegacyOfficeFile, isReadable, knownPaths } from './knowledge';
import { findKnowledgeDuplicates } from './knowledge-dedupe.functions';
import { PAST_RESULTS } from './mock/demo';
import type { ResultItem } from './mock/types';
import { extractKnowledgeImageFn } from './ocr.functions';
import { isAuthError } from './preview-session';
import { kbShape, viewPrefsSchema } from './settings-shape';
import {
  KnowledgeProvider,
  useKnowledgeStore,
  type KnowledgeContextValue,
  type Material,
  type MaterialDraft,
} from './store/KnowledgeContext';
import {
  MethodologyProvider,
  useMethodologyStore,
  type AdoptSopOptions,
  type MethodologyContextValue,
} from './store/MethodologyContext';
import {
  SessionProvider,
  useSessionStore,
  type KbState,
  type SessionContextValue,
} from './store/SessionContext';
import {
  TasksProvider,
  useTasksStore,
  type AiRunState,
  type TaskMetaEntry,
  type TaskRecord,
  type TasksContextValue,
} from './store/TasksContext';
import {
  TuningProvider,
  useTuningStore,
  type AdoptMemoryInput,
  type MemoryItem,
  type SaveMemoryInput,
  type SettleMemoryInput,
  type TuningContextValue,
} from './store/TuningContext';
import {
  UiPanelProvider,
  useUiPanelStore,
  type AssistantState,
  type ChatHandoff,
  type ChatMessage,
  type ReturnToLink,
  type SopDraftSeed,
  type SopProposal,
  type Surface,
  type UiPanelContextValue,
} from './store/UiPanelContext';
import { applyChanges, stageOf, turnOf, type Layout, type LayoutChange, type WorkflowStatus } from './task-tree';
import { applyAction, initialTask, needsUnderstanding, pendingWork, resultsFor, upgradeState, type TaskState, type UserAction } from './workbench-engine';
import * as wbFns from './workbench.functions';
import { createWorkspaceBroadcaster, isConflictError } from './workspace-sync';

export {
  useKnowledgeStore,
  useMethodologyStore,
  useSessionStore,
  useTasksStore,
  useTuningStore,
  useUiPanelStore,
};
export type {
  AdoptMemoryInput,
  AdoptSopOptions,
  AiRunState,
  AssistantState,
  ChatHandoff,
  ChatMessage,
  KbState,
  KnowledgeContextValue,
  Material,
  MaterialDraft,
  MemoryItem,
  MethodologyContextValue,
  ReturnToLink,
  SaveMemoryInput,
  SessionContextValue,
  SettleMemoryInput,
  SopDraftSeed,
  SopProposal,
  Surface,
  TaskMetaEntry,
  TaskRecord,
  TasksContextValue,
  TuningContextValue,
  UiPanelContextValue,
};

type Workspace = Awaited<ReturnType<typeof wbFns.getWorkspace>>;

export const materialName = (m: Material, demo: boolean) => (demo && m.kind === 'client' ? m.alias || '客户' : m.title);
export const materialGroup = (m: Material) => (m.kind === 'client' ? '客户资料' : m.kind === 'business' ? `我的业务${m.category ? ` · ${m.category}` : ''}` : `知识库 · ${m.category || '未分类'}`);
// 一份资料在知识库这棵树里的位置。
export const materialPath = (m: Pick<Material, 'kind' | 'category'>) => (m.kind === 'business' ? `我的业务/${m.category || '其他'}` : m.kind === 'client' ? '客户资料' : m.category || UNSORTED);

export const layoutOf = (t: Tables<'workbench_tasks'>, taskMeta?: Record<string, TaskMetaEntry>): Layout => {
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

export type Ctx = SessionContextValue &
  TasksContextValue &
  MethodologyContextValue &
  KnowledgeContextValue &
  TuningContextValue &
  UiPanelContextValue;

export const WIPE_WORD = '删除全部';
export const WORKSPACE_PAGE_SIZE = 50;
const MAX_REFRESH_PAGES = 4;
const MAX_HYDRATED_TASKS = 12;
const TASK_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TaskDetailStatus {
  taskId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'missing' | 'error';
  retry: () => void;
}

const defaultTaskDetailStatus: TaskDetailStatus = { taskId: null, status: 'idle', retry: () => undefined };
export const TaskDetailStatusContext = createContext<TaskDetailStatus>(defaultTaskDetailStatus);

export function useTaskDetailStatus(): TaskDetailStatus {
  return useContext(TaskDetailStatusContext);
}

export const WorkbenchContext = createContext<Ctx | null>(null);
const guestWorkspace: Workspace = { tasks: [], results: [], playbooks: [], versions: [], settings: null, materials: [], trashedMaterials: [], taskCount: 0, resultCount: 0, chat: [], memories: [] };
const GUEST = '访客体验 · 不保存';
const plain = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v)) as NonNullable<Json>;

export function isTaskUuid(id: string | null | undefined): id is string {
  return typeof id === 'string' && TASK_UUID_RE.test(id);
}

function normalizeTaskRow(row: TaskRecord): TaskRecord {
  return { ...row, state: plain(upgradeState(row.state)) };
}

function normalizeWorkspace(data: Workspace): Workspace {
  return { ...data, tasks: data.tasks.map(normalizeTaskRow) };
}

// 当轻量列表版本领先于已水合详情时，先采用新版本的步骤/产出文案与状态，同时暂留已水合的配图字段直至详情回拉完成，
// 避免 12s 水位刷新瞬间清空 UI 配图或触发 ItemImages 误覆盖已落盘图片。
export function preserveImagesAcrossLightweight(lightweightState: TaskState, hydratedState: TaskState): TaskState {
  const images = lightweightState.images.length > 0 ? lightweightState.images : hydratedState.images;
  const keptImages =
    lightweightState.keptImages && Object.keys(lightweightState.keptImages).length > 0
      ? lightweightState.keptImages
      : hydratedState.keptImages && Object.keys(hydratedState.keptImages).length > 0
        ? hydratedState.keptImages
        : undefined;
  const hydratedOutByStep = new Map(hydratedState.outputs.map((o) => [o.stepId, o]));
  const outputs = lightweightState.outputs.map((out) => {
    const prevOut = hydratedOutByStep.get(out.stepId);
    if (!prevOut || !out.items.length) return out;
    const prevItemsById = new Map(prevOut.items.map((it) => [it.id, it]));
    let anyPreserved = false;
    const items = out.items.map((item) => {
      if (item.images?.length) return item;
      const prevItem = prevItemsById.get(item.id);
      if (prevItem?.images?.length) {
        anyPreserved = true;
        return { ...item, images: prevItem.images };
      }
      return item;
    });
    return anyPreserved ? { ...out, items } : out;
  });
  const next: TaskState = { ...lightweightState, images, outputs };
  if (keptImages) next.keptImages = keptImages;
  else delete next.keptImages;
  return next;
}

export function mergeLightweightWithHydrated(
  lightweight: TaskRecord,
  hydrated: TaskRecord | undefined,
): { row: TaskRecord; needsDetailRefetch: boolean } {
  if (!hydrated) return { row: lightweight, needsDetailRefetch: true };
  if (lightweight.revision < hydrated.revision) {
    return { row: hydrated, needsDetailRefetch: false };
  }
  if (lightweight.revision === hydrated.revision) {
    const merged: TaskRecord = {
      ...hydrated,
      title: lightweight.title,
      project: lightweight.project,
      priority: lightweight.priority,
      horizon: lightweight.horizon,
      updated_at: lightweight.updated_at,
    };
    return {
      row: merged,
      needsDetailRefetch: lightweight.updated_at > hydrated.updated_at,
    };
  }
  const mergedState = preserveImagesAcrossLightweight(upgradeState(lightweight.state), upgradeState(hydrated.state));
  return {
    row: { ...lightweight, state: plain(mergedState) },
    needsDetailRefetch: true,
  };
}

export function upsertHydratedTask(
  cache: Record<string, TaskRecord>,
  row: TaskRecord,
  keepIds: (string | null | undefined)[] = [],
  maxEntries = MAX_HYDRATED_TASKS,
): Record<string, TaskRecord> {
  const cur = cache[row.id];
  if (cur) {
    if (row.revision < cur.revision) return cache;
    if (row.revision === cur.revision && row.updated_at < cur.updated_at) return cache;
  }
  const next: Record<string, TaskRecord> = { ...cache, [row.id]: row };
  const keys = Object.keys(next);
  if (keys.length <= maxEntries) return next;
  const pinned = new Set<string>([row.id, ...keepIds.filter((x): x is string => Boolean(x))]);
  for (const k of keys) {
    if (Object.keys(next).length <= maxEntries) break;
    if (!pinned.has(k)) delete next[k];
  }
  return next;
}

export function reconcileTasksWithHydrated(
  listTasks: TaskRecord[],
  hydratedById: Record<string, TaskRecord>,
  includeTaskId?: string | null,
): TaskRecord[] {
  const seen = new Set<string>();
  const merged = listTasks.map((row) => {
    seen.add(row.id);
    return mergeLightweightWithHydrated(row, hydratedById[row.id]).row;
  });
  if (includeTaskId && !seen.has(includeTaskId) && hydratedById[includeTaskId]) {
    merged.push(hydratedById[includeTaskId]!);
  }
  return merged;
}

export function reconcileResultsWithHydrated<T extends { id: string }>(
  listResults: T[],
  hydratedResults: T[] | undefined,
): T[] {
  if (!hydratedResults?.length) return listResults;
  const byId = new Map<string, T>();
  for (const r of listResults) byId.set(r.id, r);
  const extras: T[] = [];
  for (const r of hydratedResults) {
    if (byId.has(r.id)) byId.set(r.id, r);
    else extras.push(r);
  }
  return [...listResults.map((r) => byId.get(r.id)!), ...extras];
}

export function computeRefreshOffsets(
  currentPageOffset: number,
  firstPage: Pick<Workspace, 'taskCount' | 'resultCount'>,
  pageSize = WORKSPACE_PAGE_SIZE,
  maxPages = MAX_REFRESH_PAGES,
): number[] {
  const targetPages = Math.min(maxPages, Math.max(1, Math.ceil(currentPageOffset / pageSize)));
  const maxRows = Math.max(firstPage.taskCount, firstPage.resultCount);
  const offsets: number[] = [];
  for (let p = 1; p < targetPages; p++) {
    const offset = p * pageSize;
    if (offset >= maxRows) break;
    offsets.push(offset);
  }
  return offsets;
}

export function mergeWorkspacePage(base: Workspace, page: Workspace): Workspace {
  const seenTasks = new Set(base.tasks.map((t) => t.id));
  const nextTasks = [...base.tasks, ...page.tasks.filter((t) => !seenTasks.has(t.id))];
  const seenResults = new Set(base.results.map((r) => r.id));
  const nextResults = [...base.results, ...page.results.filter((r) => !seenResults.has(r.id))];
  return {
    ...base,
    tasks: nextTasks,
    results: nextResults,
    taskCount: page.taskCount,
    resultCount: page.resultCount,
  };
}

function useStableSlice<T>(value: T): T {
  const ref = useRef<{ json: string; value: T } | null>(null);
  const nextJson = JSON.stringify(value) ?? '';
  if (!ref.current || ref.current.json !== nextJson) {
    ref.current = { json: nextJson, value };
  }
  return ref.current.value;
}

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
  const get = useServerFn(wbFns.getWorkspace);
  const { data } = useSuspenseQuery({ queryKey: ['workspace', userId], queryFn: () => get({ data: { offset: 0 } }), staleTime: Infinity, refetchOnWindowFocus: false, retry: (count, err) => !isAuthError(err) && count < 1 });
  return <WorkbenchState initial={data} userId={userId}>{children}</WorkbenchState>;
}

const PENDING_INPUT = 'xiansuo-pending-input';
const VIEW_PREFS_LS_KEY = 'xiansuo-view-prefs-v1';

function WorkbenchState({ children, initial, userId }: { children: ReactNode; initial: Workspace; userId: string | null }) {
  const { user, mode: authMode, askLogin } = useAuth();
  const userEmail = userId ? (user?.email ?? null) : null;
  // 以服务端真实状态为准（不再在浏览器本地虚构 paused=true，避免后台续跑或 12s 水位刷新状态打架）。
  const [workspace, setWorkspace] = useState(() => normalizeWorkspace(initial));
  const [hydratedById, setHydratedById] = useState<Record<string, TaskRecord>>({});
  const hydratedByIdRef = useRef(hydratedById);
  hydratedByIdRef.current = hydratedById;
  const [hydratedResultsByTaskId, setHydratedResultsByTaskId] = useState<Record<string, Workspace['results']>>({});
  const [guestViewPrefs, setGuestViewPrefs] = useState<KbState['viewPrefs']>({});
  const guestViewPrefsRef = useRef(guestViewPrefs);
  guestViewPrefsRef.current = guestViewPrefs;

  useEffect(() => {
    if (userId || typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(VIEW_PREFS_LS_KEY);
      if (raw) setGuestViewPrefs(viewPrefsSchema.parse(JSON.parse(raw)));
    } catch { /* ignore */ }
  }, [userId]);

  const [composer, setComposer] = useState(initial.settings?.composer ?? '');
  const [lastId, setLastId] = useState(initial.settings?.last_task_id ?? initial.tasks[0]?.id ?? '');
  const lastIdRef = useRef(lastId);
  lastIdRef.current = lastId;
  const [pageOffset, setPageOffset] = useState(WORKSPACE_PAGE_SIZE);
  const pageOffsetRef = useRef(pageOffset);
  pageOffsetRef.current = pageOffset;
  const loadingMoreRef = useRef<Promise<void> | null>(null);
  const [saveStatus, setSaveStatus] = useState(userId ? '已保存到云端' : GUEST);
  const [demoMode, setDemo] = useState(initial.settings?.demo_mode ?? false);
  const [ai, setAi] = useState<AiRunState>({ active: false, status: '', text: '', trace: [] });
  const [assistant, setAssistant] = useState<AssistantState>({ busy: false, status: '', partial: '', pending: '' });
  const assistantAbort = useRef<AbortController | null>(null);
  const [layoutProposal, setLayoutProposal] = useState<LayoutChange[] | null>(null);
  const [taskPlan, setTaskPlan] = useState<{ create: string[]; remove: string[] } | null>(null);
  const [sopProposal, setSopProposal] = useState<SopProposal | null>(null);
  const [sopDraft, setSopDraft] = useState<SopDraftSeed | null>(null);
  const [returnTo, setReturnTo] = useState<ReturnToLink | null>(null);
  const [chatHandoff, setChatHandoff] = useState<ChatHandoff | null>(null);

  const params = useParams({ strict: false });
  const location = useLocation();
  const routeId = 'id' in params ? params.id : undefined;
  const inTask = location.pathname.startsWith('/tasks/');
  const activeRouteId = inTask && routeId ? routeId : null;
  const activeRouteIdRef = useRef(activeRouteId);
  activeRouteIdRef.current = activeRouteId;
  const currentId = activeRouteId ?? lastId;

  const cloudCreate = useServerFn(wbFns.createTask);
  const cloudMutate = useServerFn(wbFns.mutateTask);
  const settings = useServerFn(wbFns.saveSettings);
  const resultSave = useServerFn(wbFns.saveResult);
  const get = useServerFn(wbFns.getWorkspace);
  const taskDetailGet = useServerFn(wbFns.getTaskDetail);
  const watermarkGet = useServerFn(wbFns.getWorkspaceWatermark);
  const sopAdopt = useServerFn(wbFns.adoptSop);
  const folderAdd = useServerFn(wbFns.addKnowledgeFolder);
  const layoutSave = useServerFn(wbFns.changeTaskLayout);
  const viewPrefsSave = useServerFn(wbFns.saveViewPrefs);
  const chatClear = useServerFn(wbFns.clearChat);
  const tasksDelete = useServerFn(wbFns.deleteTasks);
  const resultDelete = useServerFn(wbFns.deleteResult);
  const sopDelete = useServerFn(wbFns.deletePlaybook);
  const matsDelete = useServerFn(wbFns.deleteMaterials);
  const catDelete = useServerFn(wbFns.deleteCategory);
  const wipe = useServerFn(wbFns.wipeMyData);
  const matsRestore = useServerFn(wbFns.restoreMaterials);
  const matsPurge = useServerFn(wbFns.purgeMaterials);
  const trashEmpty = useServerFn(wbFns.emptyTrash);
  const fileCreate = useServerFn(wbFns.createKnowledgeFile);
  const placementSuggest = useServerFn(wbFns.suggestKnowledgePlacement);
  const dupFind = useServerFn(findKnowledgeDuplicates);
  const matSave = useServerFn(wbFns.saveMaterial);
  const matDelete = useServerFn(wbFns.deleteMaterial);
  const matImport = useServerFn(wbFns.importMaterials);
  const imageExtract = useServerFn(extractKnowledgeImageFn);
  const memSave = useServerFn(wbFns.saveMemory);
  const memSettle = useServerFn(wbFns.settleMemory);
  const memAdopt = useServerFn(wbFns.adoptMemoryToSop);
  const memDelete = useServerFn(wbFns.deleteMemory);
  const dispatchChatFn = useServerFn(dispatchChatTurnFn);

  const qc = useQueryClient();
  const mutation = useMutation({ mutationFn: cloudMutate });
  const create = useMutation({ mutationFn: cloudCreate });

  const fnsRef = useRef({
    settings,
    resultSave,
    get,
    taskDetailGet,
    watermarkGet,
    sopAdopt,
    folderAdd,
    layoutSave,
    viewPrefsSave,
    chatClear,
    tasksDelete,
    resultDelete,
    sopDelete,
    matsDelete,
    catDelete,
    wipe,
    matsRestore,
    matsPurge,
    trashEmpty,
    fileCreate,
    placementSuggest,
    dupFind,
    matSave,
    matDelete,
    matImport,
    imageExtract,
    memSave,
    memSettle,
    memAdopt,
    memDelete,
    dispatchChatFn,
    mutateAsync: mutation.mutateAsync,
    createAsync: create.mutateAsync,
    qc,
  });
  fnsRef.current = {
    settings,
    resultSave,
    get,
    taskDetailGet,
    watermarkGet,
    sopAdopt,
    folderAdd,
    layoutSave,
    viewPrefsSave,
    chatClear,
    tasksDelete,
    resultDelete,
    sopDelete,
    matsDelete,
    catDelete,
    wipe,
    matsRestore,
    matsPurge,
    trashEmpty,
    fileCreate,
    placementSuggest,
    dupFind,
    matSave,
    matDelete,
    matImport,
    imageExtract,
    memSave,
    memSettle,
    memAdopt,
    memDelete,
    dispatchChatFn,
    mutateAsync: mutation.mutateAsync,
    createAsync: create.mutateAsync,
    qc,
  };

  const recordHydratedTask = useCallback((row: TaskRecord, taskResults?: Workspace['results']) => {
    const normalized = normalizeTaskRow(row);
    const nextSync = upsertHydratedTask(hydratedByIdRef.current, normalized, [activeRouteIdRef.current, lastIdRef.current]);
    hydratedByIdRef.current = nextSync;
    setHydratedById((prev) => {
      const next = upsertHydratedTask(prev, normalized, [activeRouteIdRef.current, lastIdRef.current]);
      hydratedByIdRef.current = next;
      return next;
    });
    if (taskResults !== undefined) {
      setHydratedResultsByTaskId((prev) => ({ ...prev, [normalized.id]: taskResults }));
    }
  }, []);

  const dropHydratedTasks = useCallback((ids: string[]) => {
    if (!ids.length) return;
    const idSet = new Set(ids);
    let syncChanged = false;
    const syncNext: Record<string, TaskRecord> = {};
    for (const [k, v] of Object.entries(hydratedByIdRef.current)) {
      if (idSet.has(k)) syncChanged = true;
      else syncNext[k] = v;
    }
    if (syncChanged) hydratedByIdRef.current = syncNext;
    setHydratedById((prev) => {
      let changed = false;
      const next: Record<string, TaskRecord> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (idSet.has(k)) changed = true;
        else next[k] = v;
      }
      if (changed) hydratedByIdRef.current = next;
      return changed ? next : prev;
    });
    setHydratedResultsByTaskId((prev) => {
      let changed = false;
      const next: Record<string, Workspace['results']> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (idSet.has(k)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
  }, []);

  const clearAllHydratedTasks = useCallback(() => {
    hydratedByIdRef.current = {};
    setHydratedById({});
    setHydratedResultsByTaskId({});
  }, []);

  const listRowForActive = useMemo(
    () => (activeRouteId ? workspace.tasks.find((t) => t.id === activeRouteId) : undefined),
    [workspace.tasks, activeRouteId],
  );
  const hydratedForActive = activeRouteId ? hydratedById[activeRouteId] : undefined;
  const activeNeedsDetail = useMemo(() => {
    if (!userId || !isTaskUuid(activeRouteId)) return false;
    if (!hydratedForActive) return true;
    if (!listRowForActive) return false;
    return (
      listRowForActive.revision > hydratedForActive.revision ||
      (listRowForActive.revision === hydratedForActive.revision &&
        listRowForActive.updated_at > hydratedForActive.updated_at)
    );
  }, [userId, activeRouteId, hydratedForActive, listRowForActive]);

  const detailTriggerKey = listRowForActive
    ? `${listRowForActive.revision}:${listRowForActive.updated_at}`
    : hydratedForActive
      ? `${hydratedForActive.revision}:${hydratedForActive.updated_at}`
      : 'missing';

  const detailQuery = useQuery({
    queryKey: ['task-detail', userId, activeRouteId, detailTriggerKey],
    queryFn: async () => {
      if (!activeRouteId) return null;
      return fnsRef.current.taskDetailGet({ data: { id: activeRouteId } });
    },
    enabled: activeNeedsDetail,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: (count, err) => !isAuthError(err) && count < 1,
  });

  useEffect(() => {
    if (!userId || !activeRouteId || !isTaskUuid(activeRouteId)) return;
    if (!detailQuery.isFetched || detailQuery.isError) return;
    if (detailQuery.data === null) {
      dropHydratedTasks([activeRouteId]);
      return;
    }
    if (detailQuery.data?.task && detailQuery.data.task.id === activeRouteId) {
      recordHydratedTask(detailQuery.data.task, detailQuery.data.results);
    }
  }, [userId, activeRouteId, detailQuery.isFetched, detailQuery.isError, detailQuery.data, recordHydratedTask, dropHydratedTasks]);

  // 退出任务页再重新进入时：即使本地 hydratedById 已有旧缓存，也立刻在后台静默校验服务端最新详情与跨设备状态，
  // 确保外部 Antigravity / MCP 在离页期间回传的理解或步骤成果瞬间接上，不再卡在退出前的旧画面。
  const syncActiveTaskFresh = useCallback(
    async (taskId: string) => {
      if (!userId || !isTaskUuid(taskId)) return;
      void fnsRef.current.qc.invalidateQueries({ queryKey: ['bridge-state', userId] });
      const detail = await fnsRef.current.taskDetailGet({ data: { id: taskId } }).catch(() => undefined);
      if (activeRouteIdRef.current !== taskId) return;
      if (detail === null) {
        dropHydratedTasks([taskId]);
        return;
      }
      if (detail?.task && detail.task.id === taskId) {
        const normalized = normalizeTaskRow(detail.task);
        recordHydratedTask(normalized, detail.results);
        setWorkspace((w) => {
          const idx = w.tasks.findIndex((t) => t.id === normalized.id);
          if (idx < 0) return w;
          const prev = w.tasks[idx]!;
          if (prev.revision === normalized.revision && prev.updated_at === normalized.updated_at) return w;
          const nextTasks = [...w.tasks];
          nextTasks[idx] = normalized;
          return { ...w, tasks: nextTasks };
        });
      }
    },
    [userId, dropHydratedTasks, recordHydratedTask],
  );
  const syncActiveTaskFreshRef = useRef(syncActiveTaskFresh);
  syncActiveTaskFreshRef.current = syncActiveTaskFresh;

  useEffect(() => {
    if (!userId || !activeRouteId || !isTaskUuid(activeRouteId)) return;
    // 首次进入任务页时 detailQuery 已会自动拉取完整详情；仅在“退出后再回到已缓存的任务页”时主动静默重校验，避免重复请求。
    if (hydratedByIdRef.current[activeRouteId]) {
      void syncActiveTaskFreshRef.current(activeRouteId);
    } else {
      void fnsRef.current.qc.invalidateQueries({ queryKey: ['bridge-state', userId] });
    }
  }, [userId, activeRouteId]);

  const effectiveHydratedById = useMemo(() => {
    const qTask = detailQuery.data?.task;
    if (!qTask || !activeRouteId || qTask.id !== activeRouteId) return hydratedById;
    const normalized = normalizeTaskRow(qTask);
    const cur = hydratedById[normalized.id];
    if (cur && normalized.revision < cur.revision) return hydratedById;
    if (cur && normalized.revision === cur.revision && normalized.updated_at <= cur.updated_at) return hydratedById;
    return { ...hydratedById, [normalized.id]: normalized };
  }, [hydratedById, detailQuery.data?.task, activeRouteId]);

  const effectiveHydratedResultsByTaskId = useMemo(() => {
    const qData = detailQuery.data;
    if (!qData?.task || !activeRouteId || qData.task.id !== activeRouteId) return hydratedResultsByTaskId;
    return { ...hydratedResultsByTaskId, [qData.task.id]: qData.results };
  }, [hydratedResultsByTaskId, detailQuery.data, activeRouteId]);

  const mergedTasks = useMemo(
    () => reconcileTasksWithHydrated(workspace.tasks, effectiveHydratedById, currentId),
    [workspace.tasks, effectiveHydratedById, currentId],
  );
  const mergedRawResults = useMemo(
    () => reconcileResultsWithHydrated(workspace.results, currentId ? effectiveHydratedResultsByTaskId[currentId] : undefined),
    [workspace.results, effectiveHydratedResultsByTaskId, currentId],
  );
  const selected = useMemo(() => mergedTasks.find((t) => t.id === currentId), [mergedTasks, currentId]);
  const task: TaskState = useMemo(() => (selected ? stateOf(selected) : { ...initialTask(), status: 'draft' }), [selected]);

  const effectiveHydratedForActive = activeRouteId ? effectiveHydratedById[activeRouteId] : undefined;
  const isActiveTaskHydrating = Boolean(
    userId &&
      isTaskUuid(activeRouteId) &&
      detailQuery.isFetching &&
      (!effectiveHydratedForActive ||
        (listRowForActive && listRowForActive.revision > effectiveHydratedForActive.revision)),
  );
  const busy = mutation.isPending || create.isPending || ai.active || isActiveTaskHydrating;

  const retryDetail = useCallback(() => {
    if (!activeRouteIdRef.current) return;
    void detailQuery.refetch();
  }, [detailQuery.refetch]);

  const detailStatus = useMemo<TaskDetailStatus>(() => {
    if (!activeRouteId) return { taskId: null, status: 'idle', retry: retryDetail };
    if (selected) return { taskId: activeRouteId, status: 'ready', retry: retryDetail };
    if (!userId || !isTaskUuid(activeRouteId)) return { taskId: activeRouteId, status: 'missing', retry: retryDetail };
    if (detailQuery.isPending || detailQuery.isFetching) return { taskId: activeRouteId, status: 'loading', retry: retryDetail };
    if (detailQuery.isError) return { taskId: activeRouteId, status: 'error', retry: retryDetail };
    return { taskId: activeRouteId, status: 'missing', retry: retryDetail };
  }, [activeRouteId, selected, userId, detailQuery.isPending, detailQuery.isFetching, detailQuery.isError, retryDetail]);

  const parsedKb = useMemo(() => {
    const k = kbShape.parse(workspace.settings?.kb ?? {});
    return {
      ...k,
      roots: k.roots.length ? k.roots : k.workspace ? [k.workspace] : [],
      viewPrefs: userId ? k.viewPrefs : guestViewPrefs,
    };
  }, [workspace.settings?.kb, userId, guestViewPrefs]);

  const primaryEngine = useStableSlice(parsedKb.bridge.primaryEngine);
  const taskMeta = useStableSlice(parsedKb.taskMeta);
  const systemDefaultSops = useStableSlice(parsedKb.systemDefaultSops);
  const kbFolders = useStableSlice(parsedKb.folders);
  const conflicts = useStableSlice(parsedKb.conflicts);
  const chatSessions = useStableSlice(parsedKb.chatSessions);
  const viewPrefs = useStableSlice(parsedKb.viewPrefs);

  const live = useRef({ workspace, tasks: mergedTasks, rawResults: mergedRawResults, currentId, busy, primaryEngine });
  live.current = { workspace, tasks: mergedTasks, rawResults: mergedRawResults, currentId, busy, primaryEngine };
  const assistantBusyRef = useRef(false);
  assistantBusyRef.current = assistant.busy;
  const attempted = useRef(new Set<string>());
  const layoutSaves = useRef(0);
  const layoutQueue = useRef<Promise<void>>(Promise.resolve());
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

  const notifyPeers = useCallback(() => {
    broadcasterRef.current.notify();
    notifyLocalWorkspaceWrite();
  }, []);

  const refresh = useCallback(async () => {
    if (!userId) return;
    if (refreshingRef.current) return refreshingRef.current;
    const p = (async () => {
      const firstPageRaw = await fnsRef.current.get({ data: { offset: 0 } });
      let merged = normalizeWorkspace(firstPageRaw);
      let fetchedPages = 1;
      const extraOffsets = computeRefreshOffsets(pageOffsetRef.current, merged);
      if (extraOffsets.length > 0) {
        const extraPages = await Promise.allSettled(
          extraOffsets.map((offset) => fnsRef.current.get({ data: { offset } })),
        );
        for (const res of extraPages) {
          if (res.status !== 'fulfilled') break;
          merged = mergeWorkspacePage(merged, normalizeWorkspace(res.value));
          fetchedPages += 1;
        }
      }
      const nextOffset = fetchedPages * WORKSPACE_PAGE_SIZE;
      pageOffsetRef.current = nextOffset;
      setPageOffset(nextOffset);

      const curRouteId = activeRouteIdRef.current;
      if (isTaskUuid(curRouteId)) {
        const freshRow = merged.tasks.find((t) => t.id === curRouteId);
        const curHydrated = hydratedByIdRef.current[curRouteId];
        const shouldFetchDetail =
          !freshRow ||
          !curHydrated ||
          freshRow.revision > curHydrated.revision ||
          (freshRow.revision === curHydrated.revision && freshRow.updated_at > curHydrated.updated_at);
        if (shouldFetchDetail) {
          const detail = await fnsRef.current.taskDetailGet({ data: { id: curRouteId } }).catch(() => undefined);
          if (detail === null) {
            fnsRef.current.qc.setQueryData(['task-detail', userId, curRouteId, 'missing'], null);
            dropHydratedTasks([curRouteId]);
          } else if (detail) {
            recordHydratedTask(detail.task, detail.results);
          }
        }
      }

      setWorkspace(merged);
      fnsRef.current.qc.setQueryData(['workspace', userId], merged);
      const wm = await fnsRef.current.watermarkGet().catch(() => null);
      if (wm) watermarkRef.current = wm.watermark;
      lastSyncAtRef.current = Date.now();
    })().finally(() => {
      if (refreshingRef.current === p) refreshingRef.current = null;
    });
    refreshingRef.current = p;
    return p;
  }, [userId, dropHydratedTasks, recordHydratedTask]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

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
  const checkRef = useRef(checkAndSync);
  checkRef.current = checkAndSync;

  useEffect(() => {
    if (!userId) return;
    const b = createWorkspaceBroadcaster(tabIdRef.current, () => {
      if (!live.current.busy && !assistantBusyRef.current) void refreshRef.current().catch(() => undefined);
    });
    broadcasterRef.current = b;
    void checkRef.current(true);
    const onFocus = () => {
      void checkRef.current(false);
      if (isTaskUuid(activeRouteIdRef.current)) void syncActiveTaskFreshRef.current(activeRouteIdRef.current);
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void checkRef.current(false);
        if (isTaskUuid(activeRouteIdRef.current)) void syncActiveTaskFreshRef.current(activeRouteIdRef.current);
      }
    };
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

  const replaceTask = useCallback((row: TaskRecord) => {
    const normalized = normalizeTaskRow(row);
    if (userId) recordHydratedTask(normalized);
    setWorkspace((w) => ({ ...w, tasks: w.tasks.map((t) => (t.id === normalized.id ? normalized : t)) }));
  }, [userId, recordHydratedTask]);

  const act: TasksContextValue['act'] = useCallback(async (action, remarks = []) => {
    const snap = live.current;
    const row = snap.tasks.find((t) => t.id === snap.currentId);
    if (!row || snap.busy) return false;
    setSaveStatus(userId ? '保存中…' : GUEST);
    try {
      const prev = stateOf(row);
      let updated: TaskRecord;
      if (userId) updated = await fnsRef.current.mutateAsync({ data: { id: row.id, revision: row.revision, action, ...(remarks.length ? { remarks } : {}) } });
      else { const next = applyAction(prev, action); updated = next === prev ? row : { ...row, state: plain(next), revision: row.revision + 1 }; }
      replaceTask(updated);
      const made = resultsFor(prev, stateOf(updated));
      if (made.length) {
        if (userId) await refresh();
        else setWorkspace((w) => ({ ...w, results: [...made.map((r, i) => ({ ...r, id: `${row.id}-${w.results.length + i}`, owner_id: 'guest', task_id: row.id, material_id: null, created_at: new Date().toISOString() })), ...w.results] }));
      }
      if (userId) notifyPeers();
      setSaveStatus(idle);
      return true;
    } catch (e) {
      setSaveStatus('没有保存成功，内容仍保留');
      if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '已在其他页面变化'}（已为你拉取最新状态）`); }
      else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '保存失败，请重试');
      return false;
    }
  }, [userId, idle, replaceTask, refresh, notifyPeers]);

  const runAi = useCallback(async (path: '/api/understand' | '/api/run-step', row: TaskRecord, opts?: { allowBuiltinFallback?: boolean }) => {
    const nowTime = () => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setAi({ active: true, status: 'AI 正在准备…', text: '', trace: [{ text: 'AI 正在准备…', at: nowTime() }] });
    try {
      const data = await aiStream(
        path,
        {
          id: row.id,
          revision: row.revision,
          ...(opts?.allowBuiltinFallback ? { allowBuiltinFallback: true } : {}),
        },
        {
          status: (status) => setAi((a) => ({
            ...a, status,
            trace: a.trace[a.trace.length - 1]?.text === status ? a.trace : [...a.trace, { text: status, at: nowTime() }].slice(-20),
          })),
          delta: (text) => setAi((a) => ({ ...a, text })),
        },
      );
      const next = (data as { row: TaskRecord }).row;
      replaceTask(next);
      if (resultsFor(stateOf(row), stateOf(next)).length) await refresh();
      notifyPeers();
    } catch (e) { if (!isAuthError(e)) { toast.error(e instanceof Error ? e.message : 'AI 这次没有完成'); await refresh().catch(() => undefined); } }
    finally { setAi({ active: false, status: '', text: '', trace: [] }); }
  }, [replaceTask, refresh, notifyPeers]);

  const actRef = useRef(act); actRef.current = act;
  const aiRef = useRef(runAi); aiRef.current = runAi;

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
  }, [inTask, selected?.id, selected?.revision, busy, task.status, task.paused, task.working, task.error, primaryEngine.mode, primaryEngine.deviceId, primaryEngine.deviceHostname]);

  useEffect(() => {
    if (!userId || composer === (workspace.settings?.composer ?? '')) return;
    const timer = setTimeout(() => {
      void fnsRef.current.settings({ data: { composer } }).then(() => setWorkspace((w) => ({ ...w, settings: { ...(w.settings ?? { owner_id: userId, last_task_id: null, sample_cleared: false, demo_mode: false, updated_at: '', kb: {} }), composer } }))).catch(() => setSaveStatus('草稿没有保存成功，输入仍保留'));
    }, 600);
    return () => clearTimeout(timer);
  }, [composer, userId]);

  useEffect(() => {
    if (!userId || !inTask || !selected || currentId === lastId) return;
    setLastId(currentId);
    void fnsRef.current.settings({ data: { last_task_id: currentId } }).catch(() => undefined);
  }, [currentId, userId, inTask, selected?.id]);

  const submit: TasksContextValue['submit'] = useCallback(async (input, opts = {}) => {
    if (!input.trim()) return null;
    try {
      let t: TaskRecord;
      if (userId) t = await fnsRef.current.createAsync({ data: { input, playbookId: opts.playbookId ?? null, sample: !!opts.sample, materialIds: opts.materialIds ?? [], images: opts.images ?? [] } });
      else if (opts.sample) t = { id: `demo-${Date.now()}`, owner_id: 'guest', title: input.slice(0, 40), state: plain(initialTask(input, { sample: true })), revision: 0, project: '', priority: 'medium', horizon: 'short', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      else { try { sessionStorage.setItem(PENDING_INPUT, input); } catch { /* 存不了就算了，登录后重新输入 */ } askLogin('登录后就把这件事交给 AI，你写的内容会保留'); return null; }
      const normalized = normalizeTaskRow(t);
      if (userId) recordHydratedTask(normalized, []);
      setWorkspace((w) => ({ ...w, tasks: [normalized, ...w.tasks], taskCount: w.taskCount + 1 }));
      setLastId(normalized.id);
      if (!opts.sample) { setComposer(''); if (userId) { void fnsRef.current.settings({ data: { last_task_id: normalized.id, composer: '' } }).catch(() => undefined); notifyPeers(); } }
      else if (userId) notifyPeers();
      return normalized.id;
    } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '没有创建成功，你写的内容还在'); return null; }
  }, [userId, askLogin, notifyPeers, recordHydratedTask]);

  const names = useMemo(
    () => workspace.materials.filter((m) => m.kind === 'client' && m.real_name.trim().length >= 2).map((m) => [m.real_name.trim(), m.alias.trim() || '客户'] as const).sort((a, b) => b[0].length - a[0].length),
    [workspace.materials],
  );
  const mask = useCallback((text: string) => (demoMode ? names.reduce((t, [name, alias]) => t.split(name).join(alias), text) : text), [demoMode, names]);

  const guard = useCallback(async (work: () => Promise<unknown>, fallback: string) => {
    try { await work(); await refresh(); notifyPeers(); return true; }
    catch (e) {
      if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '内容已在其他页面更新'}（已为你拉取最新状态）`); }
      else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : fallback);
      return false;
    }
  }, [refresh, notifyPeers]);

  const results: ResultItem[] = useMemo(() => [
    ...mergedRawResults.map((r) => ({ id: r.id, taskId: r.task_id ?? '', stepId: r.step_id ?? '', title: r.title, business: r.business, kind: r.kind as ResultItem['kind'], summary: r.summary, content: r.content, sample: r.sample, materialId: r.material_id, createdAt: r.created_at.slice(0, 10), createdAtFull: r.created_at })),
    ...(userId ? [] : PAST_RESULTS),
  ], [mergedRawResults, userId]);

  const pendingCount = useMemo(
    () => mergedTasks.filter((t) => turnOf(stageOf(stateOf(t))) === 'mine').length,
    [mergedTasks],
  );
  const hasMore = workspace.taskCount > workspace.tasks.length || workspace.resultCount > workspace.results.length;

  const runUnderstandNow = useCallback(async (opts?: { allowBuiltinFallback?: boolean }) => {
    const snap = live.current;
    const row = snap.tasks.find((t) => t.id === snap.currentId);
    if (!row || snap.busy) return;
    await aiRef.current('/api/understand', row, opts);
  }, []);

  const runStepNow = useCallback(async (opts?: { allowBuiltinFallback?: boolean }) => {
    const snap = live.current;
    const row = snap.tasks.find((t) => t.id === snap.currentId);
    if (!row || snap.busy) return;
    await aiRef.current('/api/run-step', row, opts);
  }, []);

  const syncChatSessions = useCallback((nextSessions: UiPanelContextValue['chatSessions']) => {
    setWorkspace((w) => ({
      ...w,
      settings: w.settings
        ? { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), chatSessions: nextSessions }) }
        : userId ? { owner_id: userId, last_task_id: null, sample_cleared: false, demo_mode: false, composer: '', updated_at: '', kb: plain({ chatSessions: nextSessions }) } : null,
    }));
  }, [userId]);

  const adoptSop: MethodologyContextValue['adoptSop'] = useCallback(async (o) => {
    const snap = live.current;
    const row = snap.tasks.find((t) => t.id === snap.currentId);
    if (!row || snap.busy || !userId) return { ok: false, similar: [] };
    setSaveStatus('保存中…');
    try {
      const r = await fnsRef.current.sopAdopt({ data: { taskId: row.id, revision: row.revision, mode: o.mode, title: o.title ?? '', force: !!o.force, ...(o.targetId ? { targetId: o.targetId } : {}), ...(o.saveSkills?.length ? { saveSkills: o.saveSkills } : {}) } });
      setSaveStatus(idle);
      if (!r.row) return { ok: false, similar: r.similar };
      await refresh();
      notifyPeers();
      return { ok: true, similar: [] };
    } catch (e) {
      setSaveStatus(idle);
      if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '已在其他页面变化'}（已为你拉取最新状态）`); }
      else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : 'SOP 没有存成功');
      return { ok: false, similar: [] };
    }
  }, [userId, idle, refresh, notifyPeers]);

  const kbPaths = useMemo(
    () => knownPaths(workspace.materials.map(materialPath), kbFolders),
    [workspace.materials, kbFolders],
  );

  const addFolder = useCallback((path: string) => guard(() => fnsRef.current.folderAdd({ data: { path } }), '没有建成功'), [guard]);

  const stopAsk = useCallback(() => { assistantAbort.current?.abort(); assistantAbort.current = null; }, []);

  const ask: UiPanelContextValue['ask'] = useCallback(async (surface, text, focus = {}) => {
    const message = text.trim();
    const hasAttach = (focus.materialIds?.length ?? 0) > 0 || (focus.images?.length ?? 0) > 0;
    if ((!message && !hasAttach) || assistantBusyRef.current) return null;
    if (!userId) { askLogin('登录后才能和 AI 对话'); return null; }
    if (isPrimaryDeviceEngine(live.current.primaryEngine) && !focus.forceBuiltin) {
      const pendingLabel = [message, focus.materialIds?.length ? `（引用了 ${focus.materialIds.length} 份资料）` : '', focus.images?.length ? `（附了 ${focus.images.length} 张图）` : ''].filter(Boolean).join(' ');
      setAssistant({ busy: true, status: '正在转交 Antigravity…', partial: '', pending: pendingLabel });
      try {
        const res = await fnsRef.current.dispatchChatFn({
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
        await fnsRef.current.qc.invalidateQueries({ queryKey: ['bridge-state'] });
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
        ...(focus.forceBuiltin ? { allowBuiltinFallback: true } : {}),
      }, { status: (status) => setAssistant((a) => ({ ...a, status })), delta: (partial) => setAssistant((a) => ({ ...a, partial })), signal: ctrl.signal })) as { messages: ChatMessage[]; layout: LayoutChange[]; sop: SopProposal | null; kbChanged: number; taskPlan?: { create: string[]; remove: string[] }; sessionId?: string; chatSessions?: UiPanelContextValue['chatSessions'] };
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
  }, [userId, askLogin, refresh, notifyPeers]);

  const resetChat = useCallback(async () => {
    if (!userId) return;
    try {
      await fnsRef.current.chatClear();
      setWorkspace((w) => ({ ...w, chat: [], ...(w.settings ? { settings: { ...w.settings, kb: plain({ ...((w.settings.kb ?? {}) as Record<string, unknown>), chatSessions: [] }) } } : {}) }));
      notifyPeers();
    } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '没有清空成功'); }
  }, [userId, notifyPeers]);

  const changeLayout: TasksContextValue['changeLayout'] = useCallback(async (changes, reason) => {
    if (!changes.length) return true;
    const curMetaSnap = ((live.current.workspace.settings?.kb ?? {}) as Partial<KbState>).taskMeta ?? {};
    const hydratedSnapshotAfter = applyChanges(
      live.current.tasks.map((t) => layoutOf(t, curMetaSnap)),
      changes,
    );
    const hydratedNextMap = new Map(hydratedSnapshotAfter.map((l) => [l.id, l]));
    setHydratedById((prev) => {
      let changed = false;
      const nextHydrated: Record<string, TaskRecord> = { ...prev };
      for (const [tid, row] of Object.entries(prev)) {
        const m = hydratedNextMap.get(tid);
        if (m && (row.project !== m.project || row.priority !== m.priority || row.horizon !== m.horizon)) {
          nextHydrated[tid] = { ...row, project: m.project, priority: m.priority, horizon: m.horizon };
          changed = true;
        }
      }
      if (changed) hydratedByIdRef.current = nextHydrated;
      return changed ? nextHydrated : prev;
    });
    setWorkspace((w) => {
      const curKb = (w.settings?.kb ?? {}) as Partial<KbState>;
      const curMeta = curKb.taskMeta ?? {};
      const baseTasks = reconcileTasksWithHydrated(w.tasks, hydratedByIdRef.current, activeRouteIdRef.current);
      const afterList = applyChanges(baseTasks.map((t) => layoutOf(t, curMeta)), changes);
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
    layoutSaves.current += 1;
    setSaveStatus('保存中…');
    // 连续的改动按先后顺序一件件保存，后点的不会被先点的盖掉。
    const run = layoutQueue.current.then(() => fnsRef.current.layoutSave({ data: { changes, ...(reason ? { reason } : {}) } }));
    layoutQueue.current = run.then(() => undefined, () => undefined);
    try { await run; notifyPeers(); return true; }
    catch (e) { if (!isAuthError(e)) { toast.error(e instanceof Error ? e.message : '没有改成功'); await refresh().catch(() => undefined); } return false; }
    finally { layoutSaves.current -= 1; if (!layoutSaves.current) setSaveStatus(idle); }
  }, [userId, idle, notifyPeers, refresh]);

  const saveViewPref: UiPanelContextValue['saveViewPref'] = useCallback(async (board, pref) => {
    const applyPrefs = (cur: KbState['viewPrefs']): KbState['viewPrefs'] => {
      const next: KbState['viewPrefs'] = { ...cur };
      if (pref === null) delete next[board];
      else (next as Record<string, unknown>)[board] = pref;
      return next;
    };
    if (!userId) {
      const next = applyPrefs(guestViewPrefsRef.current);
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
      const res = await fnsRef.current.viewPrefsSave({ data: { board, pref } });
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
  }, [userId, notifyPeers, refresh]);

  const setDemoMode = useCallback(async (on: boolean) => {
    setDemo(on);
    if (userId) await fnsRef.current.settings({ data: { demo_mode: on } }).catch((e) => { if (!isAuthError(e)) toast.error('开关没有保存成功'); });
  }, [userId]);

  const updateResult = useCallback(async (id: string, content: string) => {
    const curResults = live.current.rawResults;
    if (!userId || !curResults.some((r) => r.id === id)) { toast.info('示例内容不能保存修改，登录后做一件真实的事再改'); return false; }
    const expectedContent = curResults.find((r) => r.id === id)?.content;
    try {
      const saved = await fnsRef.current.resultSave({ data: { id, content, ...(expectedContent !== undefined ? { expectedContent } : {}) } });
      setWorkspace((w) => ({ ...w, results: w.results.map((r) => (r.id === id ? saved : r)) }));
      setHydratedResultsByTaskId((prev) => {
        let changed = false;
        const next: Record<string, Workspace['results']> = {};
        for (const [tid, list] of Object.entries(prev)) {
          if (list.some((r) => r.id === id)) {
            changed = true;
            next[tid] = list.map((r) => (r.id === id ? saved : r));
          } else {
            next[tid] = list;
          }
        }
        return changed ? next : prev;
      });
      notifyPeers();
      return true;
    } catch (e) {
      if (isConflictError(e)) { void refresh().catch(() => undefined); if (!isAuthError(e)) toast.error(`${e instanceof Error ? e.message : '已在其他页面更新'}（已为你拉取最新状态）`); }
      else if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '保存失败');
      return false;
    }
  }, [userId, notifyPeers, refresh]);

  // 直接上传文件或图片：文档在浏览器端抽出纯文字、图片走双轨识图，只保存文字入知识库。
  const addFile: KnowledgeContextValue['addFile'] = useCallback(async (file, opts) => {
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
        const ocr = await fnsRef.current.imageExtract({ data: { image: img, note: '' } });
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
      const saved = await fnsRef.current.matSave({ data: { kind: 'knowledge', category: cleanCategory(opts?.category ?? ''), path, title, content, alias: '', real_name: '', source } });
      await refresh();
      notifyPeers();
      toast.success(okMsg);
      const groups = await fnsRef.current.dupFind({ data: { ids: [saved.id] } }).catch(() => []);
      const moved = groups.length ? await askDuplicates(groups) : {};
      return moved[saved.id] ?? saved.id;
    } catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '文件没有保存成功'); return null; }
  }, [userId, askLogin, refresh, notifyPeers]);

  const saveMaterial = useCallback((m: MaterialDraft) => guard(() => fnsRef.current.matSave({ data: m }), '资料没有保存成功'), [guard]);
  const removeMaterial = useCallback((id: string) => guard(() => fnsRef.current.matDelete({ data: { id } }), '删除失败'), [guard]);
  const saveMemory = useCallback((m: SaveMemoryInput) => guard(() => fnsRef.current.memSave({ data: m }), '偏好记忆没有保存成功'), [guard]);
  const settleMemory = useCallback((m: SettleMemoryInput) => guard(() => fnsRef.current.memSettle({ data: m }), '偏好状态没有更新成功'), [guard]);

  const adoptMemoryToSop: TuningContextValue['adoptMemoryToSop'] = useCallback(async (m) => {
    try { const res = await fnsRef.current.memAdopt({ data: m }); await refresh(); notifyPeers(); return { playbookTitle: res.playbookTitle, version: res.version, stepTitle: res.stepTitle, changed: res.changed }; }
    catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '写入 SOP 失败'); return null; }
  }, [refresh, notifyPeers]);

  const removeMemory = useCallback((id: string) => guard(() => fnsRef.current.memDelete({ data: { id } }), '删除偏好失败'), [guard]);

  const removeTasks: TasksContextValue['removeTasks'] = useCallback(async (ids, withFiles) => {
    if (!ids.length) return true;
    // 访客的示例只在这个页面里，直接拿掉。
    if (!userId) { setWorkspace((w) => ({ ...w, tasks: w.tasks.filter((t) => !ids.includes(t.id)), results: w.results.filter((r) => !r.task_id || !ids.includes(r.task_id)) })); return true; }
    const ok = await guard(() => fnsRef.current.tasksDelete({ data: { ids, withFiles } }), '删除失败');
    if (ok) {
      dropHydratedTasks(ids);
      if (ids.includes(lastIdRef.current)) setLastId('');
    }
    return ok;
  }, [userId, guard, dropHydratedTasks]);

  const removeResult = useCallback((id: string) => (userId ? guard(() => fnsRef.current.resultDelete({ data: { id } }), '删除失败') : Promise.resolve(false)), [userId, guard]);
  const removePlaybook = useCallback((id: string) => guard(() => fnsRef.current.sopDelete({ data: { id } }), '删除失败'), [guard]);
  const removeMaterials = useCallback((ids: string[]) => guard(() => fnsRef.current.matsDelete({ data: { ids } }), '删除失败'), [guard]);
  const removeCategory = useCallback((path: string) => guard(() => fnsRef.current.catDelete({ data: { path } }), '删除失败'), [guard]);
  const restoreMaterials = useCallback((ids: string[]) => guard(() => fnsRef.current.matsRestore({ data: { ids } }), '恢复失败'), [guard]);
  const purgeMaterials = useCallback((ids: string[]) => guard(() => fnsRef.current.matsPurge({ data: { ids } }), '彻底删除失败'), [guard]);
  const emptyTrash = useCallback(() => guard(() => fnsRef.current.trashEmpty(), '清空回收站失败'), [guard]);
  const createKnowledgeFile = useCallback((input: { title: string; content: string; category: string; source?: string; path?: string }) => guard(() => fnsRef.current.fileCreate({ data: input }), '文件没有保存成功'), [guard]);

  const suggestKnowledgePlacement: KnowledgeContextValue['suggestKnowledgePlacement'] = useCallback(async (input) => {
    try { return await fnsRef.current.placementSuggest({ data: input }); }
    catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '没有给出归档建议，请稍后再试'); return null; }
  }, []);

  const wipeAll = useCallback(async () => {
    const ok = await guard(() => fnsRef.current.wipe({ data: { confirm: WIPE_WORD } }), '没有清空成功');
    if (ok) {
      setLastId('');
      setComposer('');
      clearAllHydratedTasks();
      pageOffsetRef.current = WORKSPACE_PAGE_SIZE;
      setPageOffset(WORKSPACE_PAGE_SIZE);
    }
    return ok;
  }, [guard, clearAllHydratedTasks]);

  const importClients: KnowledgeContextValue['importClients'] = useCallback(async (rows, source) => {
    try { const r = await fnsRef.current.matImport({ data: { rows, source } }); await refresh(); notifyPeers(); return r.count; }
    catch (e) { if (!isAuthError(e)) toast.error(e instanceof Error ? e.message : '导入没有成功'); return 0; }
  }, [refresh, notifyPeers]);

  const loadMore = useCallback(async () => {
    if (!userId) return;
    if (loadingMoreRef.current) return loadingMoreRef.current;
    const p = (async () => {
      const curOffset = pageOffsetRef.current;
      const more = normalizeWorkspace(await fnsRef.current.get({ data: { offset: curOffset } }));
      const nextOffset = curOffset + WORKSPACE_PAGE_SIZE;
      pageOffsetRef.current = nextOffset;
      setPageOffset(nextOffset);
      setWorkspace((w) => mergeWorkspacePage(w, more));
    })().finally(() => {
      if (loadingMoreRef.current === p) loadingMoreRef.current = null;
    });
    loadingMoreRef.current = p;
    return p;
  }, [userId]);

  const sessionValue = useMemo<SessionContextValue>(() => ({
    userId,
    userEmail,
    workspaceName: parsedKb.workspace,
    authMode,
    askLogin,
    primaryEngine,
    kb: parsedKb,
    demoMode,
    setDemoMode,
    mask,
    saveStatus,
    refresh,
    wipeAll,
  }), [userId, userEmail, authMode, askLogin, primaryEngine, parsedKb, demoMode, setDemoMode, mask, saveStatus, refresh, wipeAll]);

  const tasksValue = useMemo<TasksContextValue>(() => ({
    currentId,
    activeTaskId: currentId,
    task,
    hasTask: !!selected,
    tasks: mergedTasks,
    results,
    taskMeta,
    busy,
    pendingCount,
    hasMore,
    ai,
    submit,
    act,
    runUnderstandNow,
    runStepNow,
    updateResult,
    removeTasks,
    removeResult,
    changeLayout,
    loadMore,
  }), [currentId, task, selected, mergedTasks, results, taskMeta, busy, pendingCount, hasMore, ai, submit, act, runUnderstandNow, runStepNow, updateResult, removeTasks, removeResult, changeLayout, loadMore]);

  const methodologyValue = useMemo<MethodologyContextValue>(() => ({
    playbooks: workspace.playbooks,
    versions: workspace.versions,
    systemDefaultSops,
    adoptSop,
    removePlaybook,
  }), [workspace.playbooks, workspace.versions, systemDefaultSops, adoptSop, removePlaybook]);

  const knowledgeValue = useMemo<KnowledgeContextValue>(() => ({
    materials: workspace.materials,
    trashedMaterials: workspace.trashedMaterials,
    kbPaths,
    kbFolders,
    conflicts,
    addFolder,
    addFile,
    saveMaterial,
    removeMaterial,
    importClients,
    removeMaterials,
    removeCategory,
    restoreMaterials,
    purgeMaterials,
    emptyTrash,
    createKnowledgeFile,
    suggestKnowledgePlacement,
  }), [workspace.materials, workspace.trashedMaterials, kbPaths, kbFolders, conflicts, addFolder, addFile, saveMaterial, removeMaterial, importClients, removeMaterials, removeCategory, restoreMaterials, purgeMaterials, emptyTrash, createKnowledgeFile, suggestKnowledgePlacement]);

  const tuningValue = useMemo<TuningContextValue>(() => ({
    memories: workspace.memories,
    saveMemory,
    settleMemory,
    adoptMemoryToSop,
    removeMemory,
  }), [workspace.memories, saveMemory, settleMemory, adoptMemoryToSop, removeMemory]);

  const uiPanelValue = useMemo<UiPanelContextValue>(() => ({
    composer,
    setComposer,
    returnTo,
    setReturnTo,
    chatHandoff,
    setChatHandoff,
    chat: workspace.chat,
    chatSessions,
    syncChatSessions,
    assistant,
    ask,
    stopAsk,
    resetChat,
    layoutProposal,
    setLayoutProposal,
    taskPlan,
    setTaskPlan,
    sopProposal,
    setSopProposal,
    sopDraft,
    setSopDraft,
    viewPrefs,
    saveViewPref,
  }), [composer, returnTo, chatHandoff, workspace.chat, chatSessions, syncChatSessions, assistant, ask, stopAsk, resetChat, layoutProposal, taskPlan, sopProposal, sopDraft, viewPrefs, saveViewPref]);

  const facadeValue = useMemo<Ctx>(() => ({
    ...sessionValue,
    ...tasksValue,
    ...methodologyValue,
    ...knowledgeValue,
    ...tuningValue,
    ...uiPanelValue,
  }), [sessionValue, tasksValue, methodologyValue, knowledgeValue, tuningValue, uiPanelValue]);

  return (
    <TaskDetailStatusContext.Provider value={detailStatus}>
      <SessionProvider value={sessionValue}>
        <TasksProvider value={tasksValue}>
          <MethodologyProvider value={methodologyValue}>
            <KnowledgeProvider value={knowledgeValue}>
              <TuningProvider value={tuningValue}>
                <UiPanelProvider value={uiPanelValue}>
                  <WorkbenchContext.Provider value={facadeValue}>{children}</WorkbenchContext.Provider>
                </UiPanelProvider>
              </TuningProvider>
            </KnowledgeProvider>
          </MethodologyProvider>
        </TasksProvider>
      </SessionProvider>
    </TaskDetailStatusContext.Provider>
  );
}

export function useWorkbench() {
  const c = useContext(WorkbenchContext);
  if (!c) throw new Error('缺少工作台');
  return c;
}
