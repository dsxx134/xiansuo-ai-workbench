// 知识库查重的纯规则：找出内容一样或大部分一样的文件，并给出“建议留哪份”和理由。
// 只提建议；真正移走哪一份，要机主自己点了才算。
export interface DupDoc { id: string; title: string; content: string; category: string; path: string; createdAt: string; updatedAt: string }
export interface DupGroup { kind: 'same' | 'similar'; ids: string[]; keepId: string; reason: string }

const MIN_CHARS = 20; // 太短的内容（比如只有一句话）不算重复
const MIN_LINES = 4; // 至少有这么多句对得上，才谈“大部分一样”
const SIMILAR = 0.8; // 较短那份有八成的句子出现在另一份里
const COMMON = 30; // 一句话在这么多份文件里都有，就当它是套话，不拿来比

export const normalizeText = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const sentences = (s: string) => new Set(s.split(/[\n。！？!?；;]+/).map(normalizeText).filter((x) => x.length >= 8));
export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// 建议留哪份：内容一样时留已经分好类的、连着本地文件夹的、先存进来的那份（别的事可能已经引用它）；
// 内容只是相近时留更完整的那份，一样长再看分类和新旧。
export function pickKeep(docs: DupDoc[], kind: DupGroup['kind']): { keepId: string; reason: string } {
  const len = (d: DupDoc) => normalizeText(d.content).length;
  const longest = Math.max(...docs.map(len));
  const rules: { reason: string; score: (d: DupDoc) => number }[] = [
    ...(kind === 'similar' ? [{ reason: '这份内容更完整', score: (d: DupDoc) => (len(d) >= longest * 0.95 ? 1 : 0) }] : []),
    { reason: '这份已经分好类了', score: (d) => (d.category.trim() ? 1 : 0) },
    { reason: '这份连着你电脑上的文件夹', score: (d) => (d.path.trim() ? 1 : 0) },
    kind === 'similar'
      ? { reason: '这份是最近更新的', score: (d) => Date.parse(d.updatedAt) || 0 }
      : { reason: '内容一样，留先存进来的这份', score: (d) => -(Date.parse(d.createdAt) || 0) },
  ];
  let pool = docs; let reason = '';
  for (const r of rules) {
    const best = Math.max(...pool.map(r.score));
    const next = pool.filter((d) => r.score(d) === best);
    if (next.length < pool.length && !reason) reason = r.reason;
    pool = next;
    if (pool.length === 1) break;
  }
  const keep = [...pool].sort((a, b) => a.id.localeCompare(b.id))[0] ?? docs[0];
  return { keepId: keep?.id ?? '', reason: reason || '内容一样，留哪份都可以' };
}

// okPairs：机主说过“这两份都留着”的组合，不再提。
export function findDuplicates(docs: DupDoc[], okPairs: Iterable<string> = []): DupGroup[] {
  const ok = new Set(okPairs);
  const norm = docs.map((d) => normalizeText(d.content));
  const parent = docs.map((_, i) => i);
  const find = (i: number): number => { let r = i; while (parent[r] !== r) r = parent[r] ?? r; parent[i] = r; return r; };
  const join = (a: number, b: number) => { const da = docs[a]; const db = docs[b]; if (!da || !db || ok.has(pairKey(da.id, db.id))) return; parent[find(a)] = find(b); };

  // 一模一样
  const byText = new Map<string, number>();
  norm.forEach((t, i) => { if (t.length < MIN_CHARS) return; const first = byText.get(t); if (first === undefined) byText.set(t, i); else join(i, first); });

  // 大部分一样：按句子建索引，只比真的有句子对上的文件
  const sets = docs.map((d) => sentences(d.content));
  const where = new Map<string, number[]>();
  sets.forEach((set, i) => { for (const s of set) { const list = where.get(s); if (list) list.push(i); else where.set(s, [i]); } });
  const shared = new Map<string, number>();
  for (const list of where.values()) {
    if (list.length < 2 || list.length > COMMON) continue;
    for (let x = 0; x < list.length; x += 1) for (let y = x + 1; y < list.length; y += 1) { const k = `${list[x]}:${list[y]}`; shared.set(k, (shared.get(k) ?? 0) + 1); }
  }
  for (const [k, n] of shared) {
    const [a, b] = k.split(':').map(Number) as [number, number];
    const small = Math.min(sets[a]?.size ?? 0, sets[b]?.size ?? 0);
    if (small >= MIN_LINES && n / small >= SIMILAR) join(a, b);
  }

  const groups = new Map<number, number[]>();
  docs.forEach((_, i) => { const r = find(i); const g = groups.get(r); if (g) g.push(i); else groups.set(r, [i]); });
  const out: DupGroup[] = [];
  for (const idx of groups.values()) {
    if (idx.length < 2) continue;
    const members = idx.map((i) => docs[i]).filter((d): d is DupDoc => !!d);
    const kind: DupGroup['kind'] = idx.every((i) => norm[i] === norm[idx[0] ?? 0]) ? 'same' : 'similar';
    out.push({ kind, ids: members.map((d) => d.id), ...pickKeep(members, kind) });
  }
  return out;
}
