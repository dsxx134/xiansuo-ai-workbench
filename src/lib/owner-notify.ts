// 通用底座「待验收与受阻主动推送」纯规则（零 IO、零密钥泄漏、零业务场景硬编码）：
// - 覆盖 4 类标准事件（needs_review / needs_input / step_failed / task_done）与 test 测试事件；
// - 生成紧凑通知载荷（标题 <= 140 字，正文 <= 240 字，直达任务链接），自动脱敏偶发密钥片段；
// - 60 分钟按 (taskId, stepId, kind) 去重，支持 Asia/Shanghai 跨午夜免打扰时段分流。
import { z } from 'zod';
import {
  DEFAULT_OWNER_NOTIFY_SETTINGS,
  OWNER_NOTIFY_LOG_LIMIT,
  OWNER_NOTIFY_PENDING_LIMIT,
  ownerNotifyChannelSchema,
  ownerNotifyLogSchema,
  ownerNotifyPendingSchema,
  ownerNotifySettingsSchema,
  type OwnerNotifyLog,
  type OwnerNotifyPending,
  type OwnerNotifySettings,
} from './settings-shape';

export {
  DEFAULT_OWNER_NOTIFY_SETTINGS,
  OWNER_NOTIFY_LOG_LIMIT,
  OWNER_NOTIFY_PENDING_LIMIT,
  ownerNotifyChannelSchema,
  ownerNotifyLogSchema,
  ownerNotifyPendingSchema,
  ownerNotifySettingsSchema,
  type OwnerNotifyLog,
  type OwnerNotifyPending,
  type OwnerNotifySettings,
};

export const OWNER_NOTIFY_KINDS = ['needs_review', 'needs_input', 'step_failed', 'task_done', 'test'] as const;
export type OwnerNotifyKind = (typeof OWNER_NOTIFY_KINDS)[number];

export const OWNER_NOTIFY_DEDUP_WINDOW_MS = 60 * 60_000;
export const OWNER_NOTIFY_TITLE_MAX = 140;
export const OWNER_NOTIFY_BODY_MAX = 240;
export const OWNER_NOTIFY_URL_MAX = 400;

const clampedStr = (max: number) => z.string().default('').transform((s) => s.slice(0, max));

export const ownerNotificationEventSchema = z.object({
  kind: z.enum(OWNER_NOTIFY_KINDS),
  taskId: clampedStr(80),
  taskTitle: clampedStr(300),
  stepId: clampedStr(80),
  stepTitle: clampedStr(200),
  summary: clampedStr(4000),
  error: clampedStr(2000),
  origin: z.enum(['manual', 'auto_schedule']).optional(),
});
export type OwnerNotificationEvent = z.infer<typeof ownerNotificationEventSchema>;

export interface BuiltOwnerNotification {
  kind: OwnerNotifyKind;
  badge: string;
  taskId: string;
  stepId: string;
  title: string;
  body: string;
  url: string;
}

export interface OwnerNotifyDecision {
  emit: boolean;
  sendFeishu: boolean;
  sendDesktop: boolean;
  sendWebhook: boolean;
  quietMuted: boolean;
  reason:
    | 'ok'
    | 'disabled'
    | 'task_done_disabled'
    | 'deduplicated_60m'
    | 'no_channel_enabled'
    | 'quiet_hours'
    | 'quiet_hours_desktop_muted';
}

const BADGE_BY_KIND: Record<OwnerNotifyKind, string> = {
  needs_review: '待验收',
  needs_input: '待补充',
  step_failed: '执行受阻',
  task_done: '已完成',
  test: '测试通知',
};

const DEFAULT_BODY_BY_KIND: Record<OwnerNotifyKind, string> = {
  needs_review: '步骤已产出成果卡片，请打开工作台确认或微调。',
  needs_input: '步骤推进前需要你补充信息或拍板确认，请打开工作台处理。',
  step_failed: '步骤执行遇到异常已暂停（未自动重试），请打开工作台查看原因。',
  task_done: '该任务全部步骤已完成，可随时打开工作台查看最终成果。',
  test: '通道连通正常，后续任务待验收或受阻时将按设置推送提醒。',
};

const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;
const HHMM_RE = /^(\d{2}):(\d{2})$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX16_RE = /^[0-9a-f]{1,4}$/;
const CONTROL_OR_SPACE_RE = /[\u0000-\u001F\u007F\s]/;

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(raw);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / 云厂商内网元数据
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw.includes(':')) return null;
  let normalized = raw.toLowerCase();

  // 处理内嵌 IPv4 尾段（如 ::ffff:127.0.0.1 / 64:ff9b::169.254.169.254）
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  let parts: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    parts = normalized.split(':');
    if (parts.length !== 8) return null;
  }

  const groups: number[] = [];
  for (const part of parts) {
    if (!HEX16_RE.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

/**
 * 纯规则判断 IP（IPv4 或 IPv6，含方括号与 IPv4-mapped IPv6）是否属于本机回环、私网、链路本地、云元数据或保留网段。
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  let clean = (ip ?? '').trim().toLowerCase();
  if (!clean) return false;
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  // 带网卡 zone ID 的链路本地 IPv6（如 fe80::1%en0）一律视为内网地址
  if (clean.includes('%')) {
    const base = clean.slice(0, clean.indexOf('%'));
    return parseIpv6Groups(base) !== null;
  }

  const v4 = parseIpv4Octets(clean);
  if (v4) {
    return isPrivateOrReservedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  const g = parseIpv6Groups(clean);
  if (!g) return false;

  const g0 = g[0]!;
  const g1 = g[1]!;
  const g2 = g[2]!;
  const g3 = g[3]!;
  const g4 = g[4]!;
  const g5 = g[5]!;
  const g6 = g[6]!;
  const g7 = g[7]!;

  // :: (unspecified) & ::1 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    // ::/96 deprecated IPv4-compatible
    return isPrivateOrReservedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // ::ffff:0:0:0/96 IPv4-translated IPv6
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateOrReservedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // 64:ff9b::/96 NAT64 well-known prefix
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateOrReservedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  // 2002::/16 6to4 embedded IPv4
  if (g0 === 0x2002) {
    return isPrivateOrReservedIpv4Octets(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  }
  // fc00::/7 Unique Local Address (includes fd00::/8)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local & fec0::/10 deprecated site-local
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((g0 & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 documentation
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 100::/64 discard prefix
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  return false;
}

/**
 * 纯规则校验 Webhook URL（防 SSRF）：
 * - 仅允许 HTTPS，禁止凭据、明文 HTTP、file:// 等协议；
 * - 拦截 localhost / *.local / *.internal / *.localhost、单段内网主机名及全部回环/私网/链路本地/云元数据/CGNAT IP（含 IPv4-mapped IPv6）。
 */
export function validateWebhookUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed)) {
    return { ok: false, reason: 'Webhook 地址格式不合法' };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Webhook 地址格式不合法' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'Webhook 仅支持 HTTPS 安全地址，不允许 http:// 或本地协议' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'Webhook 地址不允许内嵌账号或密码' };
  }

  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    return { ok: false, reason: 'Webhook 地址缺少有效域名' };
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, reason: 'Webhook 地址不允许指向本机或内网域名' };
  }

  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isPrivateOrReservedIp(bareHost)) {
    return { ok: false, reason: 'Webhook 地址不允许指向本机、私网、云元数据或保留 IP 地址' };
  }
  if (!bareHost.includes('.') && !bareHost.includes(':')) {
    return { ok: false, reason: 'Webhook 地址必须使用完整的公网域名' };
  }

  return { ok: true, url };
}

export function sanitizeNotifyText(raw: string | null | undefined, maxLen: number): string {
  const cleaned = String(raw ?? '')
    // 剔除控制字符（保留换行）
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    // 脱敏偶发凭据或密钥片段
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:xsb|xbi)_[A-Za-z0-9._-]{6,}/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:sk|ghp|gho|xoxb|xoxp|pat)-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (maxLen <= 0) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function compactSingleLine(raw: string | null | undefined, maxLen: number): string {
  return sanitizeNotifyText(String(raw ?? '').replace(/\s+/g, ' '), maxLen);
}

export function buildOwnerNotification(
  rawEvent: OwnerNotificationEvent | z.input<typeof ownerNotificationEventSchema>,
  baseUrl = '',
): BuiltOwnerNotification {
  const event = ownerNotificationEventSchema.parse(rawEvent);
  const badge = BADGE_BY_KIND[event.kind];
  const taskTitle = compactSingleLine(event.taskTitle, 72) || (event.kind === 'test' ? '线索 AI 工作台提醒通道' : '未命名任务');
  const stepTitle = compactSingleLine(event.stepTitle, 44);

  let rawTitle: string;
  if (event.kind === 'test') {
    rawTitle = `【${badge}】${taskTitle}`;
  } else if (event.kind === 'task_done') {
    rawTitle = `【${badge}】${taskTitle}`;
  } else {
    rawTitle = stepTitle ? `【${badge}】${taskTitle} · ${stepTitle}` : `【${badge}】${taskTitle}`;
  }
  const title = compactSingleLine(rawTitle, OWNER_NOTIFY_TITLE_MAX);

  const originTag = event.origin === 'auto_schedule' ? '（到点自动激活）' : '';
  const detailSource = event.kind === 'step_failed' ? event.error || event.summary : event.summary || event.error;
  const cleanDetail = sanitizeNotifyText(detailSource, OWNER_NOTIFY_BODY_MAX - 24);
  const rawBody = cleanDetail
    ? `${originTag}${cleanDetail}`
    : `${originTag}${DEFAULT_BODY_BY_KIND[event.kind]}`;
  const body = sanitizeNotifyText(rawBody, OWNER_NOTIFY_BODY_MAX);

  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const pathPart = event.taskId ? `/tasks/${encodeURIComponent(event.taskId)}` : '/settings';
  const url = (cleanBase ? `${cleanBase}${pathPart}` : pathPart).slice(0, OWNER_NOTIFY_URL_MAX);

  return {
    kind: event.kind,
    badge,
    taskId: event.taskId,
    stepId: event.stepId,
    title,
    body,
    url,
  };
}

export function shanghaiMinutesOfDay(nowMs: number): number {
  const shifted = new Date(nowMs + SHANGHAI_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

function parseHhMmMinutes(raw: string | null | undefined): number | null {
  const m = HHMM_RE.exec((raw ?? '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function isWithinQuietHours(
  nowMs: number,
  quietHours: Pick<OwnerNotifySettings['quietHours'], 'enabled' | 'start' | 'end'> | null | undefined,
): boolean {
  if (!quietHours?.enabled) return false;
  const startMin = parseHhMmMinutes(quietHours.start);
  const endMin = parseHhMmMinutes(quietHours.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const curMin = shanghaiMinutesOfDay(nowMs);
  if (startMin > endMin) {
    // 跨午夜免打扰（如 23:30–07:30）
    return curMin >= startMin || curMin < endMin;
  }
  return curMin >= startMin && curMin < endMin;
}

export function shouldEmitOwnerNotification(
  rawEvent: OwnerNotificationEvent | z.input<typeof ownerNotificationEventSchema>,
  recentLogs: readonly OwnerNotifyLog[],
  config: OwnerNotifySettings,
  nowMs = Date.now(),
): OwnerNotifyDecision {
  const event = ownerNotificationEventSchema.parse(rawEvent);
  const isTest = event.kind === 'test';

  if (!isTest && !config.enabled) {
    return {
      emit: false,
      sendFeishu: false,
      sendDesktop: false,
      sendWebhook: false,
      quietMuted: false,
      reason: 'disabled',
    };
  }

  if (event.kind === 'task_done' && !config.notifyOnTaskDone) {
    return {
      emit: false,
      sendFeishu: false,
      sendDesktop: false,
      sendWebhook: false,
      quietMuted: false,
      reason: 'task_done_disabled',
    };
  }

  if (!isTest) {
    const dup = recentLogs.some((item) => {
      if (item.kind !== event.kind) return false;
      if (item.taskId !== event.taskId || item.stepId !== event.stepId) return false;
      if (item.status !== 'queued' && item.status !== 'sent') return false;
      const ts = Date.parse(item.at);
      if (!Number.isFinite(ts)) return false;
      const age = nowMs - ts;
      return age >= -60_000 && age < OWNER_NOTIFY_DEDUP_WINDOW_MS;
    });
    if (dup) {
      return {
        emit: false,
        sendFeishu: false,
        sendDesktop: false,
        sendWebhook: false,
        quietMuted: false,
        reason: 'deduplicated_60m',
      };
    }
  }

  const feishuEnabled = Boolean(config.channels.feishuBot.enabled);
  const desktopEnabled = Boolean(config.channels.desktop.enabled);
  const webhookEnabled = Boolean(config.channels.webhook.enabled && config.channels.webhook.url.trim());

  if (!feishuEnabled && !desktopEnabled && !webhookEnabled) {
    return {
      emit: false,
      sendFeishu: false,
      sendDesktop: false,
      sendWebhook: false,
      quietMuted: false,
      reason: 'no_channel_enabled',
    };
  }

  const quiet = !isTest && isWithinQuietHours(nowMs, config.quietHours);
  const sendFeishu = feishuEnabled;
  const sendDesktop = quiet ? false : desktopEnabled;
  const sendWebhook = webhookEnabled;

  if (!sendFeishu && !sendDesktop && !sendWebhook) {
    return {
      emit: false,
      sendFeishu: false,
      sendDesktop: false,
      sendWebhook: false,
      quietMuted: true,
      reason: 'quiet_hours',
    };
  }

  return {
    emit: true,
    sendFeishu,
    sendDesktop,
    sendWebhook,
    quietMuted: quiet && desktopEnabled,
    reason: quiet && desktopEnabled ? 'quiet_hours_desktop_muted' : 'ok',
  };
}

export function pruneOwnerNotifyLogs(
  logs: readonly OwnerNotifyLog[],
  limit = OWNER_NOTIFY_LOG_LIMIT,
): OwnerNotifyLog[] {
  const cap = Math.max(0, Math.floor(limit));
  if (cap === 0) return [];
  if (logs.length <= cap) return [...logs];

  const indexed = logs.map((logItem, idx) => {
    const ts = Date.parse(logItem.at);
    return { logItem, idx, ts: Number.isFinite(ts) ? ts : null };
  });
  if (indexed.some((x) => x.ts !== null)) {
    indexed.sort((a, b) => (b.ts ?? -1) - (a.ts ?? -1) || a.idx - b.idx);
    return indexed.slice(0, cap).map((x) => x.logItem);
  }
  return logs.slice(0, cap);
}
