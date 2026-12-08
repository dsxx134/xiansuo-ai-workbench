import { createFileRoute, redirect } from "@tanstack/react-router";

// 确认理解已经并进任务页当第 0 步；旧地址直接跳过去。
export const Route = createFileRoute("/tasks/$id/confirm")({
  beforeLoad: ({ params }) => { throw redirect({ to: "/tasks/$id", params: { id: params.id }, replace: true }); },
});
