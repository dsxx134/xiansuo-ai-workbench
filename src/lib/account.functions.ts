import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { currentAccount, signOutAccount } from './account.server';
import { signInWithWechatCode } from '@/cloud/wechat-login.server';

// 自己服务器 / 本机模式下的账号：当前是谁、公众号验证码登录、退出。
export const getAccount = createServerFn({ method: 'GET' }).handler(async () => currentAccount());
export const wechatSignIn = createServerFn({ method: 'POST' }).inputValidator((d) => z.object({ code: z.string().regex(/^\d{6}$/, '请输入 6 位数字验证码') }).parse(d)).handler(async ({ data }) => signInWithWechatCode(data.code));
export const signOut = createServerFn({ method: 'POST' }).handler(async () => { await signOutAccount(); return { ok: true }; });
