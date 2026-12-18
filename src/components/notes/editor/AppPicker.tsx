// The `/` menu's App choice (A9): pick one of the person's locked apps to put
// in the page as an app block. The block holds only a reference; the app's
// view and tools stay the person's until they publish the page.

import { useEffect } from "react";
import { AppWindow } from "lucide-react";
import { loadApps, usePersonalApps } from "../../../apps/store";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { RowButton } from "@/components/ui/row";
import { accessSummary } from "../../personalAppShared";

/** A fresh block id for an app: its own id and four random letters, never the `app-<n>` form. */
export function newAppBlockId(appId: string, random: () => number = Math.random): string {
  const letters = Array.from({ length: 4 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(random() * 26)]).join("");
  // A block id may not start with `app-` or `html-` (positional ids take
  // those), so every such leading word goes: `app-html-x` and `app` too.
  let base = appId;
  while (/^(app|html)(-|$)/.test(base)) base = base.replace(/^(app|html)-?/, "");
  return `${base.slice(0, 40) || "block"}-${letters}`;
}

/** The fence an app block is written as. */
export function appBlockFence(appId: string, blockId: string): { language: string; text: string } {
  return { language: `app id=${blockId}`, text: JSON.stringify({ app: appId }) };
}

export function AppPicker({ open, onPick, onClose }: { open: boolean; onPick: (appId: string) => void; onClose: () => void }) {
  const apps = usePersonalApps().filter(entry => entry.enabled);
  useEffect(() => {
    if (open) void loadApps();
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogPopup aria-label="Add an app" className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add an app</DialogTitle>
          <DialogDescription>It runs here with your connection. People you share the page with get its view, never your sign-ins.</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-80 flex-col gap-0.5 overflow-y-auto px-2 pb-3">
          {apps.length === 0 ? (
            <p className="px-4 py-3 text-ui text-muted-foreground">You have no apps turned on yet. Build one in a chat, then add it here.</p>
          ) : (
            apps.map(({ app }) => (
              <RowButton key={app.id} size="lg" onClick={() => onPick(app.id)} className="items-start text-left">
                <AppWindow aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block truncate text-ui font-medium text-foreground">{app.name}</span>
                  <span className="block truncate text-meta text-muted-foreground">{app.server} · {accessSummary(app)}</span>
                </span>
              </RowButton>
            ))
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
