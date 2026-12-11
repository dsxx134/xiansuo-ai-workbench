import { afterEach, describe, expect, it } from 'vitest';
import { capabilitiesFor, clientCapabilities, serverCapabilities } from '@/lib/edition';
import { CLIENT_AUTH_MODE } from '@/lib/hosting';

const prevAuthMode = process.env['AUTH_MODE'];

afterEach(() => {
  if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = prevAuthMode;
});

describe('EditionCapabilities', () => {
  it('maps local, wechat, and cloud modes to exact capability flags', () => {
    expect(capabilitiesFor('local')).toEqual({
      mode: 'local',
      isLocal: true,
      isCloud: false,
      isWechat: false,
      telemetryEnabled: true,
      localMirrorEnabled: true,
      localSkillsEnabled: true,
      localModelConfigEnabled: true,
      cloudSyncEnabled: true,
      bridgeEnabled: true,
      oauthLoginEnabled: false,
      mcpAllowed: true,
    });

    expect(capabilitiesFor('wechat')).toEqual({
      mode: 'wechat',
      isLocal: false,
      isCloud: false,
      isWechat: true,
      telemetryEnabled: false,
      localMirrorEnabled: false,
      localSkillsEnabled: false,
      localModelConfigEnabled: false,
      cloudSyncEnabled: false,
      bridgeEnabled: true,
      oauthLoginEnabled: true,
      mcpAllowed: true,
    });

    expect(capabilitiesFor('cloud')).toEqual({
      mode: 'cloud',
      isLocal: false,
      isCloud: true,
      isWechat: false,
      telemetryEnabled: false,
      localMirrorEnabled: false,
      localSkillsEnabled: false,
      localModelConfigEnabled: false,
      cloudSyncEnabled: false,
      bridgeEnabled: false,
      oauthLoginEnabled: true,
      mcpAllowed: true,
    });
  });

  it('serverCapabilities reads runtime process.env.AUTH_MODE dynamically', () => {
    process.env['AUTH_MODE'] = 'local';
    expect(serverCapabilities()).toEqual(capabilitiesFor('local'));

    process.env['AUTH_MODE'] = 'wechat';
    expect(serverCapabilities()).toEqual(capabilitiesFor('wechat'));

    process.env['AUTH_MODE'] = 'cloud';
    expect(serverCapabilities()).toEqual(capabilitiesFor('cloud'));

    delete process.env['AUTH_MODE'];
    expect(serverCapabilities()).toEqual(capabilitiesFor('cloud'));
  });

  it('clientCapabilities reflects CLIENT_AUTH_MODE', () => {
    expect(clientCapabilities()).toEqual(capabilitiesFor(CLIENT_AUTH_MODE));
  });
});
