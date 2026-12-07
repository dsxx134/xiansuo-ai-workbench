// 没登录的人一动手就弹出的登录窗。看示例不用登录；要把真实的事交给 AI、上传、保存、对话时才弹。
import { Link } from '@tanstack/react-router';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { WechatSignIn } from '@/cloud/WechatSignIn';
import { useAuth } from '@/lib/auth-context';

export function LoginDialog() {
  const { loginReason, closeLogin, mode } = useAuth();
  if (mode === 'local') return null;
  return (
    <Dialog open={loginReason !== null} onOpenChange={(open) => { if (!open) closeLogin(); }}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-md" data-testid="login-dialog">
        <DialogHeader className="text-center sm:text-center">
          <DialogTitle className="text-xl">{mode === 'wechat' ? '微信登录' : '先登录'}</DialogTitle>
          <DialogDescription>{loginReason}</DialogDescription>
        </DialogHeader>
        {mode === 'wechat'
          ? <WechatSignIn embedded onDone={closeLogin} />
          : <Button asChild className="w-full"><Link to="/auth" onClick={closeLogin}>去登录</Link></Button>}
      </DialogContent>
    </Dialog>
  );
}
