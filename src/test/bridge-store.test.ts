import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mutateBridge,
  reconcileSettledBridgeJobs,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  reportBridgeProgress,
  updatePrimaryEngine,
} from '@/lib/bridge.server';
import { patchKb, readKb } from '@/lib/kb-settings.server';
import { initialTask } from '@/lib/workbench-engine';

const USER = '00000000-0000-4000-8000-000000000099';
const prevAuthMode = process.env['AUTH_MODE'];

beforeEach(() => {
  process.env['AUTH_MODE'] = 'local';
});

afterEach(() => {
  if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = prevAuthMode;
});

function makeSettingsDb(initialKb: Record<string, unknown> = {}) {
  let row: Record<string, unknown> = {
    owner_id: USER,
    kb: initialKb,
    updated_at: new Date().toISOString(),
  };
  let upsertCount = 0;

  const builder = () => {
    let op: 'select' | 'upsert' = 'select';
    let payload: Record<string, unknown> = {};
    const chain: Record<string, unknown> = {
      select: () => chain,
      upsert: (v: Record<string, unknown>) => {
        op = 'upsert';
        payload = v;
        return chain;
      },
      eq: () => chain,
      maybeSingle: async () => {
        // Yield a tick to expose any stale read-modify-write races if locking were absent.
        await new Promise((r) => setTimeout(r, 2));
        return { data: { kb: structuredClone(row['kb']) }, error: null };
      },
      then: (resolve: (v: { data: null; error: null }) => void) => {
        if (op === 'upsert') {
          upsertCount += 1;
          row = { ...row, ...payload, kb: structuredClone(payload['kb']) };
        }
        resolve({ data: null, error: null });
      },
    };
    return chain;
  };

  return {
    db: { from: () => builder() } as never,
    caller: { db: { from: () => builder() } as never, userId: USER },
    getUpsertCount: () => upsertCount,
  };
}

describe('bridge-store mutateBridge serialization & slice isolation', () => {
  it('concurrent registerBridgeDevice + mutateBridge + patchKb serialize through mutateKb with zero lost updates', async () => {
    const { db, caller } = makeSettingsDb({ folders: ['我的业务/产品'] });

    const [devA, devB] = await Promise.all([
      registerBridgeDevice(caller, { name: '开发机 A', role: 'dev', tags: ['mac'] }),
      registerBridgeDevice(caller, { name: '开发机 B', role: 'general' }),
      mutateBridge(db, USER, async (bridge) => {
        await new Promise((r) => setTimeout(r, 2));
        return {
          bridge: {
            primaryEngine: {
              ...bridge.primaryEngine,
              agentId: 'agy-app',
              model: 'gemini-4-neon-xhigh',
              strictNoFallback: true,
            },
          },
          result: true,
        };
      }),
      patchKb(db, USER, { folders: ['我的业务/产品', '客户资料'] }),
    ]);

    await updatePrimaryEngine(caller, {
      mode: 'device',
      deviceId: devA.device.id,
      agentId: 'agy-app',
      model: 'gemini-4-neon-xhigh',
      strictNoFallback: true,
    });

    const kb = await readKb(db);
    expect(kb.folders).toEqual(['我的业务/产品', '客户资料']);
    expect(kb.bridge.devices).toHaveLength(2);
    expect(kb.bridge.devices.map((d) => d.id).sort()).toEqual([devA.device.id, devB.device.id].sort());
    expect(kb.bridge.primaryEngine.mode).toBe('device');
    expect(kb.bridge.primaryEngine.deviceId).toBe(devA.device.id);
    expect(kb.bridge.primaryEngine.model).toBe('gemini-4-neon-xhigh');
    expect(kb.bridge.primaryEngine.strictNoFallback).toBe(true);
  });

  it('mutateBridge skips persistence write when mutator returns no bridge/chatSessions patch', async () => {
    const { db, getUpsertCount } = makeSettingsDb({ folders: ['A'] });
    const res = await mutateBridge(db, USER, (bridge) => ({
      result: bridge.devices.length,
    }));
    expect(res).toBe(0);
    expect(getUpsertCount()).toBe(0);
  });

  it('reconcileSettledBridgeJobs auto-settles running task_understand when task understanding is already ready, and reportBridgeProgress backfills agentTrace', async () => {
    const TASK_ID = 'b896c6c0-20e3-41f2-b84e-ecff580e8fd7';
    const JOB_ID = '11111111-1111-4111-8111-111111111111';
    const CONV_ID = 'ad1c7372-7d1f-422d-b6ec-63c03890392b';
    const settledTaskState = {
      ...initialTask('修复知识库低分'),
      understanding: {
        ready: true,
        goal: '完成知识库 33 项问题修复',
        materials: [],
        deliverables: ['修复清单'],
        basis: '已对齐',
        question: null,
        questionWhy: '',
        options: [],
      },
    };
    const settingsStore = makeSettingsDb({});
    const multiDb = {
      from: (table: string) => {
        if (table === 'workbench_tasks') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            in: () => Promise.resolve({ data: [{ id: TASK_ID, state: settledTaskState }], error: null }),
          };
          return chain;
        }
        return (settingsStore.db as { from: (t: string) => unknown }).from(table);
      },
    } as never;
    const caller = { db: multiDb, userId: USER };

    const dev = await registerBridgeDevice(caller, { name: '开发机', role: 'dev' });
    await mutateBridge(multiDb, USER, (bridge) => ({
      bridge: {
        jobs: [
          {
            id: JOB_ID,
            kind: 'task_understand',
            deviceId: dev.device.id,
            deviceName: dev.device.name,
            agentId: 'agy-app',
            agentLabel: 'Antigravity App（可见会话）',
            model: 'gemini-4-neon-xhigh',
            cwd: '',
            cwdMode: 'direct',
            deliveryMode: 'mcp_async',
            conversationId: CONV_ID,
            resumeConversationId: '',
            queueReason: '',
            triggeredBy: '主 AI 引擎接管',
            taskId: TASK_ID,
            taskTitle: '工作台健康修复',
            stepId: 'understand',
            stepTitle: '对齐理解与挑选 SOP',
            chatScope: '',
            chatSessionId: '',
            chatSurface: '',
            playbookId: '',
            citedMaterialIds: [],
            prompt: '',
            status: 'running',
            createdAt: '2026-12-10T05:57:10.000Z',
            startedAt: '2026-12-10T05:57:11.000Z',
            finishedAt: '',
            progress: '等待回传…',
            logs: [],
            resultSummary: '',
            error: '',
            artifacts: [],
          },
          ...bridge.jobs,
        ],
      },
      result: true,
    }));

    // Heartbeat returns watchJobs for running mcp_async job
    const hb1 = await recordDeviceHeartbeat(
      { caller, deviceId: dev.device.id, deviceName: dev.device.name },
      { platform: 'darwin', hostname: 'mac', agents: [], sidecarMode: true, defaultCwd: '', recentDirs: [] },
    );
    expect(hb1.watchJobs).toEqual([{ id: JOB_ID, kind: 'task_understand', conversationId: CONV_ID }]);

    // Server auto-reconciles zombie running job against settled task
    const count = await reconcileSettledBridgeJobs(caller);
    expect(count).toBe(1);

    // Heartbeat now asks daemon to backfill missing agentTrace for settled job
    const hb2 = await recordDeviceHeartbeat(
      { caller, deviceId: dev.device.id, deviceName: dev.device.name },
      { platform: 'darwin', hostname: 'mac', agents: [], sidecarMode: true, defaultCwd: '', recentDirs: [] },
    );
    expect(hb2.watchJobs).toEqual([]);
    expect(hb2.backfillTraceJobs).toEqual([{ id: JOB_ID, conversationId: CONV_ID }]);

    // Post-settlement reportBridgeProgress accepts final agentTrace backfill and returns settled: true
    const prog = await reportBridgeProgress(
      { caller, deviceId: dev.device.id, deviceName: dev.device.name },
      {
        jobId: JOB_ID,
        agentTrace: [
          { seq: 1, kind: 'thinking', title: '思考过程', text: '已核对 33 项扣分', at: '2026-12-10T05:58:00Z' },
        ],
      },
    );
    expect(prog.settled).toBe(true);
    expect(prog.status).toBe('done');

    const kb = await readKb(multiDb);
    expect(kb.bridge.jobs[0]?.status).toBe('done');
    expect(kb.bridge.jobs[0]?.agentTrace).toHaveLength(1);
  });
});
