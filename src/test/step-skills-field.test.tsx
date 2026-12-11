import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addSkillDirFn,
  getSavedSkillsFn,
  importLocalSkillFn,
  listLocalSkillsFn,
} from '@/lib/skills.functions';

const notifyLocalWorkspaceWriteMock = vi.fn();

vi.mock('@/hooks/use-cloud-auto-sync', () => ({
  notifyLocalWorkspaceWrite: () => notifyLocalWorkspaceWriteMock(),
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ mode: 'local', user: { id: 'u1' } }),
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === importLocalSkillFn) {
        return async () => ({
          id: 'saved-local-1',
          name: '本地改稿规范',
          description: '',
          content: '# 本地改稿规范',
          updated_at: '2026-12-09T00:00:00Z',
        });
      }
      if (fn === getSavedSkillsFn) return async () => [];
      if (fn === listLocalSkillsFn) return async () => ({ available: true, skills: [] });
      if (fn === addSkillDirFn) return async () => ({ ok: true });
      return async () => [];
    },
  };
});

import { StepSkillsField } from '@/components/workbench/StepSkillsField';

const originalBroadcastChannel = globalThis.BroadcastChannel;

afterEach(() => {
  notifyLocalWorkspaceWriteMock.mockReset();
  globalThis.BroadcastChannel = originalBroadcastChannel;
});

describe('StepSkillsField unified cloud + local skill selector', () => {
  it('merges cloud & local skills, preserves selection order, and notifies peers + cloud sync on local skill changes', () => {
    const postedMessages: unknown[] = [];
    class FakeBroadcastChannel {
      postMessage(msg: unknown) {
        postedMessages.push(msg);
      }
      close() {}
    }
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;

    const onChange = vi.fn();
    const onRefsChange = vi.fn();
    const onCloudSyncNeeded = vi.fn();

    const installedSkills = [
      { id: 'c1', name: '朋友圈大白话写法' },
      { id: 'c2', name: '报价结构核对' },
    ];
    const localSkills = [
      { dir: '~/.claude/skills', name: 'local-hook', title: '本机钩子写法', description: '', registered: true },
    ];

    const { rerender } = render(
      <StepSkillsField
        value={['saved::c2']}
        onChange={onChange}
        onRefsChange={onRefsChange}
        installedSkills={installedSkills}
        localSkills={localSkills}
        onCloudSyncNeeded={onCloudSyncNeeded}
      />,
    );

    const select = screen.getByLabelText('选择要引用的 Skill') as HTMLSelectElement;
    const optionTexts = Array.from(select.options).map((o) => o.text);
    expect(optionTexts).toContain('朋友圈大白话写法');
    expect(optionTexts).toContain('本机钩子写法（电脑文件夹）');
    // Already selected c2 is excluded from available options
    expect(optionTexts).not.toContain('报价结构核对');

    // Select saved cloud skill c1 -> order preserved ['saved::c2', 'saved::c1'], no local sync trigger
    fireEvent.change(select, { target: { value: 'saved::c1' } });
    expect(onChange).toHaveBeenLastCalledWith(['saved::c2', 'saved::c1']);
    expect(onRefsChange).toHaveBeenLastCalledWith([
      { id: 'c2', name: '报价结构核对' },
      { id: 'c1', name: '朋友圈大白话写法' },
    ]);
    expect(onCloudSyncNeeded).not.toHaveBeenCalled();

    rerender(
      <StepSkillsField
        value={['saved::c2', 'saved::c1']}
        onChange={onChange}
        onRefsChange={onRefsChange}
        installedSkills={installedSkills}
        localSkills={localSkills}
        onCloudSyncNeeded={onCloudSyncNeeded}
      />,
    );

    // Select local skill -> appended at end, fires notifySkillPeers (notifyLocalWorkspaceWrite + BroadcastChannel) & onCloudSyncNeeded
    fireEvent.change(screen.getByLabelText('选择要引用的 Skill'), {
      target: { value: '~/.claude/skills::local-hook' },
    });
    expect(onChange).toHaveBeenLastCalledWith([
      'saved::c2',
      'saved::c1',
      '~/.claude/skills::local-hook',
    ]);
    expect(onRefsChange).toHaveBeenLastCalledWith([
      { id: 'c2', name: '报价结构核对' },
      { id: 'c1', name: '朋友圈大白话写法' },
      { dir: '~/.claude/skills', name: 'local-hook' },
    ]);
    expect(notifyLocalWorkspaceWriteMock).toHaveBeenCalledTimes(1);
    expect(postedMessages).toHaveLength(1);
    expect(onCloudSyncNeeded).toHaveBeenCalledTimes(1);
  });

  it('connected mode imports a selected local skill into saved account skills and fires cloud sync + peer notify', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onChange = vi.fn();
    const onRefsChange = vi.fn();
    const onCloudSyncNeeded = vi.fn();

    render(
      <QueryClientProvider client={qc}>
        <StepSkillsField
          value={['~/.gemini/skills::local-draft']}
          onChange={onChange}
          onRefsChange={onRefsChange}
          localSkills={[{ dir: '~/.gemini/skills', name: 'local-draft', title: '本地改稿规范', description: '', registered: true }]}
          onCloudSyncNeeded={onCloudSyncNeeded}
        />
      </QueryClientProvider>,
    );

    const syncBtn = await screen.findByRole('button', { name: /同步账号/ });
    fireEvent.click(syncBtn);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(['saved::saved-local-1']);
    });
    expect(onRefsChange).toHaveBeenCalledWith([{ id: 'saved-local-1', name: '本地改稿规范' }]);
    expect(notifyLocalWorkspaceWriteMock).toHaveBeenCalled();
    expect(onCloudSyncNeeded).toHaveBeenCalled();
  });
});
