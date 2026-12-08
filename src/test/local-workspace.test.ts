import { describe, expect, it } from 'vitest';
import { MAX_FILES, MAX_FILE_BYTES, MAX_UNPACKED_BYTES } from '@/lib/knowledge';
import { decodeTextBytes, openFromInput } from '@/lib/local-workspace';

function mockFile(name: string, content: string | Uint8Array<ArrayBuffer>, relPath = '', sizeOverride?: number): File {
  const f = new File([content], name, { type: 'text/plain' });
  if (relPath) Object.defineProperty(f, 'webkitRelativePath', { value: relPath });
  if (sizeOverride !== undefined) Object.defineProperty(f, 'size', { value: sizeOverride });
  return f;
}

describe('本地文件夹读取规则与上限', () => {
  it('文件数量与大小上限与约定一致：5000 份、单份 20 MB、总计 500 MB', () => {
    expect(MAX_FILES).toBe(5000);
    expect(MAX_FILE_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_UNPACKED_BYTES).toBe(500 * 1024 * 1024);
  });

  it('清理 NUL 字节并支持 UTF-16 LE 文本，避免数据库拒收', () => {
    const withNull = new Uint8Array([0x61, 0x00, 0x62, 0x00]);
    expect(decodeTextBytes(withNull)).toBe('ab');
    const utf16le = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
    expect(decodeTextBytes(utf16le)).toBe('Hi');
  });

  it('单份文件读取异常、空文件、超过 20 MB 或隐藏文件只跳过不打断整个文件夹', async () => {
    const broken = mockFile('broken.md', 'ok', '资料库/broken.md');
    Object.defineProperty(broken, 'arrayBuffer', { value: () => Promise.reject(new Error('NotReadableError')), configurable: true });
    const ws = await openFromInput([
      mockFile('正常.md', '正文内容', '资料库/子目录\\正常.md'),
      mockFile('大文件.md', 'x', '资料库/大文件.md', MAX_FILE_BYTES + 1),
      mockFile('空.md', '', '资料库/空.md'),
      mockFile('~$锁文件.md', 'temp', '资料库/~$锁文件.md'),
      broken,
    ]);
    expect(ws.name).toBe('资料库');
    expect(ws.files).toHaveLength(1);
    expect(ws.files[0]?.path).toBe('子目录/正常.md');
    expect(ws.skipped).toBeGreaterThanOrEqual(3);
  });

  it('支持超过 300 份文件（测试 400 份），且不截断在旧上限', async () => {
    const list = Array.from({ length: 400 }, (_, i) => mockFile(`f${i}.md`, `内容 ${i}`, `批量目录/f${i}.md`));
    const ws = await openFromInput(list);
    expect(ws.files).toHaveLength(400);
    expect(ws.capped).toBeUndefined();
  });
});