// 开源版不含公众号登录（那是云端版的部分）。本机单人使用请设 AUTH_MODE=local。
import type { Account } from '@/lib/hosting';
export async function signInWithWechatCode(_code: string): Promise<Account & { previewToken?: string }> { throw new Error('开源版不含公众号登录'); }
