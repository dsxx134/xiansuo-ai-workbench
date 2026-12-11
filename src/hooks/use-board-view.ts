// 业务 SOP、Skill 与任务清单共用的视图偏好、分组、排序与筛选状态机。
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { BoardViewPrefConfig, BoardViewRuleBase } from '@/lib/board-filters';

export interface UseBoardViewOptions<
  TFilter extends object,
  TMode extends string,
  TRule extends BoardViewRuleBase<any, any, TFilter>,
  TPref,
> {
  savedPref: TPref | null | undefined;
  onSavePref: (nextPref: TPref | null) => Promise<boolean>;
  controlledMode?: TMode | undefined;
  initialFilter?: TFilter | undefined;
  suppressSavedFilterHydration?: boolean | undefined;
  buildRule?: ((baseRule: TRule, mode: TMode) => TRule) | undefined;
  normalizeSavedRule?: ((saved: TRule, mode: TMode) => TRule) | undefined;
  onSaved?: ((mode: TMode) => void) | undefined;
  onReset?: ((mode: TMode) => void) | undefined;
}

export interface UseBoardViewResult<
  TFilter extends object,
  TMode extends string,
  TRule extends BoardViewRuleBase<any, any, TFilter>,
> {
  mode: TMode;
  switchMode: (nextMode: TMode) => void;
  groupDims: TRule['by'];
  setGroupDims: Dispatch<SetStateAction<TRule['by']>>;
  groupDesc: TRule['desc'];
  setGroupDesc: Dispatch<SetStateAction<TRule['desc']>>;
  sortKey: TRule['sortKey'];
  setSortKey: Dispatch<SetStateAction<TRule['sortKey']>>;
  sortDesc: boolean;
  setSortDesc: Dispatch<SetStateAction<boolean>>;
  filter: TFilter;
  setFilter: Dispatch<SetStateAction<TFilter>>;
  resetFilter: () => void;
  showFilters: boolean;
  setShowFilters: Dispatch<SetStateAction<boolean>>;
  filterCount: number;
  savedRule: TRule | null;
  normalizedSaved: TRule | null;
  currentRule: TRule;
  prefDirty: boolean;
  savingPref: boolean;
  saveView: () => Promise<boolean>;
  resetView: () => Promise<boolean>;
}

export function useBoardView<
  TFilter extends object,
  TMode extends string,
  TRule extends BoardViewRuleBase<any, any, TFilter>,
  TPref,
>(
  prefConfig: BoardViewPrefConfig<TFilter, TMode, TRule, TPref>,
  options: UseBoardViewOptions<TFilter, TMode, TRule, TPref>,
): UseBoardViewResult<TFilter, TMode, TRule> {
  const {
    savedPref,
    onSavePref,
    controlledMode,
    initialFilter,
    suppressSavedFilterHydration = false,
    buildRule,
    normalizeSavedRule,
    onSaved,
    onReset,
  } = options;

  const [internalMode, setInternalMode] = useState<TMode>(prefConfig.defaultMode);
  const mode = controlledMode ?? internalMode;
  const savedRule = prefConfig.getRule(savedPref, mode);

  const [groupDims, setGroupDims] = useState<TRule['by']>(() => savedRule?.by ?? prefConfig.defaultRule.by);
  const [groupDesc, setGroupDesc] = useState<TRule['desc']>(() => savedRule?.desc ?? prefConfig.defaultRule.desc);
  const [sortKey, setSortKey] = useState<TRule['sortKey']>(() => savedRule?.sortKey ?? prefConfig.defaultRule.sortKey);
  const [sortDesc, setSortDesc] = useState<boolean>(() => savedRule?.sortDesc ?? prefConfig.defaultRule.sortDesc);
  const [filter, setFilter] = useState<TFilter>(() => initialFilter ?? savedRule?.filter ?? prefConfig.defaultRule.filter);
  const [showFilters, setShowFilters] = useState<boolean>(
    () => Boolean(initialFilter && prefConfig.countFilters(initialFilter) > 0) || prefConfig.countFilters(savedRule?.filter ?? prefConfig.defaultRule.filter) > 0,
  );
  const [savingPref, setSavingPref] = useState(false);

  const lastModeRef = useRef<TMode>(mode);
  const hydratedModesRef = useRef<Set<TMode>>(new Set(savedPref !== undefined ? [mode] : []));

  const applyRule = useCallback(
    (rule: TRule | null, keepFilter = false) => {
      const r = rule ?? prefConfig.defaultRule;
      setGroupDims(r.by);
      setGroupDesc(r.desc);
      setSortKey(r.sortKey);
      setSortDesc(r.sortDesc);
      if (!keepFilter) {
        const nextFilter = (r.filter ?? {}) as TFilter;
        setFilter(nextFilter);
        setShowFilters(prefConfig.countFilters(nextFilter) > 0);
      }
    },
    [prefConfig],
  );

  useEffect(() => {
    const modeChanged = lastModeRef.current !== mode;
    const shouldHydrate = savedPref !== undefined && !hydratedModesRef.current.has(mode);
    if (!modeChanged && !shouldHydrate) return;
    lastModeRef.current = mode;
    if (savedPref !== undefined) hydratedModesRef.current.add(mode);
    applyRule(savedRule, suppressSavedFilterHydration);
  }, [mode, savedPref, savedRule, suppressSavedFilterHydration, applyRule]);

  const switchMode = useCallback(
    (nextMode: TMode) => {
      if (controlledMode === undefined) setInternalMode(nextMode);
      lastModeRef.current = nextMode;
      if (savedPref !== undefined) hydratedModesRef.current.add(nextMode);
      applyRule(prefConfig.getRule(savedPref, nextMode), suppressSavedFilterHydration);
    },
    [controlledMode, savedPref, prefConfig, applyRule, suppressSavedFilterHydration],
  );

  const resetFilter = useCallback(() => {
    setFilter({} as TFilter);
  }, []);

  const filterCount = useMemo(() => prefConfig.countFilters(filter), [prefConfig, filter]);

  const baseCurrentRule = useMemo<TRule>(
    () =>
      prefConfig.normalizeRule({
        ...prefConfig.defaultRule,
        by: groupDims,
        desc: groupDesc.filter((d: string) => groupDims.includes(d)),
        sortKey,
        sortDesc,
        filter: prefConfig.normalizeFilter(filter),
      }),
    [prefConfig, groupDims, groupDesc, sortKey, sortDesc, filter],
  );

  const currentRule = buildRule ? buildRule(baseCurrentRule, mode) : baseCurrentRule;

  const normalizedSaved = useMemo<TRule | null>(() => {
    if (!savedRule) return null;
    return normalizeSavedRule ? normalizeSavedRule(savedRule, mode) : prefConfig.normalizeRule(savedRule);
  }, [savedRule, normalizeSavedRule, mode, prefConfig]);

  const prefDirty = useMemo(
    () => !normalizedSaved || JSON.stringify(currentRule) !== JSON.stringify(normalizedSaved),
    [currentRule, normalizedSaved],
  );

  const saveView = useCallback(async () => {
    setSavingPref(true);
    try {
      const nextPref = prefConfig.setRule(savedPref, mode, currentRule);
      const ok = await onSavePref(nextPref);
      if (ok) onSaved?.(mode);
      return ok;
    } finally {
      setSavingPref(false);
    }
  }, [prefConfig, savedPref, mode, currentRule, onSavePref, onSaved]);

  const resetView = useCallback(async () => {
    setSavingPref(true);
    try {
      const nextPref = prefConfig.setRule(savedPref, mode, null);
      const ok = await onSavePref(nextPref);
      if (ok) onReset?.(mode);
      return ok;
    } finally {
      setSavingPref(false);
    }
  }, [prefConfig, savedPref, mode, onSavePref, onReset]);

  return {
    mode,
    switchMode,
    groupDims,
    setGroupDims,
    groupDesc,
    setGroupDesc,
    sortKey,
    setSortKey,
    sortDesc,
    setSortDesc,
    filter,
    setFilter,
    resetFilter,
    showFilters,
    setShowFilters,
    filterCount,
    savedRule,
    normalizedSaved,
    currentRule,
    prefDirty,
    savingPref,
    saveView,
    resetView,
  };
}
