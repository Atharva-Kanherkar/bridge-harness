import { useEffect, useRef } from "react";
import { Send, X } from "lucide-react";
import { Button } from "./ui/button";
import { Dialog, DialogPopup } from "./ui/dialog";

/**
 * Bridge's own approval chrome.
 *
 * `effect` is the sentence the host composed and refused on — it names the
 * destination and quotes the literal text. Rendering the host's sentence rather
 * than one assembled here is what keeps the dialog honest about what the second
 * call will actually do.
 *
 * With `modal` the sheet is the shared modal dialog: everything outside it is
 * inert, focus starts on Cancel and stays inside, Escape declines, and focus
 * goes back to where it was. Without it the sheet sits in its card and traps
 * Tab itself, as the cards that have only this one control to reach do.
 */
export function ConnectorApprovalSheet({ effect, detail, busy, onApprove, onDeny, inFlow = false, modal = false }: {
  effect: string;
  /** Exact payload shown verbatim under the sentence, e.g. the JSON a write sends. */
  detail?: string;
  inFlow?: boolean;
  /** Render as a modal dialog over the window instead of inside the card. */
  modal?: boolean;
  busy: boolean;
  onApprove: () => void;
  onDeny: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (modal) return;
    const previous = document.activeElement as HTMLElement | null;
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [modal]);
  useEffect(() => {
    if (modal) return;
    if (!busy && !dialog.current?.contains(document.activeElement)) dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [busy, modal]);
  const heading = <div className="flex shrink-0 items-center gap-2 text-ui font-semibold text-foreground">
    <Send size={14} aria-hidden="true" className="shrink-0" />Send this?
  </div>;
  const request = <>
    <p className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-2 text-meta leading-relaxed text-foreground">
      {effect}
    </p>
    {detail !== undefined && <pre aria-label="Exact arguments" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted/60 p-2 font-mono text-caption leading-relaxed text-foreground">{detail}</pre>}
  </>;
  const actions = <div className="mt-3 flex shrink-0 justify-end gap-2">
      <Button ref={cancel} variant="ghost" size="sm" onClick={onDeny} disabled={busy}><X size={12} />Cancel</Button>
      <Button size="sm" loading={busy} onClick={onApprove}><Send size={12} />Send</Button>
  </div>;
  const body = <>{heading}{request}{actions}</>;
  // Escape asks to close; a send already on its way cannot be declined.
  if (modal) return <Dialog open disablePointerDismissal onOpenChange={open => { if (!open && !busy) onDeny(); }}>
    <DialogPopup showCloseButton={false} initialFocus={cancel} aria-label="Confirm connector action" className="max-h-[calc(100dvh-2rem)] max-w-md">
      {/* The request scrolls; the heading and both buttons always stay in view. */}
      <div className="flex min-h-0 flex-1 flex-col p-3.5">
        {heading}
        <div data-approval-request className="min-h-0 flex-1 overflow-y-auto">{request}</div>
        {actions}
      </div>
    </DialogPopup>
  </Dialog>;
  return <div className={inFlow ? "grid bg-background/70" : "absolute inset-0 z-20 grid place-items-end bg-background/70 backdrop-blur-sm"}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label="Confirm connector action" onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!busy) onDeny(); }
      if (event.key === "Tab") {
        const buttons = dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
        if (!buttons?.length) { event.preventDefault(); return; }
        const first = buttons[0]; const last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }} className="u-glass-popover connector-approval-in m-2.5 w-[calc(100%-1.25rem)] rounded-float border border-border p-3.5 shadow-2xl">
      {body}
    </div>
  </div>;
}
