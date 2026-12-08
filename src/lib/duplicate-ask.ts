// 发现重复资料时，请页面上的那一个对话框来问机主“留哪份”。返回：被移走的文件 → 留下来的那份。
import type { DupGroupView } from './knowledge-dedupe.functions';

export type DupAnswer = Record<string, string>;
type Handler = (groups: DupGroupView[], done: (a: DupAnswer) => void) => void;
let handler: Handler | null = null;
export const registerDuplicateDialog = (h: Handler | null) => { handler = h; };
export const askDuplicates = (groups: DupGroupView[]): Promise<DupAnswer> => new Promise((resolve) => { if (!handler || !groups.length) resolve({}); else handler(groups, resolve); });
