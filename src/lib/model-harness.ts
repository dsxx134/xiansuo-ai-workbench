// 约束模型按规定格式输出的纯规则：取出 JSON → 校验 → 不合格时带着原因让它改一次 → 仍不合格就停下。
// 只有“格式不合格”才修正一次；网络或服务失败直接抛出，不重发，避免重复消耗。

export class FormatError extends Error {
  constructor(readonly reason: string) { super('AI 返回的内容格式不对，这一步先停下，请再试一次。'); this.name = 'FormatError'; }
}

// 模型有时会在 JSON 外面包代码块或多说一两句话，这里只取出那个对象。
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf('{'); const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SyntaxError('没有找到 JSON 对象');
  return JSON.parse(body.slice(start, end + 1));
}

function reasonOf(error: unknown): string {
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray(error.issues)) {
    return (error.issues as { path?: unknown[]; message?: string }[]).slice(0, 8).map((i) => `${(i.path ?? []).join('.') || '(根)'}：${i.message ?? '不符合要求'}`).join('；');
  }
  return error instanceof Error ? error.message : '无法解析';
}

export type ModelCall = (repair: { previous: string; reason: string } | null) => Promise<string>;

export async function validated<T>(call: ModelCall, parse: (value: unknown) => T): Promise<T> {
  const first = await call(null);
  let reason: string;
  try { return parse(extractJson(first)); } catch (error) { reason = reasonOf(error); }
  const second = await call({ previous: first.slice(0, 6000), reason });
  try { return parse(extractJson(second)); } catch (error) { throw new FormatError(reasonOf(error)); }
}
