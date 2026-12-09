// 全工作台快照包（Workspace Bundle）纯规则：
// 覆盖 6 类核心业务资产（知识库/目录、SOP 与版本历史、账号 Skills、写作偏好与调优、非示例任务与成果、知识冲突裁决），
// 严格排除 API Key、登录会话、设备密钥与临时缓存；提供 .xiansuo.zip 编解码与幂等只增不删合并规划。
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { z } from 'zod';
import {
  BACKUP_MAX_ZIP_BYTES,
  backupItemSchema,
  contentFingerprint,
  planBackupRestore,
  planMirrorFiles,
  type BackupMaterialItem,
  type ExistingBackupRef,
} from './kb-backup';
import { cleanCategory } from './knowledge';
import { conflictSchema, type Conflict } from './knowledge-conflict';
import { stepSchema, upgradeState } from './workbench-engine';

export const WORKSPACE_BUNDLE_JSON_PATH = '.xiansuo/workspace-bundle.json';
export const WORKSPACE_BUNDLE_MAX_BYTES = Math.max(BACKUP_MAX_ZIP_BYTES, 150 * 1024 * 1024);
// 单批云同步未压缩 JSON 上限（140 KB 中文文本 gzip 后约 40–50 KB，既不触发隧道 HTTP/2 流控中断，也保证小工作台 1 批直达）。
export const DEFAULT_SYNC_CHUNK_BYTES = 140_000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export function isSyncRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname) && u.pathname === '/api/sync/oauth-callback';
  } catch {
    return false;
  }
}

// 兼容内置浏览器拦截回跳 localhost 时的兜底：从完整回跳链接或查询串提取 code 与 state（仍走完整 PKCE + state 核验）。
export function parseManualCloudSyncCallback(raw: string): { code: string; state: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('请先粘贴云端授权页复制的授权链接');
  let params: URLSearchParams;
  if (/^https?:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      throw new Error('授权链接格式不正确，请完整复制后再粘贴');
    }
    params = u.searchParams;
  } else {
    params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
  }
  const err = params.get('error');
  if (err) throw new Error('你已取消本次授权，如需连接请重新点击授权。');
  const code = (params.get('code') ?? '').trim();
  const state = (params.get('state') ?? '').trim();
  if (!code || !state) {
    throw new Error('未在粘贴内容中找到完整的授权链接参数（缺少 code 或 state）');
  }
  return { code, state };
}

export const bundlePlaybookVersionSchema = z.object({
  version: z.number().int().min(1),
  steps: z.array(stepSchema).default([]),
  change_note: z.string().max(400).default(''),
  created_at: z.string().max(64).default(''),
});

export const bundlePlaybookSchema = z.object({
  id: z.string().max(80).default(''),
  title: z.string().trim().min(1).max(160),
  purpose: z.string().max(600).default(''),
  status: z.enum(['trial', 'fixed']).default('trial'),
  current_version: z.number().int().min(1).default(1),
  versions: z.array(bundlePlaybookVersionSchema).min(1).max(50),
});

export const bundleSkillSchema = z.object({
  id: z.string().max(80).default(''),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(400).default(''),
  content: z.string().min(1).max(60_000),
  updated_at: z.string().max(64).default(''),
});

export const bundleMemorySchema = z.object({
  rule: z.string().trim().min(1).max(600),
  said: z.string().max(2000).default(''),
  rationale: z.string().max(600).default(''),
  status: z.enum(['pending', 'confirmed', 'adopted', 'dismissed']).default('pending'),
  target: z.enum(['preference', 'sop', 'knowledge', 'skill']).default('preference'),
  category: z.string().max(40).default('其他'),
  playbook_title: z.string().max(160).default(''),
  step_title: z.string().max(120).default(''),
  target_ref: z.string().max(200).default(''),
  source: z.string().max(40).default('sync'),
  evidence: z.unknown().nullable().default(null),
  updated_at: z.string().max(64).default(''),
});

export const bundleTaskSchema = z.object({
  id: z.string().max(80).default(''),
  title: z.string().trim().min(1).max(200),
  state: z.unknown(),
  project: z.string().max(80).default(''),
  priority: z.enum(['high', 'medium', 'low']).default('medium'),
  horizon: z.enum(['short', 'medium', 'long']).default('short'),
  playbook_title: z.string().max(160).default(''),
  created_at: z.string().max(64).default(''),
  updated_at: z.string().max(64).default(''),
});

export const bundleResultSchema = z.object({
  id: z.string().max(80).default(''),
  task_id: z.string().max(80).default(''),
  task_title: z.string().max(200).default(''),
  title: z.string().trim().min(1).max(200),
  kind: z.string().max(40).default('文档'),
  summary: z.string().max(600).default(''),
  content: z.string().max(120_000).default(''),
  created_at: z.string().max(64).default(''),
});

export const workspaceBundleSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().max(64),
  sourceEdition: z.enum(['local', 'cloud', 'wechat', 'unknown']).default('unknown'),
  folders: z.array(z.string().max(130)).max(300).default([]),
  materials: z.array(backupItemSchema).max(6000).default([]),
  playbooks: z.array(bundlePlaybookSchema).max(300).default([]),
  skills: z.array(bundleSkillSchema).max(200).default([]),
  memories: z.array(bundleMemorySchema).max(2000).default([]),
  tasks: z.array(bundleTaskSchema).max(2000).default([]),
  results: z.array(bundleResultSchema).max(3000).default([]),
  conflicts: z.array(conflictSchema).max(200).default([]),
});

export type WorkspaceBundle = z.infer<typeof workspaceBundleSchema>;
export type BundlePlaybook = z.infer<typeof bundlePlaybookSchema>;
export type BundleSkill = z.infer<typeof bundleSkillSchema>;
export type BundleMemory = z.infer<typeof bundleMemorySchema>;
export type BundleTask = z.infer<typeof bundleTaskSchema>;
export type BundleResult = z.infer<typeof bundleResultSchema>;

export interface ExistingWorkspaceState {
  folders: string[];
  materials: ExistingBackupRef[];
  playbooks: { id: string; title: string; stepsFingerprint: string }[];
  skills: { id: string; name: string; contentFingerprint: string }[];
  memories: { rule: string; target: string; status: string }[];
  tasks: { id: string; title: string; fingerprint: string }[];
  results: { title: string; taskTitle: string; fingerprint: string }[];
  conflicts: Conflict[];
}

export interface CategoryMergeStats {
  added: number;
  skipped: number;
  renamed: number;
}

export interface WorkspaceImportPreview {
  materials: CategoryMergeStats;
  foldersAdded: number;
  playbooks: CategoryMergeStats;
  skills: CategoryMergeStats;
  memories: CategoryMergeStats;
  tasks: CategoryMergeStats;
  results: CategoryMergeStats;
  conflicts: CategoryMergeStats;
  totalAdded: number;
  totalSkipped: number;
}

export interface PlannedWorkspaceImport {
  preview: WorkspaceImportPreview;
  foldersToAdd: string[];
  materialsToInsert: BackupMaterialItem[];
  playbooksToInsert: BundlePlaybook[];
  skillsToInsert: BundleSkill[];
  memoriesToInsert: BundleMemory[];
  tasksToInsert: BundleTask[];
  resultsToInsert: BundleResult[];
  conflictsToAdd: Conflict[];
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

export function playbookStepsFingerprint(steps: { title: string; detail?: string }[]): string {
  return contentFingerprint(steps.map((s) => `${s.title.trim()}|${(s.detail ?? '').trim()}`).join('\n'));
}

export function taskIdentityFingerprint(title: string, state: unknown): string {
  const st = upgradeState(state);
  return contentFingerprint(`${norm(title)}|${norm(st.input || title)}|${st.steps.length}`);
}

export function resultIdentityFingerprint(title: string, content: string): string {
  return contentFingerprint(`${norm(title)}|${content.trim()}`);
}

function conflictKey(c: Pick<Conflict, 'a' | 'b'>): string {
  const left = `${norm(c.a.title)}|${norm(c.a.quote)}`;
  const right = `${norm(c.b.title)}|${norm(c.b.quote)}`;
  return left <= right ? `${left}::${right}` : `${right}::${left}`;
}

function uniqueCopyTitle(base: string, existingSet: Set<string>, suffix = '（同步副本）'): string {
  let candidate = `${base.slice(0, 140)}${suffix}`;
  let idx = 2;
  while (existingSet.has(norm(candidate))) {
    candidate = `${base.slice(0, 134)}${suffix}${idx}`;
    idx += 1;
  }
  existingSet.add(norm(candidate));
  return candidate;
}

export function planWorkspaceBundleImport(
  incoming: WorkspaceBundle,
  existing: ExistingWorkspaceState,
): PlannedWorkspaceImport {
  // 1. 文件夹与知识库资料（复用成熟去重策略，同名不同内容保留两份并加标记）
  const existingFolders = new Set(existing.folders.map((f) => cleanCategory(f)).filter(Boolean));
  const foldersToAdd: string[] = [];
  for (const f of incoming.folders) {
    const clean = cleanCategory(f);
    if (clean && !existingFolders.has(clean)) {
      existingFolders.add(clean);
      foldersToAdd.push(clean);
    }
  }

  const matPlan = planBackupRestore(incoming.materials, existing.materials, 'keep_both');
  const existingTitleSet = new Set(existing.materials.map((m) => `${m.kind}:${norm(m.title)}`));
  let matRenamed = matPlan.conflicts;
  const materialsToInsert = matPlan.toInsert.map((item) => {
    const k = `${item.kind}:${norm(item.title)}`;
    if (existingTitleSet.has(k)) {
      matRenamed += 1;
      const nextTitle = `${item.title.slice(0, 108)}（同步副本）`;
      existingTitleSet.add(`${item.kind}:${norm(nextTitle)}`);
      return { ...item, title: nextTitle };
    }
    existingTitleSet.add(k);
    return item;
  });

  // 2. SOP（按标题 + 当前步骤指纹幂等去重；同名不同步骤保留同步副本，绝不覆盖云端 SOP）
  const pbTitles = new Set(existing.playbooks.map((p) => norm(p.title)));
  const pbExact = new Set(existing.playbooks.map((p) => `${norm(p.title)}::${p.stepsFingerprint}`));
  const playbooksToInsert: BundlePlaybook[] = [];
  let pbSkipped = 0;
  let pbRenamed = 0;
  for (const pb of incoming.playbooks) {
    const cur = pb.versions.find((v) => v.version === pb.current_version) ?? pb.versions[pb.versions.length - 1]!;
    const fp = playbookStepsFingerprint(cur.steps);
    const exactKey = `${norm(pb.title)}::${fp}`;
    if (pbExact.has(exactKey)) {
      pbSkipped += 1;
      continue;
    }
    let nextTitle = pb.title;
    if (pbTitles.has(norm(pb.title))) {
      nextTitle = uniqueCopyTitle(pb.title, pbTitles);
      pbRenamed += 1;
    } else {
      pbTitles.add(norm(pb.title));
    }
    pbExact.add(`${norm(nextTitle)}::${fp}`);
    playbooksToInsert.push({ ...pb, title: nextTitle });
  }

  // 3. Skills（按名称 + 正文指纹去重）
  const skillNames = new Set(existing.skills.map((s) => norm(s.name)));
  const skillExact = new Set(existing.skills.map((s) => `${norm(s.name)}::${s.contentFingerprint}`));
  const skillsToInsert: BundleSkill[] = [];
  let skillSkipped = 0;
  let skillRenamed = 0;
  for (const sk of incoming.skills) {
    const fp = contentFingerprint(sk.content);
    const exactKey = `${norm(sk.name)}::${fp}`;
    if (skillExact.has(exactKey)) {
      skillSkipped += 1;
      continue;
    }
    let nextName = sk.name;
    if (skillNames.has(norm(sk.name))) {
      nextName = uniqueCopyTitle(sk.name, skillNames);
      skillRenamed += 1;
    } else {
      skillNames.add(norm(sk.name));
    }
    skillExact.add(`${norm(nextName)}::${fp}`);
    skillsToInsert.push({ ...sk, name: nextName });
  }

  // 4. 写作偏好与调优意见（按 rule + target 幂等去重）
  const memKeys = new Set(existing.memories.map((m) => `${m.target}::${norm(m.rule)}`));
  const memoriesToInsert: BundleMemory[] = [];
  let memSkipped = 0;
  for (const m of incoming.memories) {
    const k = `${m.target}::${norm(m.rule)}`;
    if (memKeys.has(k)) {
      memSkipped += 1;
      continue;
    }
    memKeys.add(k);
    memoriesToInsert.push(m);
  }

  // 5. 任务清单（非示例，按标题+输入+步骤数指纹幂等去重）
  const taskFps = new Set(existing.tasks.map((t) => t.fingerprint));
  const tasksToInsert: BundleTask[] = [];
  let taskSkipped = 0;
  for (const t of incoming.tasks) {
    const fp = taskIdentityFingerprint(t.title, t.state);
    if (taskFps.has(fp)) {
      taskSkipped += 1;
      continue;
    }
    taskFps.add(fp);
    tasksToInsert.push(t);
  }

  // 6. 成果记录（按标题+正文指纹幂等去重）
  const resultFps = new Set(existing.results.map((r) => r.fingerprint));
  const resultsToInsert: BundleResult[] = [];
  let resultSkipped = 0;
  for (const r of incoming.results) {
    const fp = resultIdentityFingerprint(r.title, r.content);
    if (resultFps.has(fp)) {
      resultSkipped += 1;
      continue;
    }
    resultFps.add(fp);
    resultsToInsert.push(r);
  }

  // 7. 知识冲突裁决（按双边标题与引文去重）
  const conflictKeys = new Set(existing.conflicts.map(conflictKey));
  const conflictsToAdd: Conflict[] = [];
  let conflictSkipped = 0;
  for (const c of incoming.conflicts) {
    const k = conflictKey(c);
    if (conflictKeys.has(k)) {
      conflictSkipped += 1;
      continue;
    }
    conflictKeys.add(k);
    conflictsToAdd.push(c);
  }

  const preview: WorkspaceImportPreview = {
    materials: { added: materialsToInsert.length, skipped: matPlan.skipped, renamed: matRenamed },
    foldersAdded: foldersToAdd.length,
    playbooks: { added: playbooksToInsert.length, skipped: pbSkipped, renamed: pbRenamed },
    skills: { added: skillsToInsert.length, skipped: skillSkipped, renamed: skillRenamed },
    memories: { added: memoriesToInsert.length, skipped: memSkipped, renamed: 0 },
    tasks: { added: tasksToInsert.length, skipped: taskSkipped, renamed: 0 },
    results: { added: resultsToInsert.length, skipped: resultSkipped, renamed: 0 },
    conflicts: { added: conflictsToAdd.length, skipped: conflictSkipped, renamed: 0 },
    totalAdded:
      materialsToInsert.length
      + playbooksToInsert.length
      + skillsToInsert.length
      + memoriesToInsert.length
      + tasksToInsert.length
      + resultsToInsert.length
      + conflictsToAdd.length,
    totalSkipped:
      matPlan.skipped
      + pbSkipped
      + skillSkipped
      + memSkipped
      + taskSkipped
      + resultSkipped
      + conflictSkipped,
  };

  return {
    preview,
    foldersToAdd,
    materialsToInsert,
    playbooksToInsert,
    skillsToInsert,
    memoriesToInsert,
    tasksToInsert,
    resultsToInsert,
    conflictsToAdd,
  };
}

export function buildWorkspaceBundleZip(bundle: WorkspaceBundle): Uint8Array {
  const valid = workspaceBundleSchema.parse(bundle);
  const files: Record<string, Uint8Array> = {
    [WORKSPACE_BUNDLE_JSON_PATH]: strToU8(JSON.stringify(valid, null, 2)),
  };
  // 顺带放一份人类可读的 knowledge/ Markdown 镜像，方便直接解压浏览
  const planned = planMirrorFiles(valid.materials, valid.folders, valid.exportedAt);
  for (const f of planned.files) {
    files[`knowledge/${f.relPath}`] = strToU8(f.content);
  }
  return zipSync(files, { level: 6 });
}

export function parseWorkspaceBundleZip(zipBytes: Uint8Array): WorkspaceBundle {
  if (!zipBytes.byteLength) throw new Error('压缩包为空');
  if (zipBytes.byteLength > WORKSPACE_BUNDLE_MAX_BYTES) {
    throw new Error('压缩包超过 150 MB 上限');
  }
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zipBytes);
  } catch {
    throw new Error('无法解压该文件，请确认选择的是有效的 .xiansuo.zip 整库包');
  }
  const raw = entries[WORKSPACE_BUNDLE_JSON_PATH];
  if (!raw) {
    throw new Error('压缩包内缺少 .xiansuo/workspace-bundle.json（如需导入旧版纯知识库 ZIP，请去「知识库」板块导入）');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(raw));
  } catch {
    throw new Error('整库包索引 JSON 损坏，无法导入');
  }
  return workspaceBundleSchema.parse(parsed);
}

function emptyBundleChunk(base: WorkspaceBundle): WorkspaceBundle {
  return {
    version: base.version,
    exportedAt: base.exportedAt,
    sourceEdition: base.sourceEdition,
    folders: [],
    materials: [],
    playbooks: [],
    skills: [],
    memories: [],
    tasks: [],
    results: [],
    conflicts: [],
  };
}

// 按依赖顺序（目录/冲突 -> SOP -> Skill -> 资料 -> 偏好 -> 任务 -> 成果）将整库切分为多个安全小批次，
// 避免单次 HTTP 请求过大在 Cloudflare Tunnel 等中转链路上被中断；小工作台保持 1 批直达。
export function splitWorkspaceBundleIntoChunks(
  bundle: WorkspaceBundle,
  maxChunkBytes = DEFAULT_SYNC_CHUNK_BYTES,
): WorkspaceBundle[] {
  const budget = Math.max(4096, Math.floor(maxChunkBytes));
  if (strToU8(JSON.stringify(bundle)).byteLength <= budget) return [bundle];

  const baseBytes = strToU8(JSON.stringify(emptyBundleChunk(bundle))).byteLength;
  const chunks: WorkspaceBundle[] = [];
  let current = emptyBundleChunk(bundle);
  let currentBytes = baseBytes;
  let currentCount = 0;

  const flush = () => {
    if (currentCount > 0) {
      chunks.push(current);
      current = emptyBundleChunk(bundle);
      currentBytes = baseBytes;
      currentCount = 0;
    }
  };

  const appendItems = <K extends 'folders' | 'conflicts' | 'playbooks' | 'skills' | 'materials' | 'memories' | 'tasks' | 'results'>(
    key: K,
    items: WorkspaceBundle[K],
  ) => {
    for (const item of items) {
      const itemBytes = strToU8(JSON.stringify(item)).byteLength + 1;
      if (currentCount > 0 && currentBytes + itemBytes > budget) {
        flush();
      }
      (current[key] as unknown[]).push(item);
      currentBytes += itemBytes;
      currentCount += 1;
    }
  };

  appendItems('folders', bundle.folders);
  appendItems('conflicts', bundle.conflicts);
  appendItems('playbooks', bundle.playbooks);
  appendItems('skills', bundle.skills);
  appendItems('materials', bundle.materials);
  appendItems('memories', bundle.memories);
  appendItems('tasks', bundle.tasks);
  appendItems('results', bundle.results);
  flush();

  return chunks.length ? chunks : [emptyBundleChunk(bundle)];
}

export function mergeWorkspaceImportPreviews(list: WorkspaceImportPreview[]): WorkspaceImportPreview {
  const zero = (): CategoryMergeStats => ({ added: 0, skipped: 0, renamed: 0 });
  const out: WorkspaceImportPreview = {
    materials: zero(),
    foldersAdded: 0,
    playbooks: zero(),
    skills: zero(),
    memories: zero(),
    tasks: zero(),
    results: zero(),
    conflicts: zero(),
    totalAdded: 0,
    totalSkipped: 0,
  };
  for (const p of list) {
    for (const k of ['materials', 'playbooks', 'skills', 'memories', 'tasks', 'results', 'conflicts'] as const) {
      out[k].added += p[k].added;
      out[k].skipped += p[k].skipped;
      out[k].renamed += p[k].renamed;
    }
    out.foldersAdded += p.foldersAdded;
    out.totalAdded += p.totalAdded;
    out.totalSkipped += p.totalSkipped;
  }
  return out;
}
