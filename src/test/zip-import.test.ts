import { describe, expect, it } from 'vitest';
import { ZIP_MAX_BYTES, ZIP_MAX_ENTRIES, ZIP_MAX_FILE, ZIP_MAX_UNPACKED, checkZipFile, planZip } from '@/lib/zip-import';

describe('压缩包导入的大小规定', () => {
  it('压缩包本身不超过 100 MB', () => {
    expect(ZIP_MAX_BYTES).toBe(100 * 1024 * 1024);
    expect(checkZipFile('资料.zip', ZIP_MAX_BYTES)).toBeNull();
    expect(checkZipFile('资料.zip', ZIP_MAX_BYTES + 1)).toContain('100 MB');
    expect(checkZipFile('资料.rar', 10)).toContain('.zip');
  });
  it('解开后超过 500 MB 整包拒收，500 MB 以内放行', () => {
    expect(ZIP_MAX_UNPACKED).toBe(500 * 1024 * 1024);
    const over = planZip('a.zip', Array.from({ length: 300 }, (_, i) => ({ name: `f${i}.md`, size: 1.8 * 1024 * 1024 })));
    expect(over.error).toContain('500 MB'); expect(over.accept).toHaveLength(0);
    const ok = planZip('a.zip', Array.from({ length: 250 }, (_, i) => ({ name: `f${i}.md`, size: 2 * 1024 * 1024 })));
    expect(ok.error).toBeNull(); expect(ok.accept).toHaveLength(250);
  });
  it('超过 5000 个文件整包拒收，5000 个以内放行', () => {
    expect(ZIP_MAX_ENTRIES).toBe(5000);
    expect(planZip('a.zip', Array.from({ length: 5001 }, (_, i) => ({ name: `f${i}.md`, size: 10 }))).error).toContain('5000');
    expect(planZip('a.zip', Array.from({ length: 5000 }, (_, i) => ({ name: `f${i}.md`, size: 10 }))).error).toBeNull();
  });
  it('单个文档超过 20 MB 只跳过这一个', () => {
    expect(ZIP_MAX_FILE).toBe(20 * 1024 * 1024);
    const plan = planZip('a.zip', [{ name: 'ok.md', size: ZIP_MAX_FILE }, { name: 'big.md', size: ZIP_MAX_FILE + 1 }]);
    expect(plan.accept.map((a) => a.path)).toEqual(['ok.md']);
    expect(plan.skipped).toEqual([{ path: 'big.md', reason: expect.stringContaining('20 MB') }]);
  });
  it('现代办公文档（docx/pptx/xlsx/pdf）放行，旧版 2003 与图片/隐藏文件按规则分类处理', () => {
    const plan = planZip('a.zip', [
      { name: 'a.md', size: 5 },
      { name: '报价.docx', size: 5 },
      { name: '方案.pdf', size: 5 },
      { name: '旧版.doc', size: 5 },
      { name: '海报.png', size: 5 },
      { name: '__MACOSX/._a.md', size: 5 },
      { name: '.DS_Store', size: 5 },
    ]);
    expect(plan.accept.map((a) => a.path).sort()).toEqual(['a.md', '报价.docx', '方案.pdf']);
    expect(plan.skipped.find((s) => s.path === '旧版.doc')?.reason).toContain('2003');
    expect(plan.skipped.find((s) => s.path === '海报.png')?.reason).toContain('直接上传图片');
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
