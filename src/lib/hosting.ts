// 运行方式：cloud = Lovable Cloud 账号；wechat = 自己的服务器 + 公众号验证码登录；local = 本机单人使用，不用登录。
// 浏览器端读构建时的 VITE_AUTH_MODE，服务端读运行时的 AUTH_MODE，两者要设成同一个值。
export type AuthMode = 'cloud' | 'wechat' | 'local';
const pick = (v: unknown): AuthMode => (v === 'wechat' || v === 'local' ? v : 'cloud');
export const CLIENT_AUTH_MODE: AuthMode = pick(import.meta.env['VITE_AUTH_MODE']);
export const serverAuthMode = (): AuthMode => pick(process.env['AUTH_MODE']);
export const WECHAT_ACCOUNT_NAME: string = typeof import.meta.env['VITE_WECHAT_ACCOUNT'] === 'string' ? import.meta.env['VITE_WECHAT_ACCOUNT'] : '';
export const WECHAT_QR_URL: string = typeof import.meta.env['VITE_WECHAT_QR'] === 'string' ? import.meta.env['VITE_WECHAT_QR'] : '';
export interface Account { id: string; email?: string | undefined }
