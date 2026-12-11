import { describe, expect, it } from 'vitest';
import { kbShape } from '@/lib/settings-shape';
import {
  SYSTEM_SOP_DEFS,
  formatSystemSopPromptBlock,
  freshDefaultSteps,
  systemSopDefByKey,
  systemSopKeyForPlaybook,
} from '@/lib/system-default-sops';
import { ensureSystemDefaultSops } from '@/lib/system-default-sops.server';
import { stepSchema } from '@/lib/workbench-engine';

describe('工作台默认 SOP（4 套预设、独立隔离与对话栏/健康自检动态读取）', () => {
  it('预装的 4 套默认 SOP 步骤均通过 stepSchema 校验且结构完整', () => {
    expect(SYSTEM_SOP_DEFS).toHaveLength(4);
    expect(SYSTEM_SOP_DEFS.map((d) => d.key)).toEqual(['knowledge', 'sop', 'tasks', 'audit']);
    for (const def of SYSTEM_SOP_DEFS) {
      expect(def.title).toBeTruthy();
      expect(def.defaultSteps.length).toBeGreaterThanOrEqual(4);
      const parsed = stepSchema.array().parse(def.defaultSteps);
      expect(parsed).toHaveLength(def.defaultSteps.length);
    }
  });

  it('systemSopKeyForPlaybook 能把 4 套工作台默认 SOP 与普通业务 SOP 清楚隔离', () => {
    const map = {
      knowledge: '11111111-1111-4111-8111-111111111111',
      sop: '22222222-2222-4222-8222-222222222222',
      tasks: '33333333-3333-4333-8333-333333333333',
      audit: '44444444-4444-4444-8444-444444444444',
    };
    expect(systemSopKeyForPlaybook(map.knowledge, map)).toBe('knowledge');
    expect(systemSopKeyForPlaybook(map.sop, map)).toBe('sop');
    expect(systemSopKeyForPlaybook(map.tasks, map)).toBe('tasks');
    expect(systemSopKeyForPlaybook(map.audit, map)).toBe('audit');
    expect(systemSopKeyForPlaybook('99999999-9999-4999-8999-999999999999', map)).toBeNull();
  });

  it('freshDefaultSteps 返回独立深拷贝，formatSystemSopPromptBlock 带出新版步骤', () => {
    const a = freshDefaultSteps('knowledge');
    const b = freshDefaultSteps('knowledge');
    a[0]!.title = '修改后的临时步骤';
    expect(b[0]!.title).not.toBe('修改后的临时步骤');

    const block = formatSystemSopPromptBlock(systemSopDefByKey('knowledge'), '整理知识库', 4, a);
    expect(block.版本).toBe(4);
    expect(block.步骤[0]?.名称).toBe('修改后的临时步骤');
  });

  it('旧版 workbench_settings.kb 缺少 systemDefaultSops 时安全回退空对象', () => {
    const parsed = kbShape.parse({ roots: [], folders: [] });
    expect(parsed.systemDefaultSops).toEqual({});
  });

  it('ensureSystemDefaultSops 在空工作台幂等补齐 3 套默认 SOP 及设置映射，二次调用零写入', async () => {
    let seq = 0;
    let upserts = 0;
    let savedKb: Record<string, unknown> = {};
    const playbooks: unknown[] = [];
    const versions: unknown[] = [];
    const mockDb = {
      from: (table: string) => {
        if (table === 'workbench_playbooks') {
          return {
            insert: (row: Record<string, unknown>) => ({
              select: () => ({
                single: async () => {
                  seq += 1;
                  const created = { id: `00000000-0000-4000-8000-00000000000${seq}`, status: 'trial', current_version: 1, revision: 1, created_at: '2026-12-09T00:00:00Z', ...row };
                  playbooks.push(created);
                  return { data: created, error: null };
                },
              }),
            }),
          };
        }
        if (table === 'workbench_versions') {
          return {
            insert: (row: Record<string, unknown>) => ({
              select: () => ({
                single: async () => {
                  const created = { id: `10000000-0000-4000-8000-00000000000${seq}`, created_at: '2026-12-09T00:00:00Z', ...row };
                  versions.push(created);
                  return { data: created, error: null };
                },
              }),
            }),
          };
        }
        return {
          select: () => ({
            maybeSingle: async () => ({ data: { kb: savedKb }, error: null }),
          }),
          upsert: async (row: { kb?: Record<string, unknown> }) => {
            upserts += 1;
            savedKb = row?.kb ?? savedKb;
            return { error: null };
          },
        };
      },
    };

    const first = await ensureSystemDefaultSops(mockDb as never, 'owner-1', [], {});
    expect(first.createdPlaybooks).toHaveLength(4);
    expect(first.createdVersions).toHaveLength(4);
    expect(Object.keys(first.updatedKb.systemDefaultSops)).toEqual(['knowledge', 'sop', 'tasks', 'audit']);
    expect(upserts).toBe(1);

    const second = await ensureSystemDefaultSops(mockDb as never, 'owner-1', first.createdPlaybooks, first.updatedKb);
    expect(second.createdPlaybooks).toHaveLength(0);
    expect(second.createdVersions).toHaveLength(0);
    expect(upserts).toBe(1);
  });
});
