import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { AnimatePresence, motion, usePresence } from "framer-motion";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { MOTION_DURATION, useMotionTransition } from "../motion";
import { Button } from "@/components/ui/button";

export type CreateDialogShellProps = {
  open: boolean;
  titleId: string;
  icon: ReactNode;
  title: string;
  subtitle: string;
  subtitleClassName?: string;
  closeLabel: string;
  closeDisabled?: boolean;
  onClose: () => void;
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
  const [isPresent, safeToRemove] = usePresence();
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
