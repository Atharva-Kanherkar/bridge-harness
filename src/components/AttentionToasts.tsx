import { CircleAlert, CircleCheck, Hand } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AttentionCopy } from "../attentionCopy";
import { ToastCard, ToastGroup, ToastOverflow, TOASTS_SHOWN } from "./ToastCard";
import { Button } from "@/components/ui/button";

export const ATTENTION_TOAST_TTL_MS = 16_000;

export type AttentionToast = {
  key: string;
  sessionId: string;
  copy: AttentionCopy;
  firedAt?: number;
  actionLabel?: string;
  durationMs?: number | null;
};

function ToneIcon({ tone }: { tone: AttentionCopy["tone"] }) {
  if (tone === "needs-you") {
    return <Hand size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />;
  }
  if (tone === "failed") {
    return <CircleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-destructive" />;
  }
  return <CircleCheck size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-success" />;
}

function AttentionCard({ toast, onOpen, onDismiss, onAction }: {
  toast: AttentionToast;
  onOpen: (toast: AttentionToast) => void;
  onDismiss: (key: string) => void;
  onAction?: (toast: AttentionToast) => void;
}) {
  return <ToastCard
    toastKey={toast.key}
    firedAt={toast.firedAt}
    durationMs={toast.durationMs === undefined ? ATTENTION_TOAST_TTL_MS : toast.durationMs}
    onDismiss={onDismiss}
    icon={<ToneIcon tone={toast.copy.tone} />}
    onOpen={() => onOpen(toast)}
    openLabel={`${toast.copy.headline} — open the chat`}
    body={<>
      <span className="block text-ui font-medium leading-snug text-foreground">{toast.copy.headline}</span>
      <span className={cn("mt-0.5 block text-meta text-muted-foreground", toast.actionLabel ? "line-clamp-2" : "truncate")}>{toast.copy.detail}</span>
    </>}
    footer={toast.actionLabel && onAction && <Button variant="outline" size="xs" className="mt-2"
      onClick={() => onAction(toast)}
    >
      {toast.actionLabel}
    </Button>}
  />;
}

export function AttentionToasts({ toasts, onOpen, onDismiss, onAction }: {
  toasts: AttentionToast[];
  onOpen: (toast: AttentionToast) => void;
  onDismiss: (key: string) => void;
  onAction?: (toast: AttentionToast) => void;
}) {
  if (!toasts.length) return null;
  const shown = toasts.slice(-TOASTS_SHOWN);
  return <ToastGroup label="Attention notifications">
    {shown.map(toast => (
      <AttentionCard key={toast.key} toast={toast} onOpen={onOpen} onDismiss={onDismiss} onAction={onAction} />
    ))}
    <ToastOverflow count={toasts.length - shown.length} />
  </ToastGroup>;
}
