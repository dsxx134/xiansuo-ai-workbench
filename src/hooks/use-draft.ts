import { useCallback, useEffect, useRef, useState } from 'react';
import { DRAFT_KEY, dropDraft, parseDrafts, putDraft, takeDraft } from '@/lib/drafts';

const read = () => { try { return parseDrafts(window.localStorage.getItem(DRAFT_KEY)); } catch { return {}; } };
const write = (s: ReturnType<typeof read>) => { try { window.localStorage.setItem(DRAFT_KEY, JSON.stringify(s)); } catch { /* 存不下就只留在页面里 */ } };
// 图片占地方：存不下时去掉图片，文字和引用照留。
const slim = (v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, /im(a)?g/i.test(k) ? (Array.isArray(x) ? [] : {}) : x])) : v);

// 一张卡的草稿：先用默认值渲染，挂载后读回上次没提交的内容；每次改动都写回；clear 在提交成功后调用。
export function useDraft<T extends object>(key: string, initial: T): [T, (patch: Partial<T>) => void, () => void] {
  const [value, setValue] = useState<T>(initial);
  const init = useRef(initial); const cur = useRef<T>(initial);
  useEffect(() => {
    const saved = takeDraft(read(), key, Date.now());
    const next = saved && typeof saved === 'object' ? { ...init.current, ...(saved as Partial<T>) } : init.current;
    cur.current = next; setValue(next);
  }, [key]);
  const set = useCallback((patch: Partial<T>) => {
    const next = { ...cur.current, ...patch };
    cur.current = next; setValue(next);
    write(putDraft(read(), key, next, Date.now(), slim).store);
  }, [key]);
  const clear = useCallback(() => { cur.current = init.current; setValue(init.current); write(dropDraft(read(), key)); }, [key]);
  return [value, set, clear];
}
