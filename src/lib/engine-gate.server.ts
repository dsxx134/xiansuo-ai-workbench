// 服务端单点主 AI 引擎总闸（防线 ①）：
// 当账号主 AI 引擎已切为「Antigravity App 接管」时，所有内置模型路由在调用 DeepSeek 前必须经过此处校验；
// 除非请求携带用户显式单次点击产生的 allowBuiltinFallback: true，否则后端直接硬拦截，彻底消灭前端竞态或漏覆盖导致的静默回退。
import type { Db } from './caller.server';
import { formatEngineModelLabel, isPrimaryDeviceEngine } from './device-bridge';
import { readKb } from './kb-settings.server';
import { log } from './log.server';

export type BuiltinGateResult =
  | { allowed: true; engineLabel: string }
  | { allowed: false; status: 409; message: string; engineLabel: string };

export async function checkBuiltinExecutionGate(
  db: Db,
  opts: { allowBuiltinFallback?: boolean | undefined; isSample?: boolean | undefined; route?: string },
): Promise<BuiltinGateResult> {
  if (opts.isSample) {
    return { allowed: true, engineLabel: '示例演示' };
  }
  const kb = await readKb(db);
  const pe = kb.bridge.primaryEngine;
  if (isPrimaryDeviceEngine(pe) && !opts.allowBuiltinFallback) {
    const label = `Antigravity · ${formatEngineModelLabel(pe.model)}`;
    log('info', 'engine.silent_fallback_blocked', {
      route: opts.route ?? 'unknown',
      model: pe.model,
      strictNoFallback: pe.strictNoFallback,
    });
    return {
      allowed: false,
      status: 409,
      engineLabel: label,
      message: `主 AI 引擎已锁定为 ${label}，服务端已拦截内置 DeepSeek 静默调用；请等待桌面 Antigravity 执行，或手动点击「仅这次改用内置 DeepSeek」。`,
    };
  }
  return {
    allowed: true,
    engineLabel: opts.allowBuiltinFallback ? '内置 DeepSeek（单次手动）' : '内置 DeepSeek',
  };
}
