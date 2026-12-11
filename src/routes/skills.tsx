import { TuningCard } from "@/components/workbench/TuningCard";
import { WorkbenchAuditBanner } from "@/components/workbench/WorkbenchAuditCard";
import { createFileRoute } from "@tanstack/react-router";
import { ScrollText } from "lucide-react";
import { SkillsBoard } from "@/components/workbench/SkillsBoard";
import { PageHeader } from "@/components/workbench/bits";
import { useAuth } from "@/lib/auth-context";
import { useWorkbench } from "@/lib/workbench-store";

export const Route = createFileRoute("/skills")({
  head: () => ({
    meta: [
      { title: "Skill · 线索 AI" },
      { name: "description", content: "管理给 AI 的做事规范：上传或粘贴 Skill 说明，在业务 SOP 的步骤里引用。" },
      { property: "og:title", content: "Skill · 线索 AI" },
      { property: "og:description", content: "管理给 AI 的做事规范：上传或粘贴 Skill 说明，在业务 SOP 的步骤里引用。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: SkillsPage,
});

function SkillsPage() {
  const wb = useWorkbench();
  const { askLogin } = useAuth();
  return (
    <div className="mx-auto max-w-4xl px-3.5 pb-24 pt-4 sm:px-5 sm:pt-6 md:px-8">
      <PageHeader icon={ScrollText} title="Skill" hint="给 AI 的做事规范。业务 SOP 的每一步可以引用一个，AI 按它的说明做；只读说明，不运行脚本。" />
      {wb.userId && <WorkbenchAuditBanner board="skill" />}
      <TuningCard target="skill" />
      {!wb.userId ? (
        <p className="mt-8 rounded-2xl border border-dashed border-border p-6 text-sm text-muted-foreground"><button type="button" onClick={() => askLogin("登录后可以保存和使用 Skill")} className="text-primary hover:underline">登录</button>后可以保存自己的 Skill，并在业务 SOP 里引用。</p>
      ) : <div className="mt-6"><SkillsBoard /></div>}
    </div>
  );
}
