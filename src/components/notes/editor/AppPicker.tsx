import { useEffect } from "react";
import { AppWindow } from "lucide-react";
import { loadApps, usePersonalApps } from "../../../apps/store";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { RowButton } from "@/components/ui/row";
import { accessSummary } from "../../personalAppShared";

export function newAppBlockId(appId: string, random: () => number = Math.random): string {
  const letters = Array.from({ length: 4 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(random() * 26)]).join("");
  const base = appId.replace(/^(app|html)-/, "").slice(0, 40) || "block";
  return `${base}-${letters}`;
}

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
