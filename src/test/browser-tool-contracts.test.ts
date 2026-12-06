import { describe, expect, it } from 'vitest';
import { addTaskInput, noToolInput } from '@/lib/browser-tool-contracts';
import { partialString } from '@/lib/partial-json';

describe('页面工具安全边界', () => {
  it('创建任务只接受说明和当前做法，不接受角色、用户或执行参数', () => { expect(() => addTaskInput.parse({ input: '任务', ownerId: 'other', execute: true })).toThrow(); expect(addTaskInput.parse({ input: '任务' }).input).toBe('任务'); });
  it('无参数读取动作拒绝额外用户 ID', () => { expect(() => noToolInput.parse({ userId: 'other' })).toThrow(); });
});
describe('边生成边显示', () => {
  it('从没生成完的内容里取出正文已有的部分，换行和引号正确还原', () => {
    expect(partialString('{"title":"成果","summary":"一句话","content":"一、卡点\\n他说「没时间', 'content')).toBe('一、卡点\n他说「没时间');
    expect(partialString('{"title":"a","content":"说\\"好\\"","questions":[]}', 'content')).toBe('说"好"');
    expect(partialString('{"title":"a"', 'content')).toBe('');
  });
});
