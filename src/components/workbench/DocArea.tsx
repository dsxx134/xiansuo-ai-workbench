import { ClientOnly } from "@tanstack/react-router";
import { Suspense, lazy } from "react";

const DocEditor = lazy(() => import("./DocEditor"));
const PLACEHOLDER_RE = /(【待补充[^】]*】)/g;

// 把正文里的【待补充…】用醒目底色标出，方便一眼看到缺口；只影响显示，不改动原文字。
export function PlaceholderText({ text }: { text: string }) {
  if (!text.includes("【待补充")) return <>{text}</>;
  return (
    <>
      {text.split(PLACEHOLDER_RE).map((part, i) =>
        part.startsWith("【待补充") && part.endsWith("】")
          ? <mark key={i} className="doc-placeholder" data-testid="placeholder-mark">{part}</mark>
          : <span key={i}>{part}</span>
      )}
    </>
  );
}

// 文档区：成果、成果卡、知识库文件都用它。阅读和编辑是同一个区域，标题、列表、表格按文档排版显示。
// 编辑器加载出来之前（以及服务端首屏）先显示原文字，内容不会缺。
export function DocArea({ value, editable = false, onChange, label = "文档内容", className = "", compact = false }: { compact?: boolean; value: string; editable?: boolean; onChange?: (markdown: string) => void; label?: string; className?: string }) {
  const plain = <div className={`doc-prose whitespace-pre-wrap ${compact ? "p-3" : "p-6"}`}><PlaceholderText text={value} /></div>;
  return (
    <div data-testid="doc-area" className={`overflow-hidden border bg-card ${compact ? "rounded-lg text-sm" : "rounded-xl"} ${!editable && compact ? "border-transparent bg-transparent" : ""} ${editable ? "border-primary/50 ring-2 ring-primary/10" : "border-border"} ${className}`}>
      <ClientOnly fallback={plain}><Suspense fallback={plain}><DocEditor value={value} editable={editable} {...(onChange ? { onChange } : {})} label={label} compact={compact} /></Suspense></ClientOnly>
    </div>
  );
}
