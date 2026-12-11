// 只读历史快照工作台 Context 适配器：
// 把 ReplaySnapshotBundle.workspace 完整注入到 6 个拆分 Context、TaskDetailStatusContext 与 WorkbenchContext，
// 让真实四板块页面组件以只读方式原样渲染；所有写操作回调统一安全返回假值并弹出只读提示，绝不触碰真实业务数据。
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import type { Json } from '@/integrations/supabase/types';
import { DEFAULT_PRIMARY_ENGINE } from '@/lib/device-bridge';
import { knownPaths } from '@/lib/knowledge';
import type { ResultItem } from '@/lib/mock/types';
import type { ReplaySnapshotBundle } from '@/lib/replay-trace';
import { kbShape } from '@/lib/settings-shape';
import {
  KnowledgeProvider,
  type KnowledgeContextValue,
  type Material,
} from '@/lib/store/KnowledgeContext';
import {
  MethodologyProvider,
  type MethodologyContextValue,
} from '@/lib/store/MethodologyContext';
import {
  SessionProvider,
  type SessionContextValue,
} from '@/lib/store/SessionContext';
import {
  TasksProvider,
  type TaskRecord,
  type TasksContextValue,
} from '@/lib/store/TasksContext';
import {
  TuningProvider,
  type MemoryItem,
  type TuningContextValue,
} from '@/lib/store/TuningContext';
import {
  UiPanelProvider,
  type ChatHandoff,
  type ReturnToLink,
  type SopDraftSeed,
  type SopProposal,
  type UiPanelContextValue,
} from '@/lib/store/UiPanelContext';
import { stageOf, turnOf, type LayoutChange } from '@/lib/task-tree';
import { initialTask, upgradeState, type TaskState } from '@/lib/workbench-engine';
import {
  TaskDetailStatusContext,
  WorkbenchContext,
  materialPath,
  stateOf,
  type Ctx,
  type TaskDetailStatus,
} from '@/lib/workbench-store';

export const REPLAY_READONLY_USER_ID = 'replay-readonly';
export const REPLAY_READONLY_TOAST = '当前为只读历史快照，不会改动真实业务数据';

const ReplayReadOnlyContext = createContext<boolean>(false);

export function useIsReplayReadOnly(): boolean {
  return useContext(ReplayReadOnlyContext);
}

const plain = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v ?? {})) as NonNullable<Json>;

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function nullableStr(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/**
 * 纯函数客户名脱敏：同时覆盖客户资料的 `real_name` 与 `title`，按长度降序替换为 `alias || '客户'`，
 * 与 `workbench-store.tsx` 保持一致并兼容仅填写称呼标题的客户档案。
 */
export function maskClientNames(
  text: string,
  materials: readonly Record<string, unknown>[],
): string {
  if (!text) return text;
  const pairMap = new Map<string, string>();
  for (const raw of materials) {
    if (str(raw['kind']) !== 'client') continue;
    const alias = str(raw['alias']).trim() || '客户';
    const realName = str(raw['real_name']).trim();
    const title = str(raw['title']).trim();
    if (realName.length >= 2 && realName !== alias) {
      pairMap.set(realName, alias);
    }
    if (title.length >= 2 && title !== alias && !pairMap.has(title)) {
      pairMap.set(title, alias);
    }
  }
  if (!pairMap.size) return text;
  const pairs = [...pairMap.entries()].sort((a, b) => b[0].length - a[0].length);
  return pairs.reduce((acc, [name, alias]) => acc.split(name).join(alias), text);
}

function normalizeTaskRow(raw: Record<string, unknown>, fallbackAt: string): TaskRecord {
  const upgraded = upgradeState(raw['state']);
  return {
    id: str(raw['id']),
    owner_id: str(raw['owner_id'], REPLAY_READONLY_USER_ID),
    title: str(raw['title']),
    project: str(raw['project']),
    priority: str(raw['priority'], 'medium'),
    horizon: str(raw['horizon'], 'short'),
    revision: num(raw['revision'], 0),
    state: plain(upgraded),
    created_at: str(raw['created_at'], fallbackAt),
    updated_at: str(raw['updated_at'], fallbackAt),
  };
}

function normalizeResultRow(raw: Record<string, unknown>, fallbackAt: string): ResultItem {
  const createdFull = str(raw['created_at'] ?? raw['createdAtFull'], fallbackAt);
  return {
    id: str(raw['id']),
    taskId: str(raw['task_id'] ?? raw['taskId']),
    stepId: str(raw['step_id'] ?? raw['stepId']),
    title: str(raw['title']),
    business: str(raw['business']),
    kind: (str(raw['kind'], '文档') || '文档') as ResultItem['kind'],
    summary: str(raw['summary']),
    content: str(raw['content']),
    sample: Boolean(raw['sample']),
    materialId: nullableStr(raw['material_id'] ?? raw['materialId']),
    createdAt: createdFull.slice(0, 10),
    createdAtFull: createdFull,
  };
}

function normalizePlaybookRow(
  raw: Record<string, unknown>,
  fallbackAt: string,
): MethodologyContextValue['playbooks'][number] {
  return {
    id: str(raw['id']),
    owner_id: str(raw['owner_id'], REPLAY_READONLY_USER_ID),
    title: str(raw['title']),
    purpose: str(raw['purpose']),
    status: str(raw['status'], 'trial'),
    current_version: Math.max(1, Math.floor(num(raw['current_version'], 1))),
    revision: Math.max(0, Math.floor(num(raw['revision'], 0))),
    created_at: str(raw['created_at'], fallbackAt),
  };
}

function normalizeVersionRow(
  raw: Record<string, unknown>,
  fallbackAt: string,
): MethodologyContextValue['versions'][number] {
  return {
    id: str(raw['id']),
    owner_id: str(raw['owner_id'], REPLAY_READONLY_USER_ID),
    playbook_id: str(raw['playbook_id']),
    version: Math.max(1, Math.floor(num(raw['version'], 1))),
    steps: plain(Array.isArray(raw['steps']) ? raw['steps'] : []),
    change_note: str(raw['change_note']),
    created_at: str(raw['created_at'], fallbackAt),
  };
}

function normalizeMaterialRow(raw: Record<string, unknown>, fallbackAt: string): Material {
  return {
    id: str(raw['id']),
    owner_id: str(raw['owner_id'], REPLAY_READONLY_USER_ID),
    kind: str(raw['kind'], 'knowledge'),
    category: str(raw['category']),
    title: str(raw['title']),
    content: str(raw['content']),
    alias: str(raw['alias']),
    real_name: str(raw['real_name']),
    source: str(raw['source']),
    path: str(raw['path']),
    proposed_category: nullableStr(raw['proposed_category']),
    task_id: nullableStr(raw['task_id']),
    created_at: str(raw['created_at'], fallbackAt),
    updated_at: str(raw['updated_at'], fallbackAt),
    deleted_at: nullableStr(raw['deleted_at']),
  };
}

function normalizeMemoryRow(raw: Record<string, unknown>, fallbackAt: string): MemoryItem {
  return {
    id: str(raw['id']),
    owner_id: str(raw['owner_id'], REPLAY_READONLY_USER_ID),
    playbook_id: nullableStr(raw['playbook_id']),
    playbook_title: str(raw['playbook_title']),
    step_id: str(raw['step_id']),
    step_title: str(raw['step_title']),
    category: str(raw['category'], 'writing'),
    rule: str(raw['rule']),
    rationale: str(raw['rationale']),
    enabled: raw['enabled'] === undefined ? true : Boolean(raw['enabled']),
    status: str(raw['status'], 'confirmed'),
    source: str(raw['source'], 'manual'),
    target: str(raw['target'], 'preference'),
    target_ref: str(raw['target_ref']),
    task_id: nullableStr(raw['task_id']),
    said: str(raw['said']),
    remark_id: nullableStr(raw['remark_id']),
    evidence: plain(Array.isArray(raw['evidence']) ? raw['evidence'] : []),
    evidence_count: num(raw['evidence_count'], 0),
    used_in: plain(Array.isArray(raw['used_in']) ? raw['used_in'] : []),
    window_days: num(raw['window_days'], 30),
    confirmed_at: nullableStr(raw['confirmed_at']),
    created_at: str(raw['created_at'], fallbackAt),
    updated_at: str(raw['updated_at'], fallbackAt),
  };
}

export interface ReplayWorkbenchProviderProps {
  bundle: ReplaySnapshotBundle;
  masked: boolean;
  onMaskedChange?: (next: boolean) => void;
  children: ReactNode;
}

export function ReplayWorkbenchProvider({
  bundle,
  masked,
  onMaskedChange,
  children,
}: ReplayWorkbenchProviderProps) {
  const fallbackAt = bundle.capturedAt || new Date().toISOString();

  const tasks = useMemo<TaskRecord[]>(
    () => (bundle.workspace.tasks ?? []).map((row) => normalizeTaskRow(row, fallbackAt)),
    [bundle.workspace.tasks, fallbackAt],
  );

  const results = useMemo<ResultItem[]>(
    () => (bundle.workspace.results ?? []).map((row) => normalizeResultRow(row, fallbackAt)),
    [bundle.workspace.results, fallbackAt],
  );

  const playbooks = useMemo(
    () => (bundle.workspace.playbooks ?? []).map((row) => normalizePlaybookRow(row, fallbackAt)),
    [bundle.workspace.playbooks, fallbackAt],
  );

  const versions = useMemo(
    () => (bundle.workspace.versions ?? []).map((row) => normalizeVersionRow(row, fallbackAt)),
    [bundle.workspace.versions, fallbackAt],
  );

  const materials = useMemo<Material[]>(
    () => (bundle.workspace.materials ?? []).map((row) => normalizeMaterialRow(row, fallbackAt)),
    [bundle.workspace.materials, fallbackAt],
  );

  const memories = useMemo<MemoryItem[]>(
    () => (bundle.workspace.memories ?? []).map((row) => normalizeMemoryRow(row, fallbackAt)),
    [bundle.workspace.memories, fallbackAt],
  );

  const parsedKb = useMemo(() => {
    const parsed = kbShape.parse({
      taskMeta: bundle.workspace.taskMeta ?? {},
      folders: bundle.workspace.kbFolders ?? [],
    });
    return {
      ...parsed,
      bridge: {
        ...parsed.bridge,
        primaryEngine: DEFAULT_PRIMARY_ENGINE,
      },
    };
  }, [bundle.workspace.taskMeta, bundle.workspace.kbFolders]);

  const activeTaskId = bundle.workspace.activeTaskId || tasks[0]?.id || '';
  const selected = useMemo(
    () => tasks.find((t) => t.id === activeTaskId),
    [tasks, activeTaskId],
  );
  const task: TaskState = useMemo(
    () => (selected ? stateOf(selected) : { ...initialTask(), status: 'draft' }),
    [selected],
  );

  const pendingCount = useMemo(
    () => tasks.filter((t) => turnOf(stageOf(stateOf(t))) === 'mine').length,
    [tasks],
  );

  const kbPaths = useMemo(
    () => knownPaths(materials.map(materialPath), parsedKb.folders),
    [materials, parsedKb.folders],
  );

  const mask = useCallback(
    (text: string) => (masked ? maskClientNames(text, bundle.workspace.materials ?? []) : text),
    [masked, bundle.workspace.materials],
  );

  const notifyReadOnly = useCallback(() => {
    toast.info(REPLAY_READONLY_TOAST);
  }, []);

  const readOnlyFalse = useCallback(async () => {
    notifyReadOnly();
    return false;
  }, [notifyReadOnly]);

  const readOnlyNull = useCallback(async () => {
    notifyReadOnly();
    return null;
  }, [notifyReadOnly]);

  const readOnlyVoid = useCallback(async () => {
    notifyReadOnly();
  }, [notifyReadOnly]);

  const readOnlyZero = useCallback(async () => {
    notifyReadOnly();
    return 0;
  }, [notifyReadOnly]);

  const readOnlyAdoptSop = useCallback<MethodologyContextValue['adoptSop']>(async () => {
    notifyReadOnly();
    return { ok: false, similar: [] };
  }, [notifyReadOnly]);

  const setDemoMode = useCallback(
    async (on: boolean) => {
      onMaskedChange?.(on);
    },
    [onMaskedChange],
  );

  const noopAsync = useCallback(async () => undefined, []);
  const noopSync = useCallback(() => undefined, []);

  // 局部只读 UI 状态（不影响任何服务端数据）
  const [composer, setComposer] = useState('');
  const [returnTo, setReturnTo] = useState<ReturnToLink | null>(null);
  const [chatHandoff, setChatHandoff] = useState<ChatHandoff | null>(null);
  const [layoutProposal, setLayoutProposal] = useState<LayoutChange[] | null>(null);
  const [taskPlan, setTaskPlan] = useState<{ create: string[]; remove: string[] } | null>(null);
  const [sopProposal, setSopProposal] = useState<SopProposal | null>(null);
  const [sopDraft, setSopDraft] = useState<SopDraftSeed | null>(null);

  const detailStatus = useMemo<TaskDetailStatus>(
    () => ({
      taskId: activeTaskId || null,
      status: selected ? 'ready' : 'missing',
      retry: noopSync,
    }),
    [activeTaskId, selected, noopSync],
  );

  const sessionValue = useMemo<SessionContextValue>(
    () => ({
      userId: REPLAY_READONLY_USER_ID,
      userEmail: null,
      workspaceName: parsedKb.workspace,
      authMode: 'local',
      askLogin: notifyReadOnly,
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
      kb: parsedKb,
      demoMode: masked,
      setDemoMode,
      mask,
      saveStatus: `只读历史快照 · ${bundle.code}`,
      refresh: noopAsync,
      wipeAll: readOnlyFalse,
    }),
    [parsedKb, notifyReadOnly, masked, setDemoMode, mask, bundle.code, noopAsync, readOnlyFalse],
  );

  const tasksValue = useMemo<TasksContextValue>(
    () => ({
      currentId: activeTaskId,
      activeTaskId,
      task,
      hasTask: Boolean(selected),
      tasks,
      results,
      taskMeta: parsedKb.taskMeta,
      busy: false,
      pendingCount,
      hasMore: false,
      ai: { active: false, status: '', text: '', trace: [] },
      submit: readOnlyNull,
      act: readOnlyFalse,
      runUnderstandNow: readOnlyVoid,
      runStepNow: readOnlyVoid,
      updateResult: readOnlyFalse,
      removeTasks: readOnlyFalse,
      removeResult: readOnlyFalse,
      changeLayout: readOnlyFalse,
      loadMore: noopAsync,
    }),
    [
      activeTaskId,
      task,
      selected,
      tasks,
      results,
      parsedKb.taskMeta,
      pendingCount,
      readOnlyNull,
      readOnlyFalse,
      readOnlyVoid,
      noopAsync,
    ],
  );

  const methodologyValue = useMemo<MethodologyContextValue>(
    () => ({
      playbooks,
      versions,
      systemDefaultSops: parsedKb.systemDefaultSops,
      adoptSop: readOnlyAdoptSop,
      removePlaybook: readOnlyFalse,
    }),
    [playbooks, versions, parsedKb.systemDefaultSops, readOnlyAdoptSop, readOnlyFalse],
  );

  const knowledgeValue = useMemo<KnowledgeContextValue>(
    () => ({
      materials,
      trashedMaterials: [],
      kbPaths,
      kbFolders: parsedKb.folders,
      conflicts: [],
      addFolder: readOnlyFalse,
      addFile: readOnlyNull,
      saveMaterial: readOnlyFalse,
      removeMaterial: readOnlyFalse,
      importClients: readOnlyZero,
      removeMaterials: readOnlyFalse,
      removeCategory: readOnlyFalse,
      restoreMaterials: readOnlyFalse,
      purgeMaterials: readOnlyFalse,
      emptyTrash: readOnlyFalse,
      createKnowledgeFile: readOnlyFalse,
      suggestKnowledgePlacement: readOnlyNull,
    }),
    [materials, kbPaths, parsedKb.folders, readOnlyFalse, readOnlyNull, readOnlyZero],
  );

  const tuningValue = useMemo<TuningContextValue>(
    () => ({
      memories,
      saveMemory: readOnlyFalse,
      settleMemory: readOnlyFalse,
      adoptMemoryToSop: readOnlyNull,
      removeMemory: readOnlyFalse,
    }),
    [memories, readOnlyFalse, readOnlyNull],
  );

  const uiPanelValue = useMemo<UiPanelContextValue>(
    () => ({
      composer,
      setComposer,
      returnTo,
      setReturnTo,
      chatHandoff,
      setChatHandoff,
      chat: [],
      chatSessions: [],
      syncChatSessions: noopSync,
      assistant: { busy: false, status: '', partial: '', pending: '' },
      ask: readOnlyNull,
      stopAsk: noopSync,
      resetChat: readOnlyVoid,
      layoutProposal,
      setLayoutProposal,
      taskPlan,
      setTaskPlan,
      sopProposal,
      setSopProposal,
      sopDraft,
      setSopDraft,
      viewPrefs: {},
      saveViewPref: readOnlyFalse,
    }),
    [
      composer,
      returnTo,
      chatHandoff,
      noopSync,
      readOnlyNull,
      readOnlyVoid,
      layoutProposal,
      taskPlan,
      sopProposal,
      sopDraft,
      readOnlyFalse,
    ],
  );

  const facadeValue = useMemo<Ctx>(
    () => ({
      ...sessionValue,
      ...tasksValue,
      ...methodologyValue,
      ...knowledgeValue,
      ...tuningValue,
      ...uiPanelValue,
    }),
    [sessionValue, tasksValue, methodologyValue, knowledgeValue, tuningValue, uiPanelValue],
  );

  return (
    <ReplayReadOnlyContext.Provider value={true}>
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
    </ReplayReadOnlyContext.Provider>
  );
}
