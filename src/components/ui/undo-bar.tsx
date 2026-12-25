import { useState } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/** What was just done and can still be taken back. A new `key` starts the
 *  time over. */
export type UndoNotice = { key: number; message: string; seconds: number };

/**
 * One line at the foot of the screen, with Undo while there is time. The rule
 * along its bottom runs out with the time. It keeps its last words while it
 * leaves.
 */
export function UndoBar({ notice, onUndo }: { notice?: UndoNotice; onUndo: () => void }) {
  const [last, setLast] = useState(notice);
  if (notice && notice !== last) setLast(notice);
  const shown = notice ?? last;
  return <div role="status" data-slot="undo-bar" data-open={notice ? "true" : undefined}
    className={cn("pointer-events-none fixed inset-x-4 bottom-5 z-40 flex justify-center transition-[opacity,translate,visibility] duration-(--duration-base) ease-out-bridge", notice ? "visible opacity-100" : "invisible translate-y-2 opacity-0")}>
    {shown && <div className="pointer-events-auto relative flex min-h-11 max-w-full items-center gap-4 overflow-hidden rounded-float border border-border bg-popover py-1.5 pr-1.5 pl-4 text-ui text-foreground shadow-lg/5">
      <span className="min-w-0 truncate">{shown.message}</span>
      <Button variant="ghost" onClick={onUndo}>Undo</Button>
      <span key={shown.key} aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 origin-left animate-drain bg-foreground/35" style={{ animationDuration: `${shown.seconds}s` }} />
    </div>}
  </div>;
}
