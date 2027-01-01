import { Children, type ReactNode } from "react";
import { cn } from "@/lib/utils";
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
import { Tip } from "@/components/ui/tooltip";
import { ApiError } from "./api";
import { GENERIC_MESSAGE } from "./errors";
import { navigate } from "./router";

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

/**
 * A screen's title with its controls on the same line, and the sentence that
 * says what the screen is for under both, at its full reading width.
 */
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
    <header className="mb-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 [section.flex-col>&]:mb-1">
      <h1 id={id} className="flex min-h-control min-w-0 items-center text-title font-semibold break-words">
        {title}
      </h1>
      {/* Under the title and what sits beside it; on a narrow page, before the filters it explains. */}
      <p className="w-full text-ui text-muted-foreground @min-[640px]/main:order-last">
        <span className="block max-w-4xl text-pretty">{description}</span>
      </p>
      {/* On a narrow page the filters share the whole row; a lone button keeps its own width. */}
      {action ? <div className="flex max-w-full flex-wrap items-center gap-2 @max-[640px]/main:mt-2 @max-[640px]/main:has-data-[slot=select-trigger]:w-full @max-[640px]/main:has-data-[slot=select-trigger]:*:grow @max-[640px]/main:[&_[data-slot=select-trigger]]:grow">{action}</div> : null}
    </header>
  );
}

/** Columns on a wide page, by how many figures there are: one row up to six, then two even ones. */
const WIDE_COLUMNS: Record<number, string> = {
  1: "@min-[900px]/main:grid-cols-1",
  2: "@min-[900px]/main:grid-cols-2",
  3: "@min-[900px]/main:grid-cols-3",
  4: "@min-[900px]/main:grid-cols-4",
  5: "@min-[900px]/main:grid-cols-5",
  6: "@min-[900px]/main:grid-cols-6",
};

/**
 * A set of figures read together: one panel, a hairline between neighbours,
 * every figure on the same columns.
 */
export function Figures({ label, children }: { label?: string; children: ReactNode }) {
  const count = Children.toArray(children).length;
  const columns = count <= 6 ? count : Math.min(6, Math.ceil(count / 2));
  return (
    <dl aria-label={label} className={cn("grid grid-cols-2 overflow-hidden rounded-card border border-border @max-[540px]/main:[&>:last-child:nth-child(odd)]:col-span-2", count > 2 && "@min-[540px]/main:grid-cols-3", WIDE_COLUMNS[columns])}>
      {children}
    </dl>
  );
}

/** One figure in `Figures`. `tip` is what stands behind it, on hover. */
export function Figure({ label, value, note, tip }: { label: string; value: string; note?: string; tip?: string }) {
  const body = (
    <div className="-mr-px -mb-px min-w-0 border-r border-b border-border px-4 py-3.5">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-heading font-semibold tabular-nums">{value}</dd>
      {note ? <dd className="mt-0.5 text-meta text-muted-foreground">{note}</dd> : null}
    </div>
  );
  return tip ? <Tip label={tip}>{body}</Tip> : body;
}

/** A part of a screen in its own panel: its name, what acts on it, its content. */
export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-4 rounded-card border border-border p-4 @min-[540px]/main:p-5">
      <div className="flex min-h-control flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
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
  confirmDisabled = false,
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
  /** Holds the confirm button until something in `children` is done, such as typing a word. */
  confirmDisabled?: boolean;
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
            disabled={busy || confirmDisabled}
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

/** A link inside the console: a real `href`, opened in place unless a modifier asks for a new tab. */
export function AppLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <a
      href={href}
      className={cn(
        "rounded-control underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}
