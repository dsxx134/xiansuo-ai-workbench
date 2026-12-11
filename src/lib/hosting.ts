// 运行方式：cloud = Lovable Cloud 账号；wechat = 自己的服务器 + 公众号验证码登录；local = 本机单人使用，不用登录。
// 浏览器端读构建时的 VITE_AUTH_MODE，服务端读运行时的 AUTH_MODE，两者要设成同一个值。
// 业务门控请优先使用 ./edition 的 EditionCapabilities（clientCapabilities / serverCapabilities）。
export type AuthMode = 'cloud' | 'wechat' | 'local';
const pick = (v: unknown): AuthMode => (v === 'wechat' || v === 'local' ? v : 'cloud');
export const CLIENT_AUTH_MODE: AuthMode = pick(import.meta.env['VITE_AUTH_MODE']);
export const serverAuthMode = (): AuthMode => pick(process.env['AUTH_MODE']);
export const clientAuthMode = (): AuthMode => CLIENT_AUTH_MODE;
export type { EditionCapabilities } from './edition';
export const WECHAT_ACCOUNT_NAME: string = typeof import.meta.env['VITE_WECHAT_ACCOUNT'] === 'string' ? import.meta.env['VITE_WECHAT_ACCOUNT'] : '';
export const WECHAT_QR_URL: string = typeof import.meta.env['VITE_WECHAT_QR'] === 'string' ? import.meta.env['VITE_WECHAT_QR'] : '';
export interface Account { id: string; email?: string | undefined }
// 对外的正式网址（如 https://你的域名），构建时写入；公众号登录方式下，外部 Agent 授权用它做签发方。
export const PUBLIC_ORIGIN: string = typeof import.meta.env['VITE_PUBLIC_URL'] === 'string' ? import.meta.env['VITE_PUBLIC_URL'].replace(/\/+$/, '') : '';
export const MCP_PATH = '/mcp';
