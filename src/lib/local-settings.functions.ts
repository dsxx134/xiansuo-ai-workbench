// 本机版模型配置的服务端函数：强制校验本机模式 + 回环来源 + 当前身份。
import { createServerFn } from '@tanstack/react-start';
import { getRequest, setResponseHeader } from '@tanstack/react-start/server';
import { z } from 'zod';
import { requireUser } from './require-user';

const providerSchema = z.enum(['deepseek', 'openai_compat', 'custom']);
const modelInputSchema = z.object({
  provider: providerSchema,
  baseUrl: z.string().trim().min(1, '请填写接口地址').max(300),
  model: z.string().trim().min(1, '请填写模型名称').max(120),
  apiKey: z.string().trim().min(1, '请填写 API Key').max(400),
});

async function assertLocalLoopback() {
  try { setResponseHeader('cache-control', 'no-store'); } catch { /* ignore */ }
  const { serverAuthMode } = await import('./hosting');
  const { localRequestAllowed } = await import('./caller.server');
  if (serverAuthMode() !== 'local') throw new Error('仅本机版支持在工作台内配置模型。');
  if (!localRequestAllowed(getRequest())) throw new Error('仅允许从本机访问此设置。');
}

export const getLocalModelStatusFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async () => {
    try { setResponseHeader('cache-control', 'no-store'); } catch { /* ignore */ }
    const { getLocalModelStatus } = await import('./local-model-config.server');
    return getLocalModelStatus();
  });

export const testLocalModelFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => modelInputSchema.parse(d))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const { testLocalModelConfig } = await import('./local-model-config.server');
    return testLocalModelConfig(data);
  });

export const saveLocalModelFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => modelInputSchema.extend({ testToken: z.string().min(1, '请先测试连接通过后再保存') }).parse(d))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const { saveLocalModelConfig } = await import('./local-model-config.server');
    return saveLocalModelConfig(data, data.testToken);
  });

export const clearLocalModelFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async () => {
    await assertLocalLoopback();
    const { clearLocalModelConfig } = await import('./local-model-config.server');
    return clearLocalModelConfig();
  });