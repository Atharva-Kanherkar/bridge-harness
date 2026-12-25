import { useEffect, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { useLatest } from "../useLatest";
import { useNoticePlace } from "./NoticeTray";

// The one card every toast draws: an icon, a body that opens what it is about,
// an optional action area, and the X. It is a line across the page, under the
// toolbar. It also owns the timer, so every kind expires the same way.

/** Toasts of one kind shown at once; the rest are counted, not stacked. */
export const TOASTS_SHOWN = 3;

export function ToastCard({
  toastKey,
  firedAt,
  durationMs,
  onDismiss,
  icon,
  body,
  openLabel,
  onOpen,
  footer,
  entrance = "animate-page-mount",
  style,
}: {
  toastKey: string;
  /** A fresh occurrence of the same key restarts the timer. */
  firedAt?: number;
  /** How long it stays once shown; `null` until the person dismisses it. */
  durationMs: number | null;
  onDismiss: (key: string) => void;
  icon: ReactNode;
  body: ReactNode;
  /** The body button's accessible name, "<headline> — <where it goes>". */
  openLabel?: string;
  /** Without it the body is plain text. */
  onOpen?: () => void;
  footer?: ReactNode;
  /** The class that animates it in. */
  entrance?: string;
  style?: CSSProperties;
}) {
  // Parents recreate `onDismiss` on every render (App's git poll renders every
  // few seconds), which is not a reason to restart the timer. Only a new key
  // or occurrence is.
  const onDismissRef = useLatest(onDismiss);
  const { ref, folded } = useNoticePlace<HTMLDivElement>();
  useEffect(() => {
    // A folded notice gets its full time once it is shown.
    if (durationMs === null || folded) return;
    const timer = window.setTimeout(() => onDismissRef.current(toastKey), durationMs);
    return () => window.clearTimeout(timer);
  }, [toastKey, firedAt, durationMs, folded, onDismissRef]);

  return <div ref={ref} hidden={folded}
    data-slot="notice"
    className={cn("pointer-events-auto border-b border-foreground/8 bg-foreground/3 px-5 py-1.5", entrance)}
    style={style}
  >
    <div className="mx-auto flex min-h-control w-full items-center gap-3 [&>svg]:mt-0">
      {icon}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="min-w-0 grow basis-60">
          {onOpen
            ? <RowButton size="bare" tone="plain" shape="app" onClick={onOpen} aria-label={openLabel}><span className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2">{body}</span></RowButton>
            : <span className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2">{body}</span>}
        </div>
        {footer && <div className="flex flex-wrap items-center gap-2 *:mt-0">{footer}</div>}
      </div>
      <Button variant="ghost" size="icon-compact" onClick={() => onDismiss(toastKey)} aria-label="Dismiss notification"><X aria-hidden="true" /></Button>
    </div>
  </div>;
}

/** One kind's toasts, one line each. */
export function ToastGroup({ label, children }: { label?: string; children: ReactNode }) {
  return <div role={label ? "region" : undefined} aria-label={label} className="flex flex-col">{children}</div>;
}

/** The count of toasts of one kind waiting behind the shown ones. */
export function ToastOverflow({ count }: { count: number }) {
  if (count <= 0) return null;
  return <div className="border-b border-foreground/8 px-5 py-1.5 text-meta text-foreground/65">+{count} more waiting</div>;
}
