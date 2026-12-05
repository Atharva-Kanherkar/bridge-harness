import type { ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { pendingClass } from "@/components/ui/skeleton";
import { ApiError } from "./api";
import { GENERIC_MESSAGE } from "./errors";

/** A refusal or failure in words. */
export function wordsFor(error: unknown): string {
  return error instanceof ApiError ? error.message : GENERIC_MESSAGE;
}

export function Notice({ error, tone = "error" }: { error: unknown; tone?: "error" | "success" }) {
  if (!error) return null;
  return (
    <Alert variant={tone} role={tone === "error" ? "alert" : "status"}>
      <AlertDescription>{typeof error === "string" ? error : wordsFor(error)}</AlertDescription>
    </Alert>
  );
}

/** A screen's title and the one line under it. */
export function Heading({
  id,
  title,
  description,
  action,
}: {
  id: string;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 basis-80">
        <h1 id={id} className="text-title font-semibold">
          {title}
        </h1>
        <p className="mt-1 text-ui text-muted-foreground">{description}</p>
      </div>
      {action ? <div className="flex shrink-0 gap-2">{action}</div> : null}
    </div>
  );
}

/** Asks before something that cannot be taken back, then runs it once. */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  destructive = false,
  busy = false,
  error,
  children,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  busy?: boolean;
  error?: unknown;
  children?: ReactNode;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children || error ? (
          <DialogPanel className="flex flex-col gap-3">
            {children}
            <Notice error={error} />
          </DialogPanel>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            className={pendingClass(busy) || undefined}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export const ROLE_LABELS: Record<string, string> = {
  org_owner: "Owner",
  org_admin: "Admin",
  team_admin: "Team admin",
  member: "Member",
};
