import { describe, expect, it } from 'vitest';
import {
  exportPrimaryEngineForBundle,
  planPrimaryEngineMerge,
  resolveSyncedPrimaryEngine,
} from '@/lib/bundle-planners';
import {
  DEFAULT_PRIMARY_ENGINE_MODEL,
  primaryEngineBadgeLabel,
  type PrimaryEngineConfig,
} from '@/lib/device-bridge';
import { checkBuiltinExecutionGate } from '@/lib/engine-gate.server';

function makeSettingsDb(kb: Record<string, unknown>) {
  return {
    from: () => ({
      select: () => ({
        maybeSingle: async () => ({ data: { kb }, error: null }),
      }),
    }),
  } as never;
}

describe('服务端主 AI 引擎单点总闸与跨端同步防回退（防线 ①–④）', () => {
  it('开启 Antigravity 接管后，未显式允许手动回退时服务端一律 409 硬拦截 DeepSeek', async () => {
    const db = makeSettingsDb({
      bridge: {
        primaryEngine: {
          mode: 'device',
          deviceId: '11111111-1111-4111-8111-111111111111',
          deviceHostname: 'imac-studio',
          deviceName: '开发机',
          agentId: 'agy-app',
          model: 'gemini-4-neon-xhigh',
          strictNoFallback: true,
          updatedAt: '2026-12-09T14:00:00Z',
        },
      },
    });

    const blocked = await checkBuiltinExecutionGate(db, { route: '/api/run-step' });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.status).toBe(409);
      expect(blocked.engineLabel).toContain('Antigravity');
      expect(blocked.engineLabel).toContain('Gemini 4 Neon');
      expect(blocked.message).toContain('服务端已拦截');
    }

    const manual = await checkBuiltinExecutionGate(db, {
      route: '/api/run-step',
      allowBuiltinFallback: true,
    });
    expect(manual).toEqual({
      allowed: true,
      engineLabel: '内置 DeepSeek（单次手动）',
    });

    const sample = await checkBuiltinExecutionGate(db, {
      route: '/api/run-step',
      isSample: true,
    });
    expect(sample).toEqual({
      allowed: true,
      engineLabel: '示例演示',
    });
  });

  it('未开启设备接管时允许内置 DeepSeek 并标明铭牌', async () => {
    const db = makeSettingsDb({
      bridge: {
        primaryEngine: {
          mode: 'builtin',
          deviceId: '',
          agentId: 'agy-app',
          model: DEFAULT_PRIMARY_ENGINE_MODEL,
          strictNoFallback: true,
          updatedAt: '',
        },
      },
    });

    const ok = await checkBuiltinExecutionGate(db, { route: '/api/understand' });
    expect(ok).toEqual({ allowed: true, engineLabel: '内置 DeepSeek' });
    expect(primaryEngineBadgeLabel({ mode: 'builtin', deviceId: '', deviceHostname: '', deviceName: '', agentId: 'agy-app', model: 'gemini-4-neon-xhigh', strictNoFallback: true, updatedAt: '' })).toBe('内置 DeepSeek');
    expect(primaryEngineBadgeLabel({ mode: 'device', deviceId: '11111111-1111-4111-8111-111111111111', deviceHostname: 'mac', deviceName: 'Mac', agentId: 'agy-app', model: 'gemini-4-neon-xhigh', strictNoFallback: true, updatedAt: '' })).toBe('Antigravity · Gemini 4 Neon (XHigh)');
  });

  it('跨端主 AI 引擎同步不含密钥，按时间戳收敛且能跨端回配 hostname / agy-app 设备', () => {
    const localEngine: PrimaryEngineConfig = {
      mode: 'device',
      deviceId: '11111111-1111-4111-8111-111111111111',
      deviceHostname: '',
      deviceName: '',
      agentId: 'agy-app',
      model: 'gemini-4-neon-xhigh',
      strictNoFallback: true,
      updatedAt: '2026-12-09T14:30:00Z',
    };
    const exported = exportPrimaryEngineForBundle(localEngine, [
      { id: '11111111-1111-4111-8111-111111111111', name: '张老板 iMac', hostname: 'imac-pro.local', revokedAt: '' },
    ]);
    expect(exported.deviceHostname).toBe('imac-pro.local');
    expect(exported.deviceName).toBe('张老板 iMac');
    expect(JSON.stringify(exported)).not.toContain('tokenHash');

    // 云端默认未配过 builtin（updatedAt 为空）时，收敛本地的 device 配置
    const plan = planPrimaryEngineMerge(
      exported,
      {
        mode: 'builtin',
        deviceHostname: '',
        deviceName: '',
        agentId: 'agy-app',
        model: DEFAULT_PRIMARY_ENGINE_MODEL,
        strictNoFallback: true,
        updatedAt: '',
      },
      'converge',
    );
    expect(plan?.mode).toBe('device');
    expect(plan?.strictNoFallback).toBe(true);

    // 离线 zip append_only 模式不覆写目标端引擎配置
    expect(planPrimaryEngineMerge(exported, undefined, 'append_only')).toBeNull();

    // 目标端按 hostname 匹配到目标库里的新设备 UUID
    const resolvedByHost = resolveSyncedPrimaryEngine(
      exported,
      {
        mode: 'builtin',
        deviceId: '',
        deviceHostname: '',
        deviceName: '',
        agentId: 'agy-app',
        model: DEFAULT_PRIMARY_ENGINE_MODEL,
        strictNoFallback: true,
        updatedAt: '',
      },
      [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: '云端绑定的开发机',
          hostname: 'imac-pro.local',
          sidecarMode: true,
          agents: [{ id: 'agy-app' }],
        },
      ],
    );
    expect(resolvedByHost.deviceId).toBe('22222222-2222-4222-8222-222222222222');
    expect(resolvedByHost.model).toBe('gemini-4-neon-xhigh');

    // hostname 未命中时回退匹配可用 agy-app 设备
    const resolvedByAgy = resolveSyncedPrimaryEngine(
      { ...exported, deviceHostname: 'other-mac.local', deviceName: 'Other' },
      {
        mode: 'builtin',
        deviceId: '',
        deviceHostname: '',
        deviceName: '',
        agentId: 'agy-app',
        model: DEFAULT_PRIMARY_ENGINE_MODEL,
        strictNoFallback: true,
        updatedAt: '',
      },
      [
        {
          id: '33333333-3333-4333-8333-333333333333',
          name: '测试机',
          hostname: 'win-test',
          sidecarMode: true,
          agents: [{ id: 'agy-app' }],
        },
      ],
    );
    expect(resolvedByAgy.deviceId).toBe('33333333-3333-4333-8333-333333333333');
  });
});
