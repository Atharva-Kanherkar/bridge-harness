import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { AnimatePresence, motion, usePresence } from "framer-motion";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { MOTION_DURATION, useMotionTransition } from "../motion";
import { Button } from "@/components/ui/button";

/**
 * The chrome the two create dialogs share: scrim, floating panel, and a header
 * carrying an icon, a title, a one-line subtitle, and a close button.
 *
 * The shell traps Tab and restores focus when dismissed. Each caller chooses
 * its initial field or action; busy dialogs keep Escape and scrim dismissal
 * disabled until their operation finishes.
 *
 * The shell also owns the open/closed *boundary*. It used to be each dialog's
 * job — `if (!open) return null` — which meant every dialog animated in and then
 * vanished on the same render it closed, because React had already unmounted the
 * tree before any exit could play. Holding the boundary in one place gives every
 * dialog built on the shell an exit for free.
 */
export type CreateDialogShellProps = {
  /** Whether the dialog is showing. The shell keeps the tree mounted while it
   *  animates out, so callers must pass this instead of returning `null`. */
  open: boolean;
  /** Id of the heading, wired to the dialog's `aria-labelledby`. */
  titleId: string;
  icon: ReactNode;
  title: string;
  subtitle: string;
  /** Extra classes for the subtitle, e.g. `truncate` for a workspace name. */
  subtitleClassName?: string;
  closeLabel: string;
  closeDisabled?: boolean;
  onClose: () => void;
  /** When true, a click on the scrim or an Escape inside it closes the dialog. */
  dismissOnScrim?: boolean;
  children: ReactNode;
};

type DialogSurfaceProps = Omit<CreateDialogShellProps, "open">;

export function CreateDialogShell({ open, ...surface }: CreateDialogShellProps) {
  return (
    <AnimatePresence>
      {open && <DialogSurface {...surface} />}
    </AnimatePresence>
  );
}

function DialogSurface({
  titleId,
  icon,
  title,
  subtitle,
  subtitleClassName,
  closeLabel,
  closeDisabled,
  onClose,
  dismissOnScrim = false,
  children,
}: DialogSurfaceProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(typeof document === "undefined" ? null : document.activeElement as HTMLElement | null);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (surface && !surface.contains(document.activeElement)) surface.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])")?.focus();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- returnFocus holds the element focused before the dialog opened; it is set once and never reassigned
    return () => { if (returnFocus.current?.isConnected) returnFocus.current.focus(); };
  }, []);
  const transition = useMotionTransition(MOTION_DURATION.overlay);
  // Once the exit starts the dialog is already logically gone: drop it from the
  // accessibility tree and from hit-testing, so a stray click or focus event in
  // the ~260ms the fade takes cannot act on a dialog the user just closed.
  const [isPresent, safeToRemove] = usePresence();
  // Consuming `usePresence` makes this component responsible for signalling its
  // own completion; AnimatePresence still holds the tree until the exit
  // animations below have finished before honoring it.
  useEffect(() => {
    if (!isPresent) safeToRemove();
  }, [isPresent, safeToRemove]);
  return (
    <motion.div
      ref={surfaceRef}
      className={cn(
        "fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-scrim p-4 pt-viewport sm:pt-viewport-lg",
        !isPresent && "pointer-events-none",
      )}
      onClick={dismissOnScrim ? event => { if (!closeDisabled && event.target === event.currentTarget) onClose(); } : undefined}
      onKeyDown={event => {
        if (event.defaultPrevented) return;
        if (event.key === "Escape" && dismissOnScrim && !closeDisabled) { event.stopPropagation(); onClose(); }
        if (event.key !== "Tab") return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'));
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-hidden={isPresent ? undefined : true}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={transition}
    >
      {/* The panel travels a little further than the scrim fades, so the
          dialog reads as leaving rather than merely dimming. */}
      <motion.div
        className="u-glass-popover flex max-h-[84dvh] w-full max-w-lg flex-col overflow-hidden rounded-float"
        initial={{ opacity: 0, y: 10, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 6, scale: 0.99 }}
        transition={transition}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-tile border border-border bg-muted">
              {icon}
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="font-display text-base font-semibold text-foreground">
                {title}
              </h2>
              <p className={cn("mt-0.5 text-ui text-muted-foreground", subtitleClassName)}>
                {subtitle}
              </p>
            </div>
          </div>
          <Button variant="quiet" size="icon-xs" className="shrink-0"
            onClick={onClose}
            disabled={closeDisabled}
            aria-label={closeLabel}
          >
            <X className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
      </motion.div>
    </motion.div>
  );
}
