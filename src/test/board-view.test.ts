import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useBoardView } from '@/hooks/use-board-view';
import {
  createBoardViewPref,
  type BoardMode,
  type BoardViewRuleBase,
} from '@/lib/board-filters';

type TestDim = 'status' | 'priority';
type TestSort = 'smart' | 'updated' | 'title';
interface TestFilter {
  q?: string | undefined;
  status?: 'all' | 'active' | 'done' | undefined;
  onlyFlag?: boolean | undefined;
}
type TestRule = BoardViewRuleBase<TestDim, TestSort, TestFilter>;
interface TestPref {
  byView: Partial<Record<BoardMode, TestRule>>;
}

const DEFAULT_RULE: TestRule = {
  by: [],
  desc: [],
  sortKey: 'smart',
  sortDesc: false,
  filter: {},
};

const prefConfig = createBoardViewPref<TestFilter, BoardMode, TestRule, TestPref>('test-board', {
  defaultMode: 'gallery',
  defaultRule: DEFAULT_RULE,
});

describe('createBoardViewPref & useBoardView', () => {
  it('createBoardViewPref normalizes filters/desc and isolates gallery vs table rules', () => {
    expect(
      prefConfig.normalizeFilter({ q: '  核心报价  ', status: 'all', onlyFlag: false }),
    ).toEqual({ q: '核心报价' });
    expect(prefConfig.countFilters({ q: '  ', status: 'all', onlyFlag: true })).toBe(1);

    expect(
      prefConfig.normalizeRule({
        by: ['status'],
        desc: ['status', 'priority'],
        sortKey: 'updated',
        sortDesc: true,
        filter: { q: ' abc ', status: 'all' },
      }),
    ).toEqual({
      by: ['status'],
      desc: ['status'],
      sortKey: 'updated',
      sortDesc: true,
      filter: { q: 'abc' },
    });

    const p1 = prefConfig.setRule(null, 'gallery', {
      by: ['status'],
      desc: [],
      sortKey: 'title',
      sortDesc: false,
      filter: { onlyFlag: true },
    });
    const p2 = prefConfig.setRule(p1, 'table', {
      by: ['priority'],
      desc: ['priority'],
      sortKey: 'updated',
      sortDesc: true,
      filter: {},
    });
    expect(prefConfig.getRule(p2, 'gallery')?.sortKey).toBe('title');
    expect(prefConfig.getRule(p2, 'table')?.sortKey).toBe('updated');

    const clearedGallery = prefConfig.setRule(p2, 'gallery', null);
    expect(prefConfig.getRule(clearedGallery, 'gallery')).toBeNull();
    expect(prefConfig.getRule(clearedGallery, 'table')?.sortKey).toBe('updated');
    expect(prefConfig.setRule(clearedGallery, 'table', null)).toBeNull();
  });

  it('useBoardView hydrates savedPref, switches modes independently, and saves/resets active mode only', async () => {
    const savedPref: TestPref = {
      byView: {
        gallery: {
          by: ['status'],
          desc: [],
          sortKey: 'updated',
          sortDesc: true,
          filter: { status: 'active' },
        },
        table: {
          by: ['priority'],
          desc: ['priority'],
          sortKey: 'title',
          sortDesc: false,
          filter: { onlyFlag: true },
        },
      },
    };
    const onSavePref = vi.fn(async () => true);
    const onSaved = vi.fn();
    const onReset = vi.fn();

    const { result } = renderHook(() =>
      useBoardView(prefConfig, {
        savedPref,
        onSavePref,
        onSaved,
        onReset,
      }),
    );

    expect(result.current.mode).toBe('gallery');
    expect(result.current.sortKey).toBe('updated');
    expect(result.current.sortDesc).toBe(true);
    expect(result.current.filterCount).toBe(1);
    expect(result.current.showFilters).toBe(true);
    expect(result.current.prefDirty).toBe(false);

    // Mutate sortKey -> becomes dirty and saves back only gallery while keeping table intact
    act(() => {
      result.current.setSortKey('title');
    });
    expect(result.current.prefDirty).toBe(true);

    await act(async () => {
      await result.current.saveView();
    });
    expect(onSavePref).toHaveBeenCalledWith({
      byView: {
        gallery: {
          by: ['status'],
          desc: [],
          sortKey: 'title',
          sortDesc: true,
          filter: { status: 'active' },
        },
        table: savedPref.byView.table,
      },
    });
    expect(onSaved).toHaveBeenCalledWith('gallery');

    // Switch to table -> hydrates table rule
    act(() => {
      result.current.switchMode('table');
    });
    expect(result.current.mode).toBe('table');
    expect(result.current.groupDims).toEqual(['priority']);
    expect(result.current.sortKey).toBe('title');
    expect(result.current.filter).toEqual({ onlyFlag: true });

    // resetFilter clears filter & filterCount
    act(() => {
      result.current.resetFilter();
    });
    expect(result.current.filterCount).toBe(0);

    // resetView removes only table rule and preserves gallery rule
    await act(async () => {
      await result.current.resetView();
    });
    expect(onSavePref).toHaveBeenLastCalledWith({
      byView: {
        gallery: savedPref.byView.gallery,
      },
    });
    expect(onReset).toHaveBeenCalledWith('table');
  });

  it('useBoardView honors suppressSavedFilterHydration when switching modes', () => {
    const savedPref: TestPref = {
      byView: {
        table: {
          by: ['status'],
          desc: [],
          sortKey: 'updated',
          sortDesc: true,
          filter: { q: 'ignored-on-switch' },
        },
      },
    };

    const { result } = renderHook(() =>
      useBoardView(prefConfig, {
        savedPref,
        initialFilter: { q: 'keep-me' },
        suppressSavedFilterHydration: true,
        onSavePref: async () => true,
      }),
    );

    act(() => {
      result.current.switchMode('table');
    });
    expect(result.current.sortKey).toBe('updated');
    expect(result.current.filter).toEqual({ q: 'keep-me' });
  });

  it('useBoardView with buildRule updates currentRule.filter and prefDirty on the exact render when filter changes (no 1-render lag)', () => {
    const savedPref: TestPref = {
      byView: {
        gallery: {
          by: ['status'],
          desc: [],
          sortKey: 'smart',
          sortDesc: false,
          filter: {},
        },
      },
    };
    const seenTransitions: { q?: string | undefined; prefDirty: boolean }[] = [];

    const { result } = renderHook(
      ({ searchProject }: { searchProject?: string | undefined }) => {
        const bv = useBoardView(prefConfig, {
          savedPref,
          onSavePref: async () => true,
          buildRule: (base) => ({
            ...base,
            filter:
              !base.filter.q && searchProject
                ? prefConfig.normalizeFilter({ ...base.filter, q: searchProject })
                : base.filter,
          }),
        });
        seenTransitions.push({ q: bv.currentRule.filter.q, prefDirty: bv.prefDirty });
        return bv;
      },
      { initialProps: { searchProject: undefined as string | undefined } },
    );

    expect(result.current.prefDirty).toBe(false);
    expect(result.current.currentRule.filter).toEqual({});

    act(() => {
      result.current.setFilter({ q: '高优' });
    });
    // Exact render after setFilter: both currentRule.filter and prefDirty reflect the change immediately
    expect(result.current.currentRule.filter).toEqual({ q: '高优' });
    expect(result.current.prefDirty).toBe(true);
    expect(seenTransitions.at(-1)).toEqual({ q: '高优', prefDirty: true });

    act(() => {
      result.current.resetFilter();
    });
    expect(result.current.currentRule.filter).toEqual({});
    expect(result.current.prefDirty).toBe(false);
    expect(seenTransitions.at(-1)).toEqual({ q: undefined, prefDirty: false });
  });
});
