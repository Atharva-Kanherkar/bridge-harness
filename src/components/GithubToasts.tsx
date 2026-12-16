import { CircleCheck, CircleX, MessageSquareText, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ciNotificationText, type GithubCiFinishedPayload } from "../githubSurface";
import type { ReviewJob } from "../protocol/generated/protocol";
import type { ReviewNotice } from "../reviewAttention";
import { ToastCard, ToastGroup, ToastOverflow, TOASTS_SHOWN } from "./ToastCard";
import { useLook } from "@/components/ui/look";
import { Button } from "@/components/ui/button";

// The CI-finished notification stack. One card per terminal rollup, dedup'd
// upstream by `ciToastKey`; the card body deep-links to the PR, the X only
// dismisses. Auto-dismissal is slow on purpose — a CI verdict is worth a
// glance, not a chase.

export const CI_TOAST_TTL_MS = 15_000;

export type CiToast = { key: string; payload: GithubCiFinishedPayload };

function CiCard({ toast, onOpen, onDismiss }: { toast: CiToast; onOpen: (toast: CiToast) => void; onDismiss: (key: string) => void }) {
  const text = ciNotificationText(toast.payload);
  const Icon = text.tone === "failure" ? CircleX : CircleCheck;
  return <ToastCard
    toastKey={toast.key}
    durationMs={CI_TOAST_TTL_MS}
    onDismiss={onDismiss}
    icon={<Icon size={16} aria-hidden="true" className={cn("mt-0.5 shrink-0", text.tone === "failure" ? "text-destructive" : "text-success")} />}
    onOpen={() => onOpen(toast)}
    openLabel={`${text.headline} — open the pull request`}
    body={<>
      <span className="block text-ui font-medium leading-snug text-foreground">{text.headline}</span>
      <span className="mt-0.5 block truncate text-meta text-muted-foreground">{text.detail}</span>
    </>}
  />;
}

/** A review job that needs the person or is done. `firedAt` restarts the
 *  card's timer when the same notice comes again (a second failed post). */
export type ReviewToast = ReviewNotice & { job: ReviewJob; firedAt?: number };

function ReviewCard({ toast, onOpen, onDismiss }: { toast: ReviewToast; onOpen: (toast: ReviewToast) => void; onDismiss: (key: string) => void }) {
  const Icon = toast.tone === "failure" ? CircleX : toast.tone === "done" ? CircleCheck : MessageSquareText;
  return <ToastCard
    toastKey={toast.key}
    firedAt={toast.firedAt}
    durationMs={CI_TOAST_TTL_MS}
    onDismiss={onDismiss}
    icon={<Icon size={16} aria-hidden="true" className={cn("mt-0.5 shrink-0", toast.tone === "failure" ? "text-destructive" : toast.tone === "done" ? "text-success" : "text-foreground")} />}
    onOpen={() => onOpen(toast)}
    openLabel={`${toast.headline} — open the pull request`}
    body={<>
      <span className="block text-ui font-medium leading-snug text-foreground">{toast.headline}</span>
      <span className="mt-0.5 block truncate text-meta text-muted-foreground">{toast.detail}</span>
    </>}
  />;
}

export function GithubToasts({ toasts, reviewToasts = [], hint, onOpen, onOpenReview, onDismiss, onDismissHint }: {
  toasts: CiToast[];
  /** Review jobs that drafted, posted or failed. */
  reviewToasts?: ReviewToast[];
  /** The jump-to-diff fallback line ("branch isn’t checked out here"). */
  hint?: string;
  onOpen: (toast: CiToast) => void;
  onOpenReview?: (toast: ReviewToast) => void;
  /** Dismisses a CI or a review card by key. */
  onDismiss: (key: string) => void;
  onDismissHint: () => void;
}) {
  const app = useLook() === "app";
  if (!toasts.length && !reviewToasts.length && !hint) return null;
  const shown = toasts.slice(-TOASTS_SHOWN);
  const reviews = reviewToasts.slice(-TOASTS_SHOWN);
  return <ToastGroup>
    {hint && <div className={app ? "flex items-center gap-3 border-b border-foreground/8 bg-foreground/3 px-5 py-1.5" : "u-glass-popover pointer-events-auto flex max-w-[min(22rem,calc(100vw-1.5rem))] items-start gap-2 rounded-float border border-border px-3 py-2 shadow-2xl animate-page-mount"}>
      <span className="min-w-0 flex-1 text-meta leading-relaxed text-muted-foreground">{hint}</span>
      <Button variant="quiet" size="icon-xs" className="shrink-0" onClick={onDismissHint} aria-label="Dismiss hint"><X size={12} aria-hidden="true" /></Button>
    </div>}
    {reviews.map(toast => <ReviewCard key={toast.key} toast={toast} onOpen={item => onOpenReview?.(item)} onDismiss={onDismiss} />)}
    {shown.map(toast => <CiCard key={toast.key} toast={toast} onOpen={onOpen} onDismiss={onDismiss} />)}
    <ToastOverflow count={toasts.length - shown.length + reviewToasts.length - reviews.length} />
  </ToastGroup>;
}
