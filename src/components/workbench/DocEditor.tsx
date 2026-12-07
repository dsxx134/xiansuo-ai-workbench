import { useEffect } from "react";
import { EditorContent, Extension, useEditor, type Editor } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Bold, Heading2, Heading3, List, ListChecks, ListOrdered, Quote, Redo2, Table, Undo2 } from "lucide-react";

const PLACEHOLDER_RE = /【待补充[^】]*】/g;
const placeholderKey = new PluginKey("placeholderHighlight");

// 纯视觉装饰：只把正文里的【待补充…】包上高亮样式，不改文档节点、不影响复制和 Markdown 保存。
const PlaceholderHighlight = Extension.create({
  name: "placeholderHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: placeholderKey,
        props: {
          decorations(state) {
            const decos: Decoration[] = [];
            state.doc.descendants((node, pos) => {
              if (!node.isText || !node.text || !node.text.includes("【待补充")) return;
              PLACEHOLDER_RE.lastIndex = 0;
              let m: RegExpExecArray | null;
              while ((m = PLACEHOLDER_RE.exec(node.text)) !== null) {
                decos.push(Decoration.inline(pos + m.index, pos + m.index + m[0].length, { class: "doc-placeholder", "data-testid": "placeholder-mark" }));
              }
            });
            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ];
  },
});

// 文档区的编辑器本体（Tiptap，MIT）。只在浏览器里加载；存取的都是带格式标记的纯文字，数据库结构不用变。
const extensions = [StarterKit.configure({ link: { openOnClick: false } }), TaskList, TaskItem.configure({ nested: true }), TableKit.configure({ table: { resizable: false } }), Markdown.configure({ markedOptions: { gfm: true, breaks: true } }), PlaceholderHighlight];

function Tool({ label, on, active, children }: { label: string; on: () => void; active?: boolean; children: React.ReactNode }) {
  return <button type="button" title={label} aria-label={label} aria-pressed={!!active} onMouseDown={(e) => e.preventDefault()} onClick={on} className={`rounded-md p-1.5 hover:bg-muted ${active ? "bg-primary-soft text-primary" : "text-muted-foreground"}`}>{children}</button>;
}
function Toolbar({ editor }: { editor: Editor }) {
  const c = () => editor.chain().focus();
  return (
    <div role="toolbar" aria-label="排版工具" className="sticky top-0 z-10 flex flex-wrap items-center gap-0.5 border-b border-border bg-card/95 px-2 py-1.5">
      <Tool label="加粗" active={editor.isActive("bold")} on={() => c().toggleBold().run()}><Bold className="size-4" /></Tool>
      <Tool label="大标题" active={editor.isActive("heading", { level: 2 })} on={() => c().toggleHeading({ level: 2 }).run()}><Heading2 className="size-4" /></Tool>
      <Tool label="小标题" active={editor.isActive("heading", { level: 3 })} on={() => c().toggleHeading({ level: 3 }).run()}><Heading3 className="size-4" /></Tool>
      <Tool label="列表" active={editor.isActive("bulletList")} on={() => c().toggleBulletList().run()}><List className="size-4" /></Tool>
      <Tool label="编号列表" active={editor.isActive("orderedList")} on={() => c().toggleOrderedList().run()}><ListOrdered className="size-4" /></Tool>
      <Tool label="待办清单" active={editor.isActive("taskList")} on={() => c().toggleTaskList().run()}><ListChecks className="size-4" /></Tool>
      <Tool label="引用" active={editor.isActive("blockquote")} on={() => c().toggleBlockquote().run()}><Quote className="size-4" /></Tool>
      <Tool label="插入表格" on={() => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}><Table className="size-4" /></Tool>
      <span className="mx-1 h-4 w-px bg-border" />
      <Tool label="撤销" on={() => c().undo().run()}><Undo2 className="size-4" /></Tool>
      <Tool label="重做" on={() => c().redo().run()}><Redo2 className="size-4" /></Tool>
    </div>
  );
}

export default function DocEditor({ value, editable, onChange, label, compact }: { compact: boolean; value: string; editable: boolean; onChange?: (markdown: string) => void; label: string }) {
  const editor = useEditor({
    extensions, content: value, contentType: "markdown", editable, immediatelyRender: false,
    editorProps: { attributes: { class: "doc-prose outline-hidden", "aria-label": label } },
    onUpdate: ({ editor: e }) => onChange?.(e.getMarkdown()),
  });
  useEffect(() => { editor?.setEditable(editable); }, [editor, editable]);
  // 只读时内容跟着外面变（例如保存后、切到另一份）；编辑中不打断正在写的内容。
  useEffect(() => { if (editor && !editable && editor.getMarkdown() !== value) editor.commands.setContent(value, { contentType: "markdown", emitUpdate: false }); }, [editor, editable, value]);
  const pad = compact ? (editable ? "p-3" : "px-3 py-1") : "p-6";
  if (!editor) return <div className={`doc-prose whitespace-pre-wrap ${pad}`}>{value}</div>;
  return <>{editable && <Toolbar editor={editor} />}<EditorContent editor={editor} className={pad} /></>;
}
