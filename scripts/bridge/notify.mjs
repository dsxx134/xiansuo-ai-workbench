// 线索 AI 工作台 · 本机主动通知投递器（零第三方依赖、严格 shell: false、防命令注入）：
// - 飞书机器人私聊：复用本机已登录 lark-cli bot 身份（execFile + --user-id + --text + --idempotency-key）；
// - 桌面通知：macOS 通过 osascript `on run argv` 经 -- 参数传递（零脚本插值）；Windows 通过环境变量传递；
// - Webhook：支持 feishu_webhook / dingtalk / wecom / generic 标准 JSON POST；
// - 所有渠道彼此隔离，支持 dryRun: true 供安全单元测试。
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const FEISHU_CACHE_TTL_MS = 10 * 60_000;
const OPEN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,119}$/;

const MACOS_APPLESCRIPT_LINES = [
  'on run argv',
  'display notification (item 1 of argv) with title (item 2 of argv)',
  'end run',
];

const WINDOWS_POWERSHELL_NOTIFY = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$ni = New-Object System.Windows.Forms.NotifyIcon',
  '$ni.Icon = [System.Drawing.SystemIcons]::Information',
  '$ni.BalloonTipTitle = [string]$env:XIANSUO_NOTIFY_TITLE',
  '$ni.BalloonTipText = [string]$env:XIANSUO_NOTIFY_BODY',
  '$ni.Visible = $true',
  '$ni.ShowBalloonTip(5000)',
  'Start-Sleep -Milliseconds 300',
  '$ni.Dispose()',
].join('; ');

let feishuCache = { at: 0, value: null };

export function resetFeishuCache() {
  feishuCache = { at: 0, value: null };
}

function cleanControlChars(raw, maxLen, keepNewlines = false) {
  const s = String(raw ?? '')
    .replace(keepNewlines ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (maxLen <= 0) return '';
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function redactErrorText(raw) {
  return cleanControlChars(raw, 240, false)
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:xsb|xbi)_[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]')
    .replace(/https?:\/\/[^\s?]+\?[^\s]+/g, '[REDACTED_URL]');
}

function parseJsonLoose(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function resolveNotificationUrl(rawUrl, baseUrl = '') {
  const u = String(rawUrl ?? '').trim();
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u.slice(0, 400);
  const cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (u.startsWith('/') && cleanBase) return `${cleanBase}${u}`.slice(0, 400);
  return u.slice(0, 400);
}

export function formatNotificationPlainText(item, baseUrl = '') {
  const title = cleanControlChars(item?.title, 140, false) || '线索 AI 工作台提醒';
  const body = cleanControlChars(item?.body, 280, true);
  const url = resolveNotificationUrl(item?.url, baseUrl);
  return [title, body, url ? `打开工作台：${url}` : ''].filter(Boolean).join('\n').slice(0, 900);
}

export async function detectFeishuReady({ force = false, execFileFn } = {}) {
  const useCache = !execFileFn;
  if (useCache && !force && feishuCache.value && Date.now() - feishuCache.at < FEISHU_CACHE_TTL_MS) {
    return feishuCache.value;
  }
  const runExec = execFileFn ?? execFileAsync;
  try {
    const res = await runExec('lark-cli', ['auth', 'status'], {
      shell: false,
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, LARK_CLI_NO_PROXY_WARN: '1' },
    });
    const parsed = parseJsonLoose(res?.stdout ?? '');
    const bot = parsed?.identities?.bot;
    const user = parsed?.identities?.user;
    const botReady = Boolean(bot?.available || bot?.status === 'ready');
    const openId = String(user?.openId ?? '').trim();
    const out = {
      ready: botReady,
      botReady,
      openId: OPEN_ID_RE.test(openId) ? openId : '',
      checkedAt: new Date().toISOString(),
    };
    if (useCache) feishuCache = { at: Date.now(), value: out };
    return out;
  } catch (err) {
    const out = {
      ready: false,
      botReady: false,
      openId: '',
      error: redactErrorText(err instanceof Error ? err.message : String(err)),
      checkedAt: new Date().toISOString(),
    };
    if (useCache) feishuCache = { at: Date.now(), value: out };
    return out;
  }
}

export function buildFeishuSendArgs(item, openId, baseUrl = '') {
  const cleanOpenId = String(openId ?? '').trim();
  if (!OPEN_ID_RE.test(cleanOpenId)) {
    throw new Error('飞书接收人 open_id 格式不合法');
  }
  const text = formatNotificationPlainText(item, baseUrl);
  const safeId = String(item?.id ?? '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 42);
  const idempotencyKey = `xsn-${safeId || Date.now().toString(36)}`.slice(0, 50);
  return {
    command: 'lark-cli',
    args: [
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      cleanOpenId,
      '--text',
      text,
      '--idempotency-key',
      idempotencyKey,
      '--format',
      'json',
    ],
    options: {
      shell: false,
      timeout: 12_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, LARK_CLI_NO_PROXY_WARN: '1' },
    },
  };
}

export function buildDesktopNotifyInvocation(item, { platform = process.platform, env = process.env, baseUrl = '' } = {}) {
  const safeTitle = cleanControlChars(item?.title, 140, false) || '线索 AI 工作台提醒';
  const bodyPart = cleanControlChars(item?.body, 220, false);
  const url = resolveNotificationUrl(item?.url, baseUrl);
  const safeBody = cleanControlChars(bodyPart || (url ? `点击查看：${url}` : '请打开工作台查看'), 240, false);

  if (platform === 'darwin') {
    const args = [];
    for (const line of MACOS_APPLESCRIPT_LINES) {
      args.push('-e', line);
    }
    args.push('--', safeBody, safeTitle);
    return {
      skipped: false,
      command: 'osascript',
      args,
      options: { shell: false, timeout: 8000 },
    };
  }

  if (platform === 'win32') {
    return {
      skipped: false,
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_POWERSHELL_NOTIFY],
      options: {
        shell: false,
        timeout: 10_000,
        env: {
          ...env,
          XIANSUO_NOTIFY_TITLE: safeTitle,
          XIANSUO_NOTIFY_BODY: safeBody,
        },
      },
    };
  }

  if (platform === 'linux') {
    if (!env?.DISPLAY && !env?.WAYLAND_DISPLAY) {
      return { skipped: true, reason: '无图形桌面会话，跳过系统桌面弹窗' };
    }
    return {
      skipped: false,
      command: 'notify-send',
      args: ['--', safeTitle, safeBody],
      options: { shell: false, timeout: 8000 },
    };
  }

  return { skipped: true, reason: `当前平台 ${platform} 暂不支持系统桌面弹窗` };
}

export function buildWebhookRequest(item, baseUrl = '') {
  const rawUrl = String(item?.webhookUrl ?? '').trim();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Webhook 地址格式不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Webhook 仅支持 http/https 协议');
  }

  const platform = String(item?.webhookPlatform || 'generic');
  const text = formatNotificationPlainText(item, baseUrl);
  const url = resolveNotificationUrl(item?.url, baseUrl);
  let body;
  if (platform === 'feishu_webhook') {
    body = { msg_type: 'text', content: { text } };
  } else if (platform === 'dingtalk') {
    body = { msgtype: 'text', text: { content: text } };
  } else if (platform === 'wecom') {
    body = { msgtype: 'text', text: { content: text } };
  } else {
    body = {
      id: String(item?.id ?? ''),
      kind: String(item?.kind ?? ''),
      taskId: String(item?.taskId ?? ''),
      stepId: String(item?.stepId ?? ''),
      title: cleanControlChars(item?.title, 140, false),
      body: cleanControlChars(item?.body, 280, true),
      url,
      createdAt: String(item?.createdAt ?? ''),
    };
  }

  return {
    url: parsed.toString(),
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  };
}

export async function deliverNotification(item, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const baseUrl = String(opts.baseUrl ?? '');
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const runExec = opts.execFileFn ?? execFileAsync;
  const runFetch = opts.fetchFn ?? fetch;

  const id = String(item?.id ?? '');
  const channels = item?.channels && typeof item.channels === 'object' ? item.channels : {};
  const wantFeishu = Boolean(channels.feishuBot);
  const wantDesktop = Boolean(channels.desktop);
  const wantWebhook = Boolean(channels.webhook && String(item?.webhookUrl ?? '').trim());

  if (!wantFeishu && !wantDesktop && !wantWebhook) {
    return { id, status: 'skipped', channels: [], error: '未启用任何通知通道', ...(dryRun ? { planned: {} } : {}) };
  }

  const succeeded = [];
  const errors = [];
  const planned = {};

  if (wantFeishu) {
    try {
      let openId = String(item?.feishuOpenId ?? '').trim();
      let feishuInfo = opts.feishuStatus ?? null;
      if (!openId) {
        if (!feishuInfo) {
          feishuInfo = dryRun && !opts.execFileFn
            ? { ready: true, botReady: true, openId: 'ou_dry_run_owner' }
            : await detectFeishuReady({ execFileFn: opts.execFileFn });
        }
        if (!feishuInfo?.ready) {
          throw new Error(feishuInfo?.error || '本机 lark-cli 机器人未就绪');
        }
        openId = String(feishuInfo.openId ?? '').trim();
      }
      const inv = buildFeishuSendArgs(item, openId, baseUrl);
      if (dryRun) {
        planned.feishuBot = { command: inv.command, args: inv.args, shell: inv.options.shell };
        succeeded.push('feishuBot');
      } else {
        const res = await runExec(inv.command, inv.args, inv.options);
        const parsed = parseJsonLoose(res?.stdout ?? '');
        if (parsed && parsed.ok === false) {
          throw new Error(parsed.error || parsed.msg || '飞书机器人发送返回失败');
        }
        succeeded.push('feishuBot');
      }
    } catch (err) {
      errors.push(`feishuBot:${redactErrorText(err instanceof Error ? err.message : String(err))}`);
    }
  }

  if (wantDesktop) {
    try {
      const inv = buildDesktopNotifyInvocation(item, { platform, env, baseUrl });
      if (inv.skipped) {
        errors.push(`desktop:${inv.reason}`);
      } else if (dryRun) {
        planned.desktop = {
          command: inv.command,
          args: inv.args,
          shell: inv.options.shell,
          ...(platform === 'win32'
            ? {
                envTitle: inv.options.env?.XIANSUO_NOTIFY_TITLE ?? '',
                envBody: inv.options.env?.XIANSUO_NOTIFY_BODY ?? '',
              }
            : {}),
        };
        succeeded.push('desktop');
      } else {
        await runExec(inv.command, inv.args, inv.options);
        succeeded.push('desktop');
      }
    } catch (err) {
      errors.push(`desktop:${redactErrorText(err instanceof Error ? err.message : String(err))}`);
    }
  }

  if (wantWebhook) {
    try {
      const req = buildWebhookRequest(item, baseUrl);
      if (dryRun) {
        planned.webhook = { method: req.method, body: req.body };
        succeeded.push('webhook');
      } else {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10_000);
        try {
          const res = await runFetch(req.url, {
            method: req.method,
            headers: req.headers,
            body: JSON.stringify(req.body),
            signal: ctrl.signal,
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          succeeded.push('webhook');
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (err) {
      errors.push(`webhook:${redactErrorText(err instanceof Error ? err.message : String(err))}`);
    }
  }

  const status = succeeded.length > 0 ? 'sent' : 'failed';
  return {
    id,
    status,
    channels: succeeded,
    error: errors.join('; ').slice(0, 240),
    ...(dryRun ? { planned } : {}),
  };
}
