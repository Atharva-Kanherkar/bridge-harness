import { useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/** The surface both bars wear. */
const BAR = "flex max-w-full items-center rounded-float border border-border bg-popover py-1.5 pr-1.5 pl-4 text-ui text-foreground shadow-lg/5";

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
    {shown && <div className={cn(BAR, "pointer-events-auto relative min-h-11 gap-4 overflow-hidden")}>
      <span className="min-w-0 truncate">{shown.message}</span>
      <Button variant="ghost" onClick={onUndo}>Undo</Button>
      <span key={shown.key} aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 origin-left animate-drain bg-foreground/35" style={{ animationDuration: `${shown.seconds}s` }} />
    </div>}
  </div>;
}

/**
 * What an action did, or why it failed, when there is nothing to take back. It
 * sticks to the foot of the list it is the last child of, so it is seen from
 * anywhere in that list and never moves a row. The caller decides how long it
 * stays.
 */
export function ResultBar({ message, failed = false, onDismiss }: { message: string; failed?: boolean; onDismiss: () => void }) {
  return <div role={failed ? "alert" : "status"} data-slot="result-bar" className={cn(BAR, "sticky bottom-5 z-20 mx-auto w-fit gap-3")}>
    <span className="min-w-0 wrap-anywhere">{message}</span>
    <Button variant="ghost" size="icon-compact" aria-label="Dismiss" onClick={onDismiss}><X aria-hidden="true" /></Button>
  </div>;
}
