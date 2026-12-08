// 填到一半的内容（回答、补充、聊天框里没发的话）：边写边存在浏览器本地，切页面、刷新回来还在；提交成功后清掉。
// 属于临时界面状态，不进任务的 state / revision。这里是纯规则：存、取、清、上限与过期。
export const DRAFT_KEY = 'xiansuo-drafts-v1';
export const DRAFT_MAX = 40; // 最多留多少张卡的草稿
export const DRAFT_BYTES = 400_000; // 单份草稿上限（主要是图片）
export const DRAFT_DAYS = 14;

export interface DraftEntry { at: number; v: unknown }
export type DraftStore = Record<string, DraftEntry>;
export const draftId = (taskId: string, card: string) => `${taskId}:${card}`;

const isEmpty = (v: unknown): boolean => v == null || v === '' || (Array.isArray(v) ? v.every(isEmpty) : typeof v === 'object' ? Object.values(v as object).every(isEmpty) : false);

export function parseDrafts(raw: string | null): DraftStore {
  if (!raw) return {};
  try { const o = JSON.parse(raw) as unknown; return o && typeof o === 'object' && !Array.isArray(o) ? (o as DraftStore) : {}; } catch { return {}; }
}

// 存一份：空内容等于清掉；太大时去掉图片只留文字和引用（slim 由调用方给）；超过份数或过期的旧草稿丢掉。
export function putDraft(store: DraftStore, key: string, value: unknown, now: number, slim?: (v: unknown) => unknown): { store: DraftStore; trimmed: boolean } {
  const next: DraftStore = { ...store };
  let trimmed = false;
  if (isEmpty(value)) delete next[key];
  else {
    let v = value;
    if (JSON.stringify(v).length > DRAFT_BYTES && slim) { v = slim(v); trimmed = true; }
    if (JSON.stringify(v).length > DRAFT_BYTES) return { store, trimmed: true };
    next[key] = { at: now, v };
  }
  const fresh = Object.entries(next).filter(([, e]) => now - e.at <= DRAFT_DAYS * 86_400_000).sort((a, b) => b[1].at - a[1].at).slice(0, DRAFT_MAX);
  return { store: Object.fromEntries(fresh), trimmed };
}
export const takeDraft = (store: DraftStore, key: string, now: number): unknown => { const e = store[key]; return e && now - e.at <= DRAFT_DAYS * 86_400_000 ? e.v : undefined; };
export const dropDraft = (store: DraftStore, key: string): DraftStore => { const { [key]: _gone, ...rest } = store; return rest; };
