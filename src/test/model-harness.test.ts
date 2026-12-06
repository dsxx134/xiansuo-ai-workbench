import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FormatError, extractJson, validated } from '@/lib/model-harness';

const schema = z.object({ items: z.array(z.object({ title: z.string(), body: z.string() })) });
const good = JSON.stringify({ items: [{ title: 'a', body: 'b' }] });

describe('模型输出格式约束', () => {
  it('第一次就合格时只调用一次', async () => {
    let calls = 0;
    const out = await validated(async () => { calls += 1; return good; }, (v) => schema.parse(v));
    expect(out.items).toHaveLength(1); expect(calls).toBe(1);
  });
  it('能从代码块和多余的话里取出 JSON', () => {
    expect(extractJson('好的，结果如下：\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });
  it('格式不合格时带着原因只修正一次', async () => {
    const seen: (string | null)[] = [];
    const out = await validated(async (repair) => { seen.push(repair?.reason ?? null); return repair ? good : '{"items":[{"title":"a"}]}'; }, (v) => schema.parse(v));
    expect(out.items[0]?.body).toBe('b');
    expect(seen).toHaveLength(2); expect(seen[0]).toBeNull(); expect(seen[1]).toContain('items.0.body');
  });
  it('修正后仍不合格就停下，不再调用第三次', async () => {
    let calls = 0;
    await expect(validated(async () => { calls += 1; return '不是 JSON'; }, (v) => schema.parse(v))).rejects.toBeInstanceOf(FormatError);
    expect(calls).toBe(2);
  });
  it('网络或服务失败不重发', async () => {
    let calls = 0;
    await expect(validated(async () => { calls += 1; throw new Error('连接断开'); }, (v) => schema.parse(v))).rejects.toThrow('连接断开');
    expect(calls).toBe(1);
  });
});
