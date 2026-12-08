// 知识库的纯规则：多层分类、与本地工作区的索引文件互相对应。不依赖浏览器或服务端。
export const INDEX_DIR = '.xiansuo';
export const INDEX_NAME = 'knowledge-index.json';
export const UNSORTED = '未分类';
export const MAX_FILES = 5000;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 500 * 1024 * 1024;
export const MAX_CHARS = 40000;
// 预置的一级分类：资料先往这里归；不够用时和 AI 对话补充新的一级分类。
export const PRESET_CATEGORIES = ['我的业务', '客户资料', '内容素材', '成交话术', '案例', '流程方法'] as const;

export const isTextFile = (name: string) => /\.(md|markdown|txt|csv|json)$/i.test(name);
export const isHtmlFile = (name: string) => /\.(html?)$/i.test(name);
export const isOfficeFile = (name: string) => /\.(pdf|docx|pptx|xlsx)$/i.test(name);
export const isImageFileName = (name: string) => /\.(png|jpe?g|webp|gif)$/i.test(name);
export const isLegacyOfficeFile = (name: string) => /\.(doc|ppt|xls)$/i.test(name);
export const isZipReadable = (name: string) => isTextFile(name) || isHtmlFile(name) || isOfficeFile(name);
export const isReadable = (name: string) => isZipReadable(name) || isImageFileName(name);

export const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif';
export const KNOWLEDGE_ACCEPT = '.md,.markdown,.txt,.csv,.json,.html,.htm,.pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.webp,text/*,image/png,image/jpeg,image/webp';
export const LEGACY_OFFICE_HINT = '暂不支持旧版 2003 格式（.doc / .ppt / .xls），请先用办公软件「另存为」.docx / .pptx / .xlsx 或 .pdf 后再上传';
// 分类写成“一级/二级/三级”，最多四层。
export const cleanCategory = (c: string) => c.split(/[/／>]/).map((x) => x.trim().slice(0, 30)).filter(Boolean).slice(0, 4).join('/');

export interface TreeNode<T> { name: string; path: string; count: number; items: T[]; children: TreeNode<T>[] }
export function buildTree<T>(items: T[], categoryOf: (item: T) => string): TreeNode<T> {
  const root: TreeNode<T> = { name: '', path: '', count: 0, items: [], children: [] };
  for (const item of items) {
    const parts = (cleanCategory(categoryOf(item)) || UNSORTED).split('/');
    let node = root; node.count += 1;
    parts.forEach((name, i) => {
      let child = node.children.find((c) => c.name === name);
      if (!child) { child = { name, path: parts.slice(0, i + 1).join('/'), count: 0, items: [], children: [] }; node.children.push(child); }
      child.count += 1; node = child;
    });
    node.items.push(item);
  }
  const sort = (n: TreeNode<T>) => { n.children.sort((a, b) => (a.name === UNSORTED ? 1 : b.name === UNSORTED ? -1 : a.name.localeCompare(b.name, 'zh'))); n.children.forEach(sort); };
  sort(root);
  return root;
}
// 一级分类按预置顺序排在前面（没有内容也显示），自己加的其次，未分类最后。
// 把手动加的空分类补进树里（已经有的不重复加）。
export function withFolders<T>(root: TreeNode<T>, folders: string[]): TreeNode<T> {
  const out: TreeNode<T> = structuredClone(root);
  for (const f of folders) {
    const parts = cleanCategory(f).split('/').filter(Boolean);
    let node = out;
    parts.forEach((name, i) => {
      let child = node.children.find((c) => c.name === name);
      if (!child) { child = { name, path: parts.slice(0, i + 1).join('/'), count: 0, items: [], children: [] }; node.children.push(child); }
      node = child;
    });
  }
  return out;
}
// 知识库里现有的全部位置：预置分类、手动加的、已经放了资料的（含它们的上级）。
export function knownPaths(categories: string[], folders: string[]): string[] {
  const all = new Set<string>(PRESET_CATEGORIES);
  for (const c of [...categories, ...folders]) { const parts = cleanCategory(c).split('/').filter(Boolean); parts.forEach((_, i) => all.add(parts.slice(0, i + 1).join('/'))); }
  return [...all].sort((a, b) => a.localeCompare(b, 'zh'));
}
export function withPresets<T>(root: TreeNode<T>): TreeNode<T> {
  const presets: string[] = [...PRESET_CATEGORIES];
  const rank = (name: string) => (name === UNSORTED ? 1000 : presets.includes(name) ? presets.indexOf(name) : 500);
  const children = [...root.children, ...presets.filter((p) => !root.children.some((c) => c.name === p)).map((p) => ({ name: p, path: p, count: 0, items: [] as T[], children: [] as TreeNode<T>[] }))];
  return { ...root, children: children.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, 'zh')) };
}

export interface KnowledgeIndex { version: 1; updatedAt: string; structure: string[]; files: Record<string, { category: string; title: string }> }
export function makeIndex(files: { path: string; category: string; title: string }[], now: string): KnowledgeIndex {
  const mapped = files.filter((f) => f.path);
  return {
    version: 1, updatedAt: now,
    structure: [...new Set(mapped.map((f) => cleanCategory(f.category) || UNSORTED))].sort((a, b) => a.localeCompare(b, 'zh')),
    files: Object.fromEntries(mapped.map((f) => [f.path, { category: cleanCategory(f.category) || UNSORTED, title: f.title }])),
  };
}
// 读取本地索引：返回 “文件路径 → 分类”。索引损坏或格式不对时当作没有索引，不报错。
export function readIndex(text: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || !('files' in raw) || !raw.files || typeof raw.files !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [path, v] of Object.entries(raw.files as Record<string, unknown>)) {
      const c = v && typeof v === 'object' && 'category' in v && typeof v.category === 'string' ? cleanCategory(v.category) : '';
      if (c) out[path] = c;
    }
    return out;
  } catch { return {}; }
}

// 再连接一个本地文件夹时，先看它和已连接的文件夹是什么关系，避免同一份文件被收两次。
// 浏览器只给文件夹名字和里面的相对路径，所以用“路径能不能对上”来判断：
// inside = 它是某个已连接文件夹里面的子文件夹（已经包含，不再收）；parent = 它是某个已连接文件夹的上一级（把那一个并进来）。
export type FolderRelation = { kind: 'new' } | { kind: 'same'; root: string } | { kind: 'inside'; root: string } | { kind: 'parent'; root: string; prefix: string };
export function relateFolder(name: string, paths: string[], roots: { root: string; paths: string[] }[]): FolderRelation {
  if (roots.some((r) => r.root === name && paths.some((p) => r.paths.includes(p)))) return { kind: 'same', root: name };
  if (!paths.length) return { kind: 'new' };
  for (const r of roots) {
    if (!r.paths.length) continue;
    const have = new Set(r.paths);
    // 已连接的文件夹里有 “……/这个名字/相对路径”，而且每一份都对得上
    const first = r.paths.find((q) => q.endsWith(`/${paths[0]}`) && (q.slice(0, -paths[0]!.length - 1) === name || q.slice(0, -paths[0]!.length - 1).endsWith(`/${name}`)));
    if (first) { const prefix = first.slice(0, -paths[0]!.length); if (paths.every((p) => have.has(prefix + p))) return { kind: 'inside', root: r.root }; }
    const mine = new Set(paths);
    const hit = paths.find((p) => p.endsWith(`/${r.paths[0]}`) && (p.slice(0, -r.paths[0]!.length - 1) === r.root || p.slice(0, -r.paths[0]!.length - 1).endsWith(`/${r.root}`)));
    if (hit) { const prefix = hit.slice(0, -r.paths[0]!.length); if (r.paths.every((q) => mine.has(prefix + q))) return { kind: 'parent', root: r.root, prefix }; }
  }
  return { kind: 'new' };
}
