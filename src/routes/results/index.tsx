import { createFileRoute, redirect } from "@tanstack/react-router";
// “成果中心”已并入任务清单：成果挂在做出它的那件任务下面。旧地址跳过去。
export const Route = createFileRoute("/results/")({ beforeLoad: () => { throw redirect({ to: "/tasks", replace: true }); } });
