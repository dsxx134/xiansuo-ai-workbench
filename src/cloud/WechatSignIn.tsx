// 开源版不含公众号登录（那是云端版的部分）。本机单人使用请设 AUTH_MODE=local 和 VITE_AUTH_MODE=local。
export function WechatSignIn(_props: { embedded?: boolean; onDone?: () => void }) {
  return <div className="mx-auto max-w-md px-8 py-16"><h1 className="text-2xl font-semibold">这个版本没有登录页</h1><p className="mt-3 text-sm text-muted-foreground">开源版是本机单人使用：把 AUTH_MODE 和 VITE_AUTH_MODE 都设为 local 后重新构建。</p></div>;
}
