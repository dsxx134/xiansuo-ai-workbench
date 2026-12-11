// 跨设备桥接凭据与短效安装令牌纯编码/解析（无 I/O，不依赖 Node crypto，可用于双端校验与测试）。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL_RE = /^[A-Za-z0-9_-]{16,128}$/;

function uuidToBase64Url(uuid: string): string {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  let bin = '';
  for (let i = 0; i < hex.length; i += 2) {
    bin += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUuid(raw: string): string | null {
  if (!B64URL_RE.test(raw)) return null;
  try {
    const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
    const bin = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + pad);
    if (bin.length !== 16) return null;
    const hex = Array.from(bin, (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch {
    return null;
  }
}

function formatPrefixedToken(prefix: 'xsb_' | 'xbi_', ownerId: string, deviceId: string, secret: string): string {
  if (!UUID_RE.test(ownerId) || !UUID_RE.test(deviceId) || !B64URL_RE.test(secret)) {
    throw new Error('设备凭据参数不合法');
  }
  return `${prefix}${uuidToBase64Url(ownerId)}.${deviceId}.${secret}`;
}

function parsePrefixedToken(prefix: 'xsb_' | 'xbi_', raw: string): { ownerId: string; deviceId: string; secret: string } | null {
  const token = raw.trim();
  if (!token.startsWith(prefix) || token.length > 260) return null;
  const parts = token.slice(prefix.length).split('.');
  if (parts.length !== 3) return null;
  const ownerId = base64UrlToUuid(parts[0] ?? '');
  const deviceId = parts[1] ?? '';
  const secret = parts[2] ?? '';
  if (!ownerId || !UUID_RE.test(deviceId) || !B64URL_RE.test(secret)) return null;
  return { ownerId, deviceId, secret };
}

export const formatBridgeToken = (ownerId: string, deviceId: string, secret: string): string =>
  formatPrefixedToken('xsb_', ownerId, deviceId, secret);

export const parseBridgeToken = (raw: string): { ownerId: string; deviceId: string; secret: string } | null =>
  parsePrefixedToken('xsb_', raw);

export const formatInstallToken = (ownerId: string, deviceId: string, secret: string): string =>
  formatPrefixedToken('xbi_', ownerId, deviceId, secret);

export const parseInstallToken = (raw: string): { ownerId: string; deviceId: string; secret: string } | null =>
  parsePrefixedToken('xbi_', raw);
