import { createFileRoute,Link,useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { supabase } from '@/integrations/supabase/client';
import { lovable } from '@/integrations/lovable';
import { LovableMark } from '@lovable.dev/cloud-auth-js/react';
import { useAuth } from '@/lib/auth-context';
import { WechatSignIn } from '@/cloud/WechatSignIn';
import { oauthReturnPath } from '@/lib/oauth-return-path';
export const Route=createFileRoute('/auth')({validateSearch:(s:Record<string,unknown>):{next?:string}=>(typeof s['next']==='string'?{next:s['next']}:{}),head:()=>({meta:[{title:'登录 · 线索 AI'},{name:'description',content:'登录后保存你的任务、笔记和成果。'},{property:'og:title',content:'登录 · 线索 AI'},{property:'og:description',content:'个人任务与成果只对本人可见。'},{property:'og:type',content:'website'},{name:'twitter:card',content:'summary'}]}),component:AuthPage});
function AuthPage(){const {mode}=useAuth();return mode==='cloud'?<CloudAuth/>:<SelfHostedAuth/>;}
function CloudAuth(){const {user}=useAuth();const nav=useNavigate();
 // next：登录后要回去的站内地址（例如外部 Agent 的授权确认页），各种登录方式都带着它。
 const search=Route.useSearch();const next=oauthReturnPath(search.next);const back=()=>{window.location.assign(next);};const returnUrl=next==='/'?window.location.origin:new URL('/auth?next='+encodeURIComponent(next),window.location.origin).href;
 useEffect(()=>{if(user&&next!=='/')window.location.replace(next);},[user,next]);const [mode,setMode]=useState<'login'|'signup'|'reset'>('login');const [email,setEmail]=useState('');const [password,setPassword]=useState('');const [busy,setBusy]=useState(false);const [message,setMessage]=useState('');
 const social=async(provider:'google'|'lovable')=>{setBusy(true);setMessage('');try{const r=await lovable.auth.signInWithOAuth(provider,{redirect_uri:returnUrl});if(r.error)throw new Error(r.error.message);if(!r.redirected){if(next!=='/')back();else await nav({to:'/'});}}catch(e){setMessage(e instanceof Error?e.message:'登录未完成，请重试');}finally{setBusy(false);}};
 const submit=async(e:React.FormEvent)=>{e.preventDefault();setBusy(true);setMessage('');try{if(mode==='reset'){const r=await supabase.auth.resetPasswordForEmail(email,{redirectTo:window.location.origin+'/reset-password'});if(r.error)throw r.error;setMessage('重设密码链接已发送，请检查邮箱及垃圾邮件。');}else if(mode==='signup'){const r=await supabase.auth.signUp({email,password,options:{emailRedirectTo:returnUrl}});if(r.error)throw r.error;if(r.data.session){if(next!=='/')back();else await nav({to:'/'});}else setMessage('请到邮箱点击验证链接，验证后才能登录。');}else{const r=await supabase.auth.signInWithPassword({email,password});if(r.error)throw r.error;if(next!=='/')back();else await nav({to:'/'});}}catch(e){setMessage(e instanceof Error?e.message:'未完成，请重试');}finally{setBusy(false);}};
 if(user)return <div className="mx-auto max-w-lg px-8 py-20"><h1 className="text-3xl font-semibold">你已登录</h1><p className="mt-3 text-muted-foreground">个人任务与成果将保存到云端。</p><Button asChild className="mt-6"><Link to="/">回工作台</Link></Button></div>;
 return <div className="mx-auto max-w-md px-8 py-16"><p className="text-sm text-primary">线索 AI · 一人公司工作台</p><h1 className="mt-2 text-3xl font-semibold">{mode==='signup'?'创建账户':mode==='reset'?'重设密码':'把进度留给下一次'}</h1><p className="mt-3 text-sm text-muted-foreground">登录后保存任务、SOP和成果，只对你可见。</p>
 <div className="mt-8 space-y-3"><Button variant="outline" disabled={busy} onClick={()=>void social('google')} className="w-full bg-white text-[#1F1F1F] border-[#747775]"><svg aria-hidden="true" className="size-[18px]" viewBox="0 0 24 24"><path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/><path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/><path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/></svg>使用 Google 继续</Button><Button variant="outline" disabled={busy} onClick={()=>void social('lovable')} className="w-full"><LovableMark className="size-[18px]"/>使用 Lovable 继续</Button></div>
 <div className="my-6 text-center text-xs text-muted-foreground">或使用邮箱</div><form onSubmit={submit} className="space-y-4"><label className="block text-sm">邮箱<Input type="email" required value={email} onChange={e=>setEmail(e.target.value)} autoComplete="email" className="mt-2"/></label>{mode!=='reset'&&<label className="block text-sm">密码<Input type="password" required minLength={8} value={password} onChange={e=>setPassword(e.target.value)} autoComplete={mode==='signup'?'new-password':'current-password'} className="mt-2"/></label>}<Button disabled={busy} className="w-full">{busy?'正在处理…':mode==='signup'?'注册':mode==='reset'?'发送重设链接':'登录'}</Button></form>
 {message&&<p role="alert" className="mt-4 rounded-lg bg-muted p-3 text-sm">{message}</p>}<div className="mt-5 flex justify-between text-sm text-primary"><button onClick={()=>{setMode(mode==='signup'?'login':'signup');setMessage('');}}>{mode==='signup'?'已有账户，登录':'创建账户'}</button><button onClick={()=>{setMode('reset');setMessage('');}}>忘记密码</button></div><Link to="/" className="mt-8 block text-center text-sm text-muted-foreground">先体验示例工作台</Link></div>;
}

// 自己的服务器 / 本机：本机模式不用登录；公众号登录是云端版的部分。
function SelfHostedAuth(){
 const {user,mode}=useAuth();const nav=useNavigate();const search=Route.useSearch();const next=oauthReturnPath(search.next);
 const finish=()=>{if(next!=='/')window.location.assign(next);else void nav({to:'/'});};
 useEffect(()=>{if(user&&next!=='/')window.location.replace(next);},[user,next]);
 if(user)return <div className="mx-auto max-w-lg px-8 py-20"><h1 className="text-3xl font-semibold">{mode==='local'?'本机模式，不用登录':'你已登录'}</h1><p className="mt-3 text-muted-foreground">{mode==='local'?'任务、SOP 和成果都保存在这台电脑的数据库里。':'任务、SOP 和成果只对你可见。'}</p><Button asChild className="mt-6"><Link to="/">回工作台</Link></Button></div>;
 return (
  <Dialog open onOpenChange={(open)=>{if(!open)void nav({to:'/'});}}>
   <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-md" data-testid="auth-modal">
    <DialogHeader className="text-center sm:text-center">
     <DialogTitle className="text-xl">微信登录</DialogTitle>
     <DialogDescription>登录后保存你的任务、SOP 和成果</DialogDescription>
    </DialogHeader>
    <WechatSignIn embedded onDone={finish}/>
   </DialogContent>
  </Dialog>
 );
}
