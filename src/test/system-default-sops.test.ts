import { describe, expect, it } from 'vitest';
import { kbShape } from '@/lib/settings-shape';
import {
  SYSTEM_SOP_DEFS,
  formatSystemSopPromptBlock,
  freshDefaultSteps,
  systemSopDefByKey,
  systemSopKeyForPlaybook,
} from '@/lib/system-default-sops';
import { stepSchema } from '@/lib/workbench-engine';

describe('工作台默认 SOP（3 套预设、独立隔离与对话栏动态读取）', () => {
  it('预装的 3 套默认 SOP 步骤均通过 stepSchema 校验且结构完整', () => {
    expect(SYSTEM_SOP_DEFS).toHaveLength(3);
    expect(SYSTEM_SOP_DEFS.map((d) => d.key)).toEqual(['knowledge', 'sop', 'tasks']);
    for (const def of SYSTEM_SOP_DEFS) {
      expect(def.title).toBeTruthy();
      expect(def.defaultSteps.length).toBeGreaterThanOrEqual(4);
      const parsed = stepSchema.array().parse(def.defaultSteps);
      expect(parsed).toHaveLength(def.defaultSteps.length);
    }
  });

  it('systemSopKeyForPlaybook 能把 3 套工作台默认 SOP 与普通业务 SOP 清楚隔离', () => {
    const map = {
      knowledge: '11111111-1111-4111-8111-111111111111',
      sop: '22222222-2222-4222-8222-222222222222',
      tasks: '33333333-3333-4333-8333-333333333333',
    };
    expect(systemSopKeyForPlaybook(map.knowledge, map)).toBe('knowledge');
    expect(systemSopKeyForPlaybook(map.sop, map)).toBe('sop');
    expect(systemSopKeyForPlaybook(map.tasks, map)).toBe('tasks');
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
});
