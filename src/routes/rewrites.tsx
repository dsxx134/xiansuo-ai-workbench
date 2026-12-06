import { createFileRoute, redirect } from '@tanstack/react-router';
// “笔记优化”不再是独立入口：改稿已并入每份成果的“让 AI 改”。旧地址跳到任务清单。
export const Route = createFileRoute('/rewrites')({ beforeLoad: () => { throw redirect({ to: '/tasks', replace: true }); } });
