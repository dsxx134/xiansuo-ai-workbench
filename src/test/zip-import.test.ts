import { describe, expect, it } from 'vitest';
import { ZIP_MAX_BYTES, ZIP_MAX_FILE, checkZipFile, planZip } from '@/lib/zip-import';

describe('压缩包导入的大小规定', () => {
  it('压缩包本身不超过 50 MB', () => {
    expect(checkZipFile('资料.zip', ZIP_MAX_BYTES)).toBeNull();
    expect(checkZipFile('资料.zip', ZIP_MAX_BYTES + 1)).toContain('50 MB');
    expect(checkZipFile('资料.rar', 10)).toContain('.zip');
  });
  it('解开后超过 200 MB 整包拒收', () => {
    const plan = planZip('a.zip', Array.from({ length: 150 }, (_, i) => ({ name: `f${i}.md`, size: 1.5 * 1024 * 1024 })));
    expect(plan.error).toContain('200 MB'); expect(plan.accept).toHaveLength(0);
  });
  it('超过 2000 个文件整包拒收', () => {
    expect(planZip('a.zip', Array.from({ length: 2001 }, (_, i) => ({ name: `f${i}.md`, size: 10 }))).error).toContain('2000');
    expect(planZip('a.zip', Array.from({ length: 2000 }, (_, i) => ({ name: `f${i}.md`, size: 10 }))).error).toBeNull();
  });
  it('单个文字文件超过 2 MB 只跳过这一个', () => {
    const plan = planZip('a.zip', [{ name: 'ok.md', size: ZIP_MAX_FILE }, { name: 'big.md', size: ZIP_MAX_FILE + 1 }]);
    expect(plan.accept.map((a) => a.path)).toEqual(['ok.md']);
    expect(plan.skipped).toEqual([{ path: 'big.md', reason: expect.stringContaining('2 MB') }]);
  });
  it('非文字文件列入跳过并说明原因，隐藏文件不打扰', () => {
    const plan = planZip('a.zip', [{ name: 'a.md', size: 5 }, { name: '报价.docx', size: 5 }, { name: '__MACOSX/._a.md', size: 5 }, { name: '.DS_Store', size: 5 }]);
    expect(plan.accept).toHaveLength(1);
    expect(plan.skipped.map((s) => s.path)).toEqual(['报价.docx']);
  });
  it('保留文件夹层级；只包着一个文件夹时去掉这一层', () => {
    const plan = planZip('我的资料.zip', [{ name: '我的资料/', size: 0 }, { name: '我的资料/客户/张三.md', size: 5 }, { name: '我的资料/话术.txt', size: 5 }, { name: '__MACOSX/我的资料/._话术.txt', size: 5 }]);
    expect(plan.root).toBe('我的资料');
    expect(plan.accept.map((a) => a.path).sort()).toEqual(['客户/张三.md', '话术.txt']);
  });
  it('越界路径不收', () => {
    const plan = planZip('a.zip', [{ name: '../../etc/x.md', size: 5 }, { name: 'ok/a.md', size: 5 }, { name: 'b.md', size: 5 }]);
    expect(plan.accept.map((a) => a.path).sort()).toEqual(['b.md', 'ok/a.md']);
    expect(plan.skipped[0]?.reason).toBe('路径不正常');
  });
});
