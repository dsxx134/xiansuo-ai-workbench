import { useState, type ReactNode } from "react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

// 所有删除都走这一个确认窗口：写明会一起删掉什么、保留什么；清空类的要原样输入确认文字。
export function ConfirmDelete({ trigger, title, children, word, action = "删除", onConfirm, open, onOpenChange }: {
  trigger?: ReactNode; title: string; children: ReactNode; word?: string; action?: string;
  onConfirm: () => Promise<boolean>; open?: boolean; onOpenChange?: (open: boolean) => void;
}) {
  const [inner, setInner] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const shown = open ?? inner;
  const set = (v: boolean) => { if (busy) return; setTyped(""); (onOpenChange ?? setInner)(v); };
  return (
    <AlertDialog open={shown} onOpenChange={set}>
      {trigger && <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>}
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild><div className="space-y-2 text-sm text-muted-foreground">{children}</div></AlertDialogDescription>
        </AlertDialogHeader>
        {word && <label className="block text-sm">请输入「{word}」确认
          <input aria-label="输入确认文字" value={typed} onChange={(e) => setTyped(e.target.value)} className="mt-1.5 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm" autoComplete="off" />
        </label>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>不删了</AlertDialogCancel>
          <Button variant="destructive" disabled={busy || (!!word && typed.trim() !== word)} onClick={async () => { setBusy(true); const ok = await onConfirm().catch(() => false); setBusy(false); if (ok) { setTyped(""); (onOpenChange ?? setInner)(false); } }}>{busy ? "正在删除…" : action}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
