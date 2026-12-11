import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  cancelBridgeJobFn,
  dispatchTaskStepFn,
  dispatchTaskUnderstandFn,
  getBridgeStateFn,
} from "@/lib/bridge.functions";
import { DEFAULT_PRIMARY_ENGINE, type BridgeJob, type PrimaryEngineConfig, type PublicBridgeState } from "@/lib/device-bridge";
import { initialTask, type TaskState, type WorkflowStep } from "@/lib/workbench-engine";

const mockNavigate = vi.fn();
const mockAct = vi.fn(async () => true);
const mockRemoveTasks = vi.fn(async () => true);
const mockRefresh = vi.fn(async () => undefined);
const mockRunStepNow = vi.fn(async () => undefined);
const mockRunUnderstandNow = vi.fn(async () => undefined);
const mockDispatchStep = vi.fn();
const mockDispatchUnderstand = vi.fn();
const mockCancelJob = vi.fn();

let mockWide = false;
let mockLocationSearchStr = "";
let mockBridgeState: PublicBridgeState = {
  supported: true,
  devices: [],
  jobs: [],
  primaryEngine: DEFAULT_PRIMARY_ENGINE,
};
let mockLocalModelStatus: { supported: boolean; configured: boolean } = {
  supported: true,
  configured: false,
};
let mockAuthMode: "local" | "cloud" | "wechat" = "local";

interface MockWorkbenchState {
  userId: string | null;
  busy: boolean;
  demoMode: boolean;
  hasMore: boolean;
  composer: string;
  saveStatus: string;
  pendingCount: number;
  primaryEngine: PrimaryEngineConfig;
  task: TaskState;
  tasks: Array<{
    id: string;
    owner_id: string;
    title: string;
    state: TaskState;
    revision: number;
    project: string;
    priority: string;
    horizon: string;
    created_at: string;
    updated_at: string;
  }>;
  results: Array<{ id: string; taskId: string }>;
  playbooks: Array<{
    id: string;
    title: string;
    purpose: string;
    status: string;
    current_version: number;
    revision: number;
    created_at: string;
  }>;
  versions: Array<{ playbook_id: string; version: number; steps: WorkflowStep[]; created_at: string }>;
  materials: Array<{
    id: string;
    kind: string;
    category: string;
    title: string;
    content: string;
    path: string;
    source: string;
    proposed_category: string | null;
    alias: string;
    real_name: string;
    updated_at: string;
  }>;
  memories: Array<{ id: string; status: string; target: string }>;
  kbPaths: string[];
  systemDefaultSops: Partial<Record<"knowledge" | "sop" | "tasks" | "audit", string>>;
  kb: {
    roots: string[];
    folders: string[];
    conflicts: Array<{ status: string }>;
    taskMeta: Record<string, unknown>;
    systemDefaultSops: Partial<Record<"knowledge" | "sop" | "tasks" | "audit", string>>;
    bridge: { primaryEngine: PrimaryEngineConfig };
  };
  ai: { active: boolean; status: string; text: string; trace: string[] };
  assistant: { busy: boolean };
  returnTo: null;
  setReturnTo: ReturnType<typeof vi.fn>;
  setComposer: ReturnType<typeof vi.fn>;
  mask: (s: string) => string;
  askLogin: ReturnType<typeof vi.fn>;
  act: typeof mockAct;
  submit: ReturnType<typeof vi.fn>;
  refresh: typeof mockRefresh;
  removeTasks: typeof mockRemoveTasks;
  changeLayout: ReturnType<typeof vi.fn>;
  addFolder: ReturnType<typeof vi.fn>;
  adoptSop: ReturnType<typeof vi.fn>;
  runStepNow: typeof mockRunStepNow;
  runUnderstandNow: typeof mockRunUnderstandNow;
  saveMaterial: ReturnType<typeof vi.fn>;
}

function makeStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep & { status: "todo" | "doing" | "done" } {
  return {
    id: "s1",
    title: "整理核心要点",
    detail: "提炼关键业务信息并生成初稿",
    kind: "work",
    requiresConfirmation: true,
    pauseOnQuestion: false,
    needs: [],
    ask: "",
    output: "文档",
    outputName: "核心要点初稿",
    outputPath: "内容素材",
    skill: null,
    status: "todo",
    ...overrides,
  };
}

function makeDefaultWb(): MockWorkbenchState {
  const baseTask = initialTask("测试任务", {});
  return {
    userId: "u-test-1",
    busy: false,
    demoMode: false,
    hasMore: false,
    composer: "",
    saveStatus: "已保存到云端",
    pendingCount: 0,
    primaryEngine: { ...DEFAULT_PRIMARY_ENGINE },
    task: baseTask,
    tasks: [],
    results: [],
    playbooks: [],
    versions: [],
    materials: [],
    memories: [],
    kbPaths: ["我的业务", "客户资料", "内容素材"],
    systemDefaultSops: {},
    kb: {
      roots: [],
      folders: [],
      conflicts: [],
      taskMeta: {},
      systemDefaultSops: {},
      bridge: { primaryEngine: { ...DEFAULT_PRIMARY_ENGINE } },
    },
    ai: { active: false, status: "", text: "", trace: [] },
    assistant: { busy: false },
    returnTo: null,
    setReturnTo: vi.fn(),
    setComposer: vi.fn(),
    mask: (s: string) => s,
    askLogin: vi.fn(),
    act: mockAct,
    submit: vi.fn(async () => "new-task-id"),
    refresh: mockRefresh,
    removeTasks: mockRemoveTasks,
    changeLayout: vi.fn(async () => true),
    addFolder: vi.fn(async () => true),
    adoptSop: vi.fn(async () => ({ ok: true, similar: [] })),
    runStepNow: mockRunStepNow,
    runUnderstandNow: mockRunUnderstandNow,
    saveMaterial: vi.fn(async () => true),
  };
}

let mockWb: MockWorkbenchState = makeDefaultWb();

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: () => (opts: Record<string, unknown>) => ({
      options: opts,
      useSearch: () => ({}),
    }),
    Link: ({
      to,
      children,
      activeOptions: _activeOptions,
      activeProps: _activeProps,
      ...props
    }: {
      to: string;
      children: ReactNode;
      activeOptions?: unknown;
      activeProps?: unknown;
      [k: string]: unknown;
    }) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
    useNavigate: () => mockNavigate,
    useLocation: () => ({ pathname: "/", searchStr: mockLocationSearchStr }),
    useParams: () => ({}),
  };
});

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getBridgeStateFn) return async () => mockBridgeState;
      if (fn === dispatchTaskStepFn) return mockDispatchStep;
      if (fn === dispatchTaskUnderstandFn) return mockDispatchUnderstand;
      if (fn === cancelBridgeJobFn) return mockCancelJob;
      return async () => ({});
    },
  };
});

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    user: mockWb.userId ? { id: mockWb.userId, email: "tester@example.com" } : null,
    ready: true,
    mode: mockAuthMode,
    askLogin: mockWb.askLogin,
  }),
}));

vi.mock("@/lib/workbench-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workbench-store")>();
  return {
    ...actual,
    useWorkbench: () => mockWb,
  };
});

vi.mock("@/components/workbench/LocalModelCard", () => ({
  useLocalModelStatus: () => ({ data: mockLocalModelStatus, isLoading: false }),
}));

vi.mock("@/components/workbench/ChatPanel", () => ({
  ChatBubbleTrigger: () => null,
  ChatSide: () => null,
  useChatOpen: () => [false, vi.fn()] as const,
  useWide: () => mockWide,
}));

vi.mock("@/components/workbench/TaskChatPanel", () => ({
  AiProgressCard: ({ status }: { status: string }) => <div>{status}</div>,
  ScrollToBottomButton: () => null,
  TaskChatPanel: () => null,
}));

vi.mock("@/components/workbench/SkillsBoard", () => ({
  useSavedSkills: () => ({ data: [] }),
}));

vi.mock("@/components/workbench/StepSkillsField", () => ({
  StepSkillsField: () => <div data-testid="mock-step-skills-field">StepSkillsField</div>,
  notifySkillPeers: vi.fn(),
}));

vi.mock("@/components/workbench/CategoryPicker", () => ({
  CategoryPicker: ({ value }: { value: string }) => (
    <div data-testid="mock-category-picker">{value || "未选目录"}</div>
  ),
}));

vi.mock("@/components/workbench/MaterialPicker", () => ({
  MaterialPicker: ({ label }: { label: string }) => (
    <button type="button" data-testid="mock-material-picker">
      {label}
    </button>
  ),
}));

vi.mock("@/components/workbench/FanOutPanel", () => ({
  ParentChildrenStrip: () => null,
  ParentTaskBreadcrumb: () => null,
}));

vi.mock("@/components/workbench/PageTools", () => ({
  HomeTools: () => null,
  MaterialTools: () => null,
}));

vi.mock("@/components/workbench/ImportButton", () => ({
  ImportButton: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));

vi.mock("@/components/workbench/TodayDueBanner", () => ({
  TodayDueBanner: () => null,
}));

vi.mock("@/components/workbench/KnowledgeBase", () => ({
  WorkspaceCard: () => <section data-testid="mock-workspace-card">本地文件夹直接导入区</section>,
  KnowledgeTree: () => <section data-testid="mock-knowledge-tree">知识库目录树</section>,
}));

vi.mock("@/components/workbench/KnowledgeBackupCard", () => ({
  KnowledgeBackupCard: () => null,
}));

vi.mock("@/components/workbench/MemoryVault", () => ({
  MemoryVault: () => null,
}));

vi.mock("@/components/workbench/WorkbenchAuditCard", () => ({
  WorkbenchAuditBanner: () => null,
}));

vi.mock("@/components/workbench/TuningCard", () => ({
  TuningCard: () => null,
}));

vi.mock("@/components/workbench/KnowledgeChat", () => ({
  KnowledgeChat: () => null,
}));

vi.mock("@/hooks/use-cloud-auto-sync", () => ({
  useCloudAutoSync: () => ({
    phase: "synced",
    status: { lastSyncAt: "2026-12-10T01:00:00Z" },
    lastError: "",
    syncNow: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-conflict-watch", () => ({
  useConflictWatch: () => undefined,
}));

vi.mock("@/hooks/use-telemetry-heartbeat", () => ({
  useTelemetryHeartbeat: () => undefined,
}));

import { useBridgeTakeover } from "@/hooks/use-bridge-takeover";
import { TaskConfirm } from "@/components/workbench/TaskConfirm";
import { RemoteStepCard } from "@/components/workbench/RemoteStepCard";
import { AppShell } from "@/components/workbench/AppShell";
import { Route as HomeRoute } from "@/routes/index";
import { Route as MaterialsRoute } from "@/routes/materials";

function makeBridgeJob(overrides: Partial<BridgeJob> = {}): BridgeJob {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    kind: "task_step",
    deviceId: "22222222-2222-4222-8222-222222222222",
    deviceName: "开发机-Mac",
    agentId: "agy-app",
    agentLabel: "Antigravity App（可见会话）",
    model: "gemini-4-neon-xhigh",
    cwd: "",
    cwdMode: "direct",
    deliveryMode: "mcp_async",
    conversationId: "",
    resumeConversationId: "",
    queueReason: "",
    triggeredBy: "机主手动派发",
    taskId: "task-1",
    taskTitle: "测试任务",
    stepId: "s1",
    stepTitle: "第一步",
    chatScope: "",
    chatSessionId: "",
    chatSurface: "",
    playbookId: "",
    citedMaterialIds: [],
    prompt: "",
    status: "running",
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: "",
    progress: "",
    logs: [],
    resultSummary: "",
    error: "",
    artifacts: [],
    ...overrides,
  };
}

function renderWithQuery(ui: ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    qc,
    ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>),
  };
}

function installMemoryStorage() {
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
}

describe("Wave 4 / P3-B UX Progressive Disclosure, Day-0 Onboarding, Live Elapsed & Narrow Ergonomics", () => {
  beforeEach(() => {
    installMemoryStorage();
    mockWide = false;
    mockLocationSearchStr = "";
    mockAuthMode = "local";
    mockLocalModelStatus = { supported: true, configured: false };
    mockWb = makeDefaultWb();
    mockBridgeState = {
      supported: true,
      devices: [],
      jobs: [],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };
    mockDispatchStep.mockReset();
    mockDispatchUnderstand.mockReset();
    mockCancelJob.mockResolvedValue({ ok: true });
    mockNavigate.mockReset();
    mockAct.mockClear();
    mockRemoveTasks.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("ticks elapsedSec every second while queued/running and cleans up timer immediately when idle", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const baseTime = new Date("2026-12-10T04:00:10.000Z");
    vi.setSystemTime(baseTime);

    const active1sIntervals = new Set<unknown>();
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const setSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      const id = origSetInterval(fn, ms, ...rest);
      if (ms === 1000) active1sIntervals.add(id);
      return id;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: ReturnType<typeof setInterval> | undefined) => {
      active1sIntervals.delete(id);
      return origClearInterval(id);
    }) as typeof clearInterval);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result, unmount } = renderHook(
      () =>
        useBridgeTakeover({
          kind: "task_step",
          targetKey: "task-1",
          userId: "u-test-1",
          stepId: "s1",
          fast: false,
        }),
      { wrapper },
    );

    const flushBridge = async () => {
      await act(async () => {
        await qc.refetchQueries({ queryKey: ["bridge-state"] });
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    await flushBridge();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.elapsedSec).toBe(0);
    expect(active1sIntervals.size).toBe(0);

    // Queued job created 8 seconds ago -> starts at 8s and ticks every second
    const queuedJob = makeBridgeJob({
      status: "queued",
      createdAt: "2026-12-10T04:00:02.000Z",
      startedAt: "",
    });
    mockBridgeState = { ...mockBridgeState, jobs: [queuedJob] };
    await flushBridge();
    expect(result.current.activeJob?.status).toBe("queued");
    expect(result.current.elapsedSec).toBe(8);
    expect(active1sIntervals.size).toBe(1);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current.elapsedSec).toBe(11);

    // Transition to running job started at 04:00:13 -> resets anchor and ticks
    const runningJob = makeBridgeJob({
      status: "running",
      createdAt: "2026-12-10T04:00:02.000Z",
      startedAt: "2026-12-10T04:00:13.000Z",
    });
    mockBridgeState = { ...mockBridgeState, jobs: [runningJob] };
    await flushBridge();
    expect(result.current.activeJob?.status).toBe("running");
    expect(result.current.elapsedSec).toBe(0);
    expect(active1sIntervals.size).toBe(1);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.elapsedSec).toBe(4);

    // Job finishes -> resets to 0 and cleans up 1s interval cleanly (zero leaked timers)
    const doneJob = makeBridgeJob({
      status: "done",
      finishedAt: "2026-12-10T04:00:17.000Z",
    });
    mockBridgeState = { ...mockBridgeState, jobs: [doneJob] };
    await flushBridge();
    expect(result.current.activeJob).toBeNull();
    expect(result.current.elapsedSec).toBe(0);
    expect(active1sIntervals.size).toBe(0);

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current.elapsedSec).toBe(0);

    unmount();
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  it("renders live queued/running elapsed badge in RemoteStepCard", async () => {
    const startedAt = new Date(Date.now() - 14_200).toISOString();
    mockBridgeState = {
      supported: true,
      devices: [],
      jobs: [
        makeBridgeJob({
          taskId: "task-1",
          stepId: "s1",
          status: "running",
          startedAt,
          progress: "正在生成草稿…",
        }),
      ],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };

    renderWithQuery(
      <RemoteStepCard
        taskId="task-1"
        revision={1}
        step={makeStep()}
        paused={false}
        working={null}
        hasOutput={false}
      />,
    );

    const badge = await screen.findByTestId("remote-step-elapsed");
    expect(badge.textContent).toMatch(/已运行 1[45]s/);
  });

  it("collapses clean StepCards by default, expands on click, auto-expands edited/warning steps, and adapts spatial copy to !wide vs wide", async () => {
    const cleanStep = makeStep({ id: "s1", title: "生成初稿", outputPath: "内容素材", ask: "" });
    const missingFolderStep = makeStep({ id: "s2", title: "归档资料", outputPath: "不存在的新目录", ask: "" });
    const askStep = makeStep({ id: "s3", title: "核对报价", outputPath: "客户资料", ask: "请提供最新报价区间" });

    const taskState: TaskState = {
      ...initialTask("帮客户整理首轮方案", {}),
      status: "confirming",
      playbookId: "pb-1",
      playbookTitle: "客户方案标准流程",
      playbookVersion: 1,
      sopDirty: false,
      understanding: {
        ready: true,
        goal: "输出一版客户方案",
        materials: [],
        deliverables: ["核心要点初稿"],
        plan: [],
        basis: "已有 SOP",
        question: null,
        questionWhy: "",
        more: [],
        options: [],
      },
      steps: [cleanStep, missingFolderStep, askStep],
    };

    mockWb.task = taskState;
    mockWb.tasks = [
      {
        id: "task-1",
        owner_id: "u-test-1",
        title: "帮客户整理首轮方案",
        state: taskState,
        revision: 1,
        project: "",
        priority: "medium",
        horizon: "short",
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];
    mockWb.playbooks = [
      {
        id: "pb-1",
        title: "客户方案标准流程",
        purpose: "方案交付",
        status: "fixed",
        current_version: 1,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
      },
    ];

    // 1. Narrow viewport (!wide): clean step-1 collapsed, missing-folder step-2 auto-expanded, delete button present
    mockWide = false;
    const { rerender } = renderWithQuery(<TaskConfirm id="task-1" />);

    expect(screen.getByTestId("confirm-delete-task")).toBeInTheDocument();

    const toggle1 = screen.getByTestId("step-toggle-1");
    expect(toggle1).toHaveAttribute("aria-expanded", "false");
    expect(toggle1).toHaveTextContent("微调步骤");
    expect(screen.getByTestId("step-summary-1")).toBeVisible();
    expect(screen.queryByTestId("step-details-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("step-skills-1")).not.toBeInTheDocument();

    // Missing output folder auto-expands step-2
    const toggle2 = screen.getByTestId("step-toggle-2");
    expect(toggle2).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("step-details-2")).toBeVisible();

    // Clicking 微调步骤 expands step-1 and reveals full engineering controls & testids
    fireEvent.click(toggle1);
    expect(toggle1).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("step-details-1")).toBeVisible();
    expect(screen.getByTestId("step-skills-1")).toBeVisible();

    // 2. Responsive spatial copy when step 1 has an ask: !wide -> "去补充 →", wide -> "去右侧补充 →"
    const askFirstState: TaskState = {
      ...taskState,
      steps: [makeStep({ id: "s1", title: "第一步", outputPath: "内容素材", ask: "补充客户行业" })],
    };
    mockWb.task = askFirstState;
    mockWide = false;
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TaskConfirm id="task-1" />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("step-ask-jump-1")).toHaveTextContent("去补充 →");
    expect(screen.getByTestId("step-ask-jump-1")).not.toHaveTextContent("去右侧补充 →");

    mockWide = true;
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TaskConfirm id="task-1" />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("step-ask-jump-1")).toHaveTextContent("去右侧补充 →");

    // 3. Step-0 header delete button opens ConfirmDelete and removes task on confirm
    fireEvent.click(screen.getByTestId("confirm-delete-task"));
    expect(screen.getByText(/删除「帮客户整理首轮方案」？/)).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "删除" }));
    });
    await waitFor(() => {
      expect(mockRemoveTasks).toHaveBeenCalledWith(["task-1"], false);
    });
  });

  it("shows live elapsed seconds and stage status during Antigravity understanding wait", async () => {
    const waitingState: TaskState = {
      ...initialTask("请帮我梳理本月节奏", {}),
      status: "confirming",
      understanding: {
        ready: false,
        goal: "",
        materials: [],
        deliverables: [],
        plan: [],
        basis: "",
        question: null,
        questionWhy: "",
        more: [],
        options: [],
      },
    };
    mockWb.task = waitingState;
    mockWb.primaryEngine = {
      ...DEFAULT_PRIMARY_ENGINE,
      mode: "device",
      deviceId: "22222222-2222-4222-8222-222222222222",
      agentId: "agy-app",
    };
    mockBridgeState = {
      supported: true,
      devices: [],
      jobs: [
        makeBridgeJob({
          kind: "task_understand",
          taskId: "task-wait",
          stepId: "",
          status: "running",
          startedAt: new Date(Date.now() - 6200).toISOString(),
          progress: "",
        }),
      ],
      primaryEngine: mockWb.primaryEngine,
    };

    renderWithQuery(<TaskConfirm id="task-wait" />);

    const waitLine = await screen.findByTestId("understand-wait-elapsed");
    expect(waitLine.textContent).toMatch(/已等待 [67]s · 等待 Antigravity 回传理解…/);
  });

  it("renders Day-0 onboarding only when signed in with 0 non-sample tasks and 0 own SOPs (excluding systemDefaultSops), and persists dismiss", () => {
    const HomePage = HomeRoute.options.component!;

    // Signed-in with 1 sample task + 1 system default SOP => still Day-0!
    const sampleState = initialTask("示例任务", { sample: true });
    mockWb.userId = "u-test-1";
    mockWb.tasks = [
      {
        id: "sample-1",
        owner_id: "u-test-1",
        title: "示例任务",
        state: sampleState,
        revision: 1,
        project: "",
        priority: "medium",
        horizon: "short",
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];
    mockWb.systemDefaultSops = { knowledge: "sys-kb-id" };
    mockWb.kb.systemDefaultSops = { knowledge: "sys-kb-id" };
    mockWb.playbooks = [
      {
        id: "sys-kb-id",
        title: "整理知识库",
        purpose: "系统默认 SOP",
        status: "fixed",
        current_version: 1,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
      },
    ];

    const { unmount } = renderWithQuery(<HomePage />);
    const card = screen.getByTestId("day0-onboarding");
    expect(card).toBeVisible();
    expect(card).toHaveTextContent("1. 接好模型或桌面 Antigravity");
    expect(card).toHaveTextContent("2. 放入 1 份业务资料");
    expect(card).toHaveTextContent("3. 在上方说出第 1 件具体工作");

    // Dismiss persists in localStorage
    fireEvent.click(screen.getByTestId("day0-onboarding-dismiss"));
    expect(screen.queryByTestId("day0-onboarding")).not.toBeInTheDocument();
    expect(window.localStorage.getItem("xiansuo-day0-onboarding-dismissed-v1")).toBe("1");
    unmount();

    // Re-mounting stays dismissed while flag is set
    const r2 = renderWithQuery(<HomePage />);
    expect(screen.queryByTestId("day0-onboarding")).not.toBeInTheDocument();
    r2.unmount();

    // Clear dismiss flag, add 1 real (non-sample) task => hidden
    window.localStorage.clear();
    mockWb.tasks = [
      {
        id: "real-1",
        owner_id: "u-test-1",
        title: "真实任务",
        state: initialTask("真实任务", {}),
        revision: 1,
        project: "",
        priority: "medium",
        horizon: "short",
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];
    const r3 = renderWithQuery(<HomePage />);
    expect(screen.queryByTestId("day0-onboarding")).not.toBeInTheDocument();
    r3.unmount();

    // 0 tasks, but 1 own business SOP => hidden
    mockWb.tasks = [];
    mockWb.playbooks = [
      ...mockWb.playbooks,
      {
        id: "own-sop-1",
        title: "我的客户交付流程",
        purpose: "业务 SOP",
        status: "trial",
        current_version: 1,
        revision: 1,
        created_at: "2026-12-05T00:00:00Z",
      },
    ];
    const r4 = renderWithQuery(<HomePage />);
    expect(screen.queryByTestId("day0-onboarding")).not.toBeInTheDocument();
    r4.unmount();
  });

  it("surfaces direct file/folder upload strip immediately on /materials when materials.length === 0", () => {
    const MaterialsPage = MaterialsRoute.options.component!;
    mockWb.userId = "u-test-1";
    mockWb.materials = [];

    const { unmount } = renderWithQuery(<MaterialsPage />);
    expect(screen.getByTestId("empty-kb-import")).toBeVisible();
    expect(screen.getByTestId("mock-workspace-card")).toBeVisible();
    unmount();

    // Once at least 1 material exists, the empty-state upload strip hides
    mockWb.materials = [
      {
        id: "m1",
        kind: "knowledge",
        category: "我的业务",
        title: "产品手册",
        content: "正文",
        path: "产品手册.md",
        source: "local",
        proposed_category: null,
        alias: "",
        real_name: "",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];
    const r2 = renderWithQuery(<MaterialsPage />);
    expect(screen.queryByTestId("empty-kb-import")).not.toBeInTheDocument();
    r2.unmount();
  });

  it("wires live data-assistant on AppShell from #chat-side-slot and supports ?density=compact header ergonomics", async () => {
    mockLocationSearchStr = "?density=compact";
    renderWithQuery(
      <AppShell>
        <div>内容区</div>
      </AppShell>,
    );

    const shell = screen.getByTestId("app-shell");
    expect(shell).toHaveAttribute("data-assistant", "closed");
    expect(shell).toHaveAttribute("data-density", "compact");
    expect(screen.getByTestId("save-status")).toHaveTextContent("已保存到云端");

    // Secondary pill labels carry sr-only in compact mode while tooltips stay accessible
    const enginePill = screen.getByTestId("primary-engine-pill");
    expect(enginePill).toHaveAttribute("title");
    expect(enginePill.querySelector(".header-pill-label")).toHaveClass("sr-only");

    const syncPill = screen.getByTestId("cloud-sync-pill");
    expect(syncPill).toHaveAttribute("title");
    expect(syncPill.querySelector(".header-pill-label")).toHaveClass("sr-only");

    // Mounting an element into #chat-side-slot flips data-assistant to "open"
    const slot = document.getElementById("chat-side-slot")!;
    const aside = document.createElement("aside");
    aside.setAttribute("data-testid", "chat-side");
    act(() => {
      slot.appendChild(aside);
    });
    await waitFor(() => {
      expect(shell).toHaveAttribute("data-assistant", "open");
    });

    // Removing the element flips data-assistant back to "closed"
    act(() => {
      slot.removeChild(aside);
    });
    await waitFor(() => {
      expect(shell).toHaveAttribute("data-assistant", "closed");
    });
  });

  it("replaces stale dialog copy in playbooks.tsx with 右侧的 AI 对话栏", () => {
    const src = readFileSync(resolve(process.cwd(), "src/routes/playbooks.tsx"), "utf8");
    expect(src).not.toContain("上面的对话框");
    expect(src).toContain("右侧的 AI 对话栏");
  });
});
