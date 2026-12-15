import { useEffect, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { useLook } from "@/components/ui/look";
import { useLatest } from "../useLatest";
import { useNoticePlace } from "./NoticeTray";

// The one card every toast draws: an icon, a body that opens what it is about,
// an optional action area, and the X. In a chat it is a glass card; on an app
// screen it is a line across the page, under the toolbar. It also owns the
// timer, so every kind expires the same way.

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
  className,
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
  className?: string;
  style?: CSSProperties;
}) {
  // Parents recreate `onDismiss` on every render (App's git poll renders every
  // few seconds), which is not a reason to restart the timer. Only a new key
  // or occurrence is.
  const onDismissRef = useLatest(onDismiss);
  const app = useLook() === "app";
  const { ref, folded } = useNoticePlace<HTMLDivElement>();
  useEffect(() => {
    // A folded notice gets its full time once it is shown.
    if (durationMs === null || folded) return;
    const timer = window.setTimeout(() => onDismissRef.current(toastKey), durationMs);
    return () => window.clearTimeout(timer);
  }, [toastKey, firedAt, durationMs, folded, onDismissRef]);

  if (app) return <div ref={ref} hidden={folded}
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

  return <div
    ref={ref}
    className={cn("u-glass-popover pointer-events-auto flex w-[min(22rem,calc(100vw-1.5rem))] items-start gap-2.5 rounded-float border border-border p-3 shadow-2xl", entrance, className)}
    style={style}
  >
    {icon}
    <div className="min-w-0 flex-1">
      {onOpen
        ? <RowButton size="bare" tone="default" shape="card" onClick={onOpen} aria-label={openLabel}><span className="block w-full">{body}</span></RowButton>
        : body}
      {footer}
    </div>
    <Button variant="quiet" size="icon-xs" className="shrink-0"
      onClick={() => onDismiss(toastKey)}
      aria-label="Dismiss notification"
    >
      <X size={13} aria-hidden="true" />
    </Button>
  </div>;
}

/** One kind's toasts, stacked: cards at the right edge in a chat, lines on an
 *  app screen. */
export function ToastGroup({ label, children }: { label?: string; children: ReactNode }) {
  const app = useLook() === "app";
  return <div role={label ? "region" : undefined} aria-label={label} className={app ? "flex flex-col" : "pointer-events-none flex flex-col items-end gap-2"}>{children}</div>;
}

/** The count of toasts of one kind waiting behind the shown ones. */
export function ToastOverflow({ count }: { count: number }) {
  const app = useLook() === "app";
  if (count <= 0) return null;
  if (app) return <div className="border-b border-foreground/8 px-5 py-1.5 text-meta text-foreground/65">+{count} more waiting</div>;
  return <div className="pointer-events-none rounded-md bg-muted/70 px-2 py-0.5 text-caption text-muted-foreground">
    +{count} more waiting
  </div>;
}
