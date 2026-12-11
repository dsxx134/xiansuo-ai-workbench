// 统一 L3 认知路由器（修订 ADR 0001）：
// 1. 当主 AI 引擎为 Antigravity App 且设备在线时，优先通过 Bridge 派发 l3_json 给桌面 Gemini 4 Neon 执行；
// 2. 当设备离线/超时且「禁止静默回退 DeepSeek 锁（strictNoFallback）」开启时，绝不静默调用 DeepSeek，返回明确的 deferred 态；
// 3. 当锁关闭、或用户显式点击单次改用 DeepSeek（allowBuiltinFallback: true）、或主引擎本身是内置 DeepSeek 时，走内置 askJson 并打上清晰来源标，且在未配内置密钥时优雅降级而非 400 直崩。
import type { Caller } from './caller.server';
import {
  formatEngineModelLabel,
  isDeviceOnline,
  isPrimaryDeviceEngine,
  isStrictAntigravityLock,
} from './device-bridge';
import { readKb } from './kb-settings.server';
import { log } from './log.server';
import { askJson, ModelError, type AskJson, type ModelImage } from './model.server';

export type L3RunResult<T> =
  | { ok: true; data: T; engine: 'antigravity' | 'deepseek'; engineLabel: string }
  | { ok: false; deferred: boolean; reason: string; engineLabel: string };

export function buildL3BridgeUserPayload(user: unknown, images?: readonly ModelImage[]): unknown {
  if (!images?.length) return user;
  return {
    __l3_envelope: true,
    payload: user,
    images: images.map((im) => ({ name: im.name, dataUrl: im.dataUrl })),
  };
}

export function describeL3ParseError(error: unknown): string {
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray(error.issues)) {
    return (error.issues as { path?: unknown[]; message?: string }[])
      .slice(0, 8)
      .map((i) => `${(i.path ?? []).join('.') || '(根)'}：${i.message ?? '不符合要求'}`)
      .join('；');
  }
  return error instanceof Error ? error.message : '无法解析为符合要求的 JSON 对象';
}

export function buildL3RepairRequest(
  opts: { system: string; user: unknown; images?: readonly ModelImage[] | undefined },
  previousRaw: string,
  reason: string,
): { system: string; user: unknown } {
  return {
    system: `${opts.system}\n\n【格式修正重试（仅此一次）】你上一次输出未能通过 JSON/Schema 校验，原因：${reason}。请保留原有正确业务判断，只修正格式与字段结构问题，严格只输出一个符合 JSON Schema 的合法 JSON 对象，不要输出任何额外解释或 Markdown 围栏。`,
    user: buildL3BridgeUserPayload(
      {
        原始输入: opts.user,
        上次不合格输出: previousRaw.slice(0, 6000),
        格式错误原因: reason,
      },
      opts.images,
    ),
  };
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) return JSON.parse(fenced[1].trim());
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('返回内容不是合法 JSON');
  }
}

export async function runL3Json<T>(
  caller: Caller,
  opts: AskJson<T> & { timeoutMs?: number | undefined; allowBuiltinFallback?: boolean | undefined },
): Promise<L3RunResult<T>> {
  const kb = await readKb(caller.db).catch(() => null);
  const pe = kb?.bridge.primaryEngine;

  // 1. 主引擎是 Antigravity 接管：设备在线优先派发桌面 Gemini 4 Neon
  if (pe && isPrimaryDeviceEngine(pe) && !opts.allowBuiltinFallback) {
    const label = `Antigravity · ${formatEngineModelLabel(pe.model)}`;
    try {
      const {
        bridgeSupported,
        consumeL3JobResult,
        dispatchL3JsonToDevice,
        getPublicBridgeState,
        waitForBridgeJobCompletion,
      } = await import('./bridge.server');
      if (bridgeSupported()) {
        const pub = await getPublicBridgeState(caller);
        const byId = pe.deviceId ? pub.devices.find((d) => d.id === pe.deviceId) : undefined;
        const byHost = pe.deviceHostname
          ? pub.devices.find((d) => d.hostname.toLowerCase() === pe.deviceHostname.toLowerCase())
          : undefined;
        const byOnlineAgy = pub.devices.find(
          (d) => isDeviceOnline(d) && (d.sidecarMode || d.agents.some((a) => a.id === 'agy-app')),
        );
        const active = [byId, byHost, byOnlineAgy].find((d) => d && isDeviceOnline(d));
        if (active && isDeviceOnline(active)) {
          const timeoutMs = opts.timeoutMs ?? 45_000;
          const { job } = await dispatchL3JsonToDevice(caller, {
            name: opts.name,
            system: opts.system,
            user: buildL3BridgeUserPayload(opts.user, opts.images),
            schema: opts.schema,
            model: pe.model,
          });
          const settled = await waitForBridgeJobCompletion(caller, job.id, timeoutMs);
          if (settled?.status === 'done') {
            const raw = consumeL3JobResult(job.id) ?? settled.resultSummary;
            if (raw.trim()) {
              try {
                const parsed = opts.parse(extractJsonObject(raw));
                log('info', 'l3.antigravity_ok', { call: opts.name, model: pe.model });
                return { ok: true, data: parsed, engine: 'antigravity', engineLabel: label };
              } catch (parseErr) {
                // 仅在返回非法 JSON 或 Schema 校验失败时执行唯一一次确定性格式修复重试
                const reason = describeL3ParseError(parseErr);
                log('warn', 'l3.antigravity_format_retry', {
                  call: opts.name,
                  model: pe.model,
                  reason: reason.slice(0, 200),
                });
                const repairReq = buildL3RepairRequest(opts, raw, reason);
                const { job: repairJob } = await dispatchL3JsonToDevice(caller, {
                  name: `${opts.name}:repair`,
                  system: repairReq.system,
                  user: repairReq.user,
                  schema: opts.schema,
                  model: pe.model,
                });
                const repairSettled = await waitForBridgeJobCompletion(caller, repairJob.id, timeoutMs);
                if (repairSettled?.status === 'done') {
                  const repairRaw = consumeL3JobResult(repairJob.id) ?? repairSettled.resultSummary;
                  if (repairRaw.trim()) {
                    const repairedParsed = opts.parse(extractJsonObject(repairRaw));
                    log('info', 'l3.antigravity_ok', { call: opts.name, model: pe.model, repaired: true });
                    return { ok: true, data: repairedParsed, engine: 'antigravity', engineLabel: label };
                  }
                }
                log('warn', 'l3.antigravity_repair_failed', {
                  call: opts.name,
                  model: pe.model,
                  status: repairSettled?.status ?? 'timeout',
                });
              }
            }
          } else {
            log('warn', 'l3.antigravity_timeout_or_fail', { call: opts.name, status: settled?.status ?? 'timeout' });
          }
        }
      }
    } catch (e) {
      log('warn', 'l3.antigravity_error', { call: opts.name, error: e instanceof Error ? e.message.slice(0, 160) : 'unknown' });
    }

    // 锁死防回退：不偷偷走 DeepSeek
    if (isStrictAntigravityLock(pe)) {
      return {
        ok: false,
        deferred: true,
        reason: `${label} 当前离线或繁忙（已开启禁止静默回退锁），上线后再试或手动点「仅这次改用内置 DeepSeek」`,
        engineLabel: `等待 ${label}`,
      };
    }
  }

  // 2. 允许走内置 DeepSeek（主引擎本来就是内置，或机主放行了回退 / 点击单次改用）
  try {
    const data = await askJson({ ...opts, ownerId: opts.ownerId ?? caller.userId });
    const engineLabel =
      pe && isPrimaryDeviceEngine(pe)
        ? opts.allowBuiltinFallback
          ? '内置 DeepSeek（单次手动）'
          : '内置 DeepSeek（离线回退）'
        : '内置 DeepSeek';
    return { ok: true, data, engine: 'deepseek', engineLabel };
  } catch (e) {
    if (e instanceof ModelError && e.status === 400) {
      return {
        ok: false,
        deferred: false,
        reason: e.message,
        engineLabel: '未配置内置模型',
      };
    }
    throw e;
  }
}
