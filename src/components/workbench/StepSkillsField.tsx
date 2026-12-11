import { QueryClientContext, useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { CloudUpload, FolderGit2, Loader2, X } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { notifyLocalWorkspaceWrite } from '@/hooks/use-cloud-auto-sync';
import { useAuth } from '@/lib/auth-context';
import { skillRefKey, type SkillRef } from '@/lib/skills';
import {
  addSkillDirFn,
  getSavedSkillsFn,
  importLocalSkillFn,
  listLocalSkillsFn,
  type LocalSkillSummary,
  type SavedSkill,
} from '@/lib/skills.functions';
import { WORKSPACE_SYNC_CHANNEL } from '@/lib/workspace-sync';

export type { LocalSkillSummary };
export type SkillRecord = Pick<SavedSkill, 'id' | 'name'> & { description?: string | undefined };

export interface StepSkillsFieldProps {
  /** 已选中的 Skill key 列表（`saved::<id>` 或 `<dir>::<name>`），严格保持选择顺序 */
  value: string[];
  onChange: (skills: string[]) => void;
  /** 可选：同步回传已解析的 SkillRef[]，便于直接写回 WorkflowStep.skills */
  onRefsChange?: (refs: SkillRef[]) => void;
  /** 可选：当前步骤原有的 SkillRef[]，用于还原未加载或已缺失 Skill 的名称 */
  selectedRefs?: readonly SkillRef[];
  /** 可选：显式传入已扫描本机 Skill（省略时在本机版自动拉取 listLocalSkillsFn） */
  localSkills?: LocalSkillSummary[];
  /** 可选：显式传入云端/账号已保存 Skill（省略时自动拉取 getSavedSkillsFn） */
  installedSkills?: SkillRecord[];
  /** 绑定或导入本机 Skill 时通知上层触发云同步提示 */
  onCloudSyncNeeded?: () => void;
  ariaLabel?: string;
  label?: string;
  emptyHint?: string;
  selectPlaceholder?: string;
  compact?: boolean;
  maxSkills?: number;
  disabled?: boolean;
  readOnly?: boolean;
  testId?: string;
}

interface SkillOption {
  key: string;
  ref: SkillRef;
  label: string;
  name: string;
  source: 'saved' | 'local';
  registered?: boolean;
}

const LOCAL_TAB_ID = `skills-field-${Math.random().toString(36).slice(2, 10)}`;

export function notifySkillPeers(): void {
  notifyLocalWorkspaceWrite();
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
    ch.postMessage({ type: 'changed', tabId: LOCAL_TAB_ID, at: Date.now() });
    ch.close();
  } catch {
    // ignore BroadcastChannel failures
  }
}

function dedupeOrderedKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of keys) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function parseKeyFallbackRef(key: string, refMap: ReadonlyMap<string, SkillRef>): SkillRef | null {
  const existing = refMap.get(key);
  if (existing) return existing;
  if (key.startsWith('saved::')) {
    const id = key.slice('saved::'.length);
    return id ? { id, name: id } : null;
  }
  const sep = key.lastIndexOf('::');
  if (sep > 0) {
    const dir = key.slice(0, sep);
    const name = key.slice(sep + 2);
    if (dir && name) return { dir, name };
  }
  return null;
}

function labelFromKey(key: string, refMap: ReadonlyMap<string, SkillRef>): string {
  const ref = refMap.get(key);
  if (ref?.name) return ref.name;
  if (key.startsWith('saved::')) return key.slice('saved::'.length);
  const sep = key.lastIndexOf('::');
  return sep > 0 ? key.slice(sep + 2) : key;
}

export function StepSkillsField(props: StepSkillsFieldProps) {
  const hasQueryClient = Boolean(useContext(QueryClientContext));
  const needsFetch = props.installedSkills === undefined || props.localSkills === undefined;
  if (hasQueryClient && needsFetch) {
    return <StepSkillsFieldConnected {...props} />;
  }
  return <StepSkillsFieldInner {...props} />;
}

function StepSkillsFieldConnected(props: StepSkillsFieldProps) {
  const { mode, user } = useAuth();
  const qc = useQueryClient();
  const fetchSaved = useServerFn(getSavedSkillsFn);
  const fetchLocal = useServerFn(listLocalSkillsFn);
  const addDir = useServerFn(addSkillDirFn);
  const importLocal = useServerFn(importLocalSkillFn);

  const savedQ = useQuery<SavedSkill[]>({
    queryKey: ['saved-skills'],
    queryFn: () => fetchSaved(),
    enabled: props.installedSkills === undefined && Boolean(user),
    staleTime: 30_000,
  });

  const localQ = useQuery<{ available: boolean; skills: LocalSkillSummary[] }>({
    queryKey: ['local-skills-catalog'],
    queryFn: () => fetchLocal(),
    enabled: props.localSkills === undefined && mode === 'local' && Boolean(user),
    staleTime: 30_000,
  });

  const ensureDirRegistered = async (dir: string) => {
    if (mode !== 'local' || !user) return;
    try {
      await addDir({ data: { dir } });
      void qc.invalidateQueries({ queryKey: ['local-skills'] });
      void qc.invalidateQueries({ queryKey: ['local-skills-catalog'] });
    } catch {
      // best-effort: keep local skill selection even if folder limit reached
    }
  };

  const handleImportLocal = async (dir: string, name: string): Promise<SkillRecord | null> => {
    if (mode !== 'local' || !user) return null;
    try {
      const saved = await importLocal({ data: { dir, name } });
      await qc.invalidateQueries({ queryKey: ['saved-skills'] });
      toast.success(`已将本机 Skill「${saved.name}」同步保存到账号`);
      return { id: saved.id, name: saved.name };
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导入本机 Skill 失败');
      return null;
    }
  };

  return (
    <StepSkillsFieldInner
      {...props}
      installedSkills={props.installedSkills ?? savedQ.data ?? []}
      localSkills={props.localSkills ?? localQ.data?.skills ?? []}
      canImportLocal={mode === 'local' && Boolean(user)}
      onRegisterDir={ensureDirRegistered}
      onImportLocal={handleImportLocal}
    />
  );
}

interface InternalHooks {
  canImportLocal?: boolean;
  onRegisterDir?: (dir: string) => Promise<void>;
  onImportLocal?: (dir: string, name: string) => Promise<SkillRecord | null>;
}

function StepSkillsFieldInner({
  value,
  onChange,
  onRefsChange,
  selectedRefs = [],
  localSkills = [],
  installedSkills = [],
  onCloudSyncNeeded,
  ariaLabel = '选择要引用的 Skill',
  label,
  emptyHint = '还没有 Skill，先到左侧「Skill」板块添加。',
  selectPlaceholder,
  compact = false,
  maxSkills = 6,
  disabled = false,
  readOnly = false,
  testId,
  canImportLocal = false,
  onRegisterDir,
  onImportLocal,
}: StepSkillsFieldProps & InternalHooks) {
  const [importingKey, setImportingKey] = useState<string | null>(null);

  const selectedRefMap = useMemo(() => {
    const map = new Map<string, SkillRef>();
    for (const r of selectedRefs) {
      const k = skillRefKey(r);
      if (k) map.set(k, r);
    }
    return map;
  }, [selectedRefs]);

  const options = useMemo<SkillOption[]>(() => {
    const out: SkillOption[] = [];
    const seen = new Set<string>();
    for (const sk of installedSkills) {
      const ref: SkillRef = { id: sk.id, name: sk.name };
      const key = skillRefKey(ref);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, ref, label: sk.name, name: sk.name, source: 'saved' });
    }
    for (const loc of localSkills) {
      const ref: SkillRef = { dir: loc.dir, name: loc.name };
      const key = skillRefKey(ref);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const display = loc.title || loc.name;
      out.push({
        key,
        ref,
        label: `${display}（电脑文件夹）`,
        name: display,
        source: 'local',
        registered: loc.registered ?? true,
      });
    }
    return out;
  }, [installedSkills, localSkills]);

  const optionByKey = useMemo(() => new Map(options.map((o) => [o.key, o])), [options]);
  const orderedKeys = useMemo(() => dedupeOrderedKeys(value).slice(0, maxSkills), [value, maxSkills]);

  const resolveRefs = (keys: readonly string[]): SkillRef[] =>
    keys
      .map((k) => optionByKey.get(k)?.ref ?? parseKeyFallbackRef(k, selectedRefMap))
      .filter((r): r is SkillRef => Boolean(r));

  const commitKeys = (nextKeys: string[], opts: { isLocalChange?: boolean } = {}) => {
    const clean = dedupeOrderedKeys(nextKeys).slice(0, maxSkills);
    onChange(clean);
    onRefsChange?.(resolveRefs(clean));
    if (opts.isLocalChange) {
      notifySkillPeers();
      onCloudSyncNeeded?.();
    }
  };

  const handleAdd = (key: string) => {
    if (!key || disabled || readOnly || orderedKeys.includes(key) || orderedKeys.length >= maxSkills) return;
    const opt = optionByKey.get(key);
    if (opt?.source === 'local') {
      if (opt.registered === false && 'dir' in opt.ref && onRegisterDir) {
        void onRegisterDir(opt.ref.dir);
      }
      commitKeys([...orderedKeys, key], { isLocalChange: true });
      return;
    }
    commitKeys([...orderedKeys, key], { isLocalChange: false });
  };

  const handleRemove = (key: string) => {
    if (disabled || readOnly) return;
    const opt = optionByKey.get(key);
    const isLocal = opt?.source === 'local' || (!key.startsWith('saved::') && key.includes('::'));
    commitKeys(
      orderedKeys.filter((k) => k !== key),
      { isLocalChange: isLocal },
    );
  };

  const handleImport = async (key: string, dir: string, name: string) => {
    if (!onImportLocal || importingKey || disabled || readOnly) return;
    setImportingKey(key);
    try {
      const saved = await onImportLocal(dir, name);
      if (!saved) return;
      const savedKey = skillRefKey({ id: saved.id, name: saved.name });
      const nextKeys = orderedKeys.map((k) => (k === key ? savedKey : k));
      const clean = dedupeOrderedKeys(nextKeys).slice(0, maxSkills);
      onChange(clean);
      const nextRefs = clean
        .map((k) => (k === savedKey ? { id: saved.id, name: saved.name } : (optionByKey.get(k)?.ref ?? parseKeyFallbackRef(k, selectedRefMap))))
        .filter((r): r is SkillRef => Boolean(r));
      onRefsChange?.(nextRefs);
      notifySkillPeers();
      onCloudSyncNeeded?.();
    } finally {
      setImportingKey(null);
    }
  };

  const availableOptions = options.filter((o) => !orderedKeys.includes(o.key));
  const placeholder =
    selectPlaceholder ??
    (orderedKeys.length
      ? compact
        ? '+ 再叠加一个 Skill'
        : '+ 再添加一个 Skill'
      : compact
        ? '+ 挂载 Skill（可多选）'
        : '+ 选择要引用的 Skill（可多个）');

  return (
    <div className={compact ? 'space-y-1.5 text-xs' : 'space-y-1.5 text-xs text-muted-foreground'} data-testid={testId}>
      {label && <span className="block font-medium text-foreground">{label}</span>}
      {orderedKeys.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {orderedKeys.map((k) => {
            const opt = optionByKey.get(k);
            const fallbackRef = selectedRefMap.get(k) ?? parseKeyFallbackRef(k, selectedRefMap);
            const isLocal = opt ? opt.source === 'local' : !k.startsWith('saved::');
            const missing = options.length > 0 && !opt;
            const displayName = opt?.name ?? labelFromKey(k, selectedRefMap);
            const canImport = isLocal && canImportLocal && Boolean(onImportLocal) && fallbackRef && 'dir' in fallbackRef && !readOnly && !disabled;
            return (
              <span
                key={k}
                data-testid="step-skill-chip"
                className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5 text-xs text-foreground"
              >
                {isLocal && <FolderGit2 className="size-3 shrink-0 text-primary/80" aria-hidden />}
                <span>
                  {displayName}
                  {isLocal ? '（本机）' : ''}
                  {missing ? '（现在找不到）' : ''}
                </span>
                {canImport && 'dir' in fallbackRef && (
                  <button
                    type="button"
                    disabled={importingKey === k}
                    onClick={() => void handleImport(k, fallbackRef.dir, fallbackRef.name)}
                    title="导入到账号 Skill 库（支持跨设备与云同步）"
                    className="inline-flex items-center gap-0.5 rounded bg-card px-1.5 py-0.2 text-[10px] font-medium text-primary hover:bg-primary-soft"
                  >
                    {importingKey === k ? <Loader2 className="size-2.5 animate-spin" /> : <CloudUpload className="size-2.5" />}
                    <span>同步账号</span>
                  </button>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => handleRemove(k)}
                    aria-label={`移除 Skill ${displayName}`}
                    className="text-muted-foreground hover:text-destructive disabled:opacity-40"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}
      {!readOnly && orderedKeys.length < maxSkills && (
        <select
          aria-label={ariaLabel}
          value=""
          disabled={disabled}
          onChange={(e) => {
            if (e.target.value) handleAdd(e.target.value);
          }}
          className={
            compact
              ? 'h-7 max-w-64 rounded-md border border-input bg-background px-2 text-xs text-foreground disabled:opacity-50'
              : 'block h-8 w-full max-w-sm rounded-md border border-input bg-card px-2 text-xs text-foreground disabled:opacity-50'
          }
        >
          <option value="">{placeholder}</option>
          {availableOptions.map((o) => (
            <option key={o.key} value={o.key}>
              {o.label}
            </option>
          ))}
        </select>
      )}
      {!readOnly && !options.length && !compact && emptyHint && (
        <span className="block text-[11px]">{emptyHint}</span>
      )}
    </div>
  );
}
