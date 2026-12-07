import { describe, expect, it } from 'vitest';
import { plainText } from '@/lib/doc-text';

describe('成果复制成纯文字', () => {
  it('去掉标题、加粗、引用、链接的标记，文字和分段保留', () => {
    expect(plainText('# 今天的朋友圈\n\n**第一句**很重要，*真的*。\n\n> 客户原话\n\n见 [官网](https://a.cn)')).toBe('今天的朋友圈\n\n第一句很重要，真的。\n\n客户原话\n\n见 官网（https://a.cn）');
  });
  it('列表变成圆点，待办变成方框，编号保留', () => {
    expect(plainText('- 要点一\n- 要点二\n1. 第一步\n- [ ] 没做\n- [x] 做了')).toBe('• 要点一\n• 要点二\n1. 第一步\n☐ 没做\n☑ 做了');
  });
  it('表格变成用制表符分开的行，可以贴进表格软件', () => {
    expect(plainText('| 平台 | 条数 |\n| --- | --- |\n| 朋友圈 | 3 |')).toBe('平台\t条数\n朋友圈\t3');
  });
  it('普通文字原样不动，星号乘号不被误删', () => {
    expect(plainText('价格 3 * 5 = 15 元\n第二行')).toBe('价格 3 * 5 = 15 元\n第二行');
  });
});
