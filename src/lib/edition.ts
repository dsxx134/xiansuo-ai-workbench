// 运行版本能力收口（EditionCapabilities）：
// 把分散在各处的 mode === 'local' / 'cloud' / 'wechat' 判断收口为语义化能力开关，
// 让前端、服务端函数、路由和后台模块统一通过能力检查（而非散落的模式字符串比较）门控功能。
import { CLIENT_AUTH_MODE, serverAuthMode, type AuthMode } from './hosting';

export interface EditionCapabilities {
  readonly mode: AuthMode;
  readonly isLocal: boolean;
  readonly isCloud: boolean;
  readonly isWechat: boolean;
  /** 仅本机版：匿名交互心跳与本地队列上报 */
  readonly telemetryEnabled: boolean;
  /** 仅本机版：把知识库文件镜像写入本机工作区目录 */
  readonly localMirrorEnabled: boolean;
  /** 仅本机版：读取电脑目录里的 Skill（~/.claude/skills 等） */
  readonly localSkillsEnabled: boolean;
  /** 仅本机版：在工作台内读写加密模型密钥配置 */
  readonly localModelConfigEnabled: boolean;
  /** 仅本机版：连接远端云端工作台做双向 OAuth 同步 */
  readonly cloudSyncEnabled: boolean;
  /** 本机版与公众号自托管版：跨设备桥接守护进程接管 */
  readonly bridgeEnabled: boolean;
  /** 云端版与公众号版：需要登录及外部 Agent OAuth 授权（本机单人免登录） */
  readonly oauthLoginEnabled: boolean;
  /** 三种模式均支持通过 /mcp 对外暴露工具（各自按对应方式鉴权） */
  readonly mcpAllowed: boolean;
}

const CAPABILITIES_BY_MODE: Record<AuthMode, EditionCapabilities> = {
  local: {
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
  },
  wechat: {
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
  },
  cloud: {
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
  },
};

export function capabilitiesFor(mode: AuthMode): EditionCapabilities {
  return CAPABILITIES_BY_MODE[mode] ?? CAPABILITIES_BY_MODE.cloud;
}

export function clientCapabilities(): EditionCapabilities {
  return capabilitiesFor(CLIENT_AUTH_MODE);
}

export function serverCapabilities(): EditionCapabilities {
  return capabilitiesFor(serverAuthMode());
}
