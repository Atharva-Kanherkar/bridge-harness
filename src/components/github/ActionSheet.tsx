import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { modKey } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";

export type ActionSheetTone = "neutral" | "success" | "destructive";

export type ActionSheetProps = {
  icon: LucideIcon;
  tone?: ActionSheetTone;
  title: string;
  consequence: string;
  command?: string;
  note?: string;
  requiresBody?: boolean;
  body?: string;
  onBody?: (value: string) => void;
  readOnlyBody?: boolean;
  confirmLabel: string;
  destructive?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

const ENTER_EASE: [number, number, number, number] = [0.34, 1.56, 0.64, 1];
const EXIT_EASE: [number, number, number, number] = [0.4, 0, 1, 1];

const BADGE_TONE: Record<ActionSheetTone, string> = {
  neutral: "bg-muted text-foreground",
  success: "bg-success/12 text-success",
  destructive: "bg-destructive/12 text-destructive",
};

function focusables(sheet: HTMLElement): HTMLElement[] {
  return [...sheet.querySelectorAll<HTMLElement>("button, textarea, input, [href], summary, [tabindex]:not([tabindex='-1'])")]
    .filter(element => !element.hasAttribute("disabled") && element.offsetParent !== null);
}

export function ActionSheetHost({ children }: { children: ReactNode }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(anchor.current?.closest<HTMLElement>("[data-gh-pane-root]") ?? null);
  }, []);
  return <div ref={anchor} className="hidden" aria-hidden="true">
    {host && createPortal(<AnimatePresence initial={false}>{children}</AnimatePresence>, host)}
  </div>;
}

export function ActionSheet(props: ActionSheetProps) {
  return <SheetSurface {...props} />;
}

function SheetSurface({ icon: Icon, tone = "neutral", title, consequence, command, note, requiresBody, body, onBody, readOnlyBody, confirmLabel, destructive, busy, onCancel, onConfirm }: ActionSheetProps) {
  const reduced = useReducedMotion();
  const sheetRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(null);

  useEffect(() => {
    returnFocus.current = document.activeElement;
    const sheet = sheetRef.current;
    const focusFirst = () => {
      if (requiresBody && !readOnlyBody) sheet?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
      else sheet?.querySelector<HTMLButtonElement>("button[data-confirm]")?.focus();
    };
    focusFirst();
    return () => {
      const target = returnFocus.current;
      if (target instanceof HTMLElement && target.isConnected) target.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const sheet = sheetRef.current;
      if (!sheet) return;
      const pane = sheet.closest("[data-gh-pane-root]") ?? sheet.parentElement;
      const target = event.target;
      const inPane = target === document.body || (target instanceof Node && pane?.contains(target));
      if (!inPane) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onCancel();
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        const ready = !requiresBody || (body ?? "").trim().length > 0;
        event.preventDefault();
        event.stopPropagation();
        if (ready && !busy) onConfirm();
        return;
      }
      if (event.key === "Tab") {
        const items = focusables(sheet);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !sheet.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !sheet.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [busy, onCancel, onConfirm, requiresBody, body]);

  const rise = (index: number, className?: string, children?: ReactNode) => (
    <motion.div
      className={className}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0, transition: { duration: 0.32, ease: [0.22, 1, 0.36, 1], delay: index * 0.04 } }}
    >{children}</motion.div>
  );

  return <motion.div className="absolute inset-0 z-30" initial={false}>
    <motion.div
      aria-hidden="true"
      onClick={() => { if (!busy) onCancel(); }}
      className="absolute inset-0 bg-scrim"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: 0.32, ease: [0.22, 1, 0.36, 1] } }}
      exit={{ opacity: 0, transition: { duration: 0.2, ease: EXIT_EASE } }}
    />
    <motion.div
      ref={sheetRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="absolute bottom-2 left-2 right-2 rounded-card border border-border-card bg-popover p-4 shadow-xl"
      initial={reduced ? { opacity: 0 } : { y: "calc(100% + 16px)" }}
      animate={
        reduced
          ? { opacity: 1, transition: { duration: 0.12 } }
          : { y: 0, transition: { duration: 0.38, ease: ENTER_EASE } }
      }
      exit={reduced
        ? { opacity: 0, transition: { duration: 0.12 } }
        : { y: "calc(100% + 16px)", transition: { duration: 0.2, ease: EXIT_EASE } }}
    >
      <span aria-hidden="true" className="mx-auto mb-3 block h-1 w-8 rounded-full bg-border-card" />
      {rise(0, "flex items-start gap-3", <>
        <span className={cn("grid size-[34px] shrink-0 place-items-center rounded-panel", BADGE_TONE[tone])}>
          <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
        </span>
        <span className="min-w-0">
          <b className="block text-body font-semibold leading-snug text-foreground">{title}</b>
          <p className="mt-0.5 text-meta leading-normal text-muted-foreground">{consequence}</p>
          {note && <p className="mt-0.5 text-meta leading-normal text-muted-foreground">{note}</p>}
        </span>
      </>)}
      {requiresBody && (readOnlyBody
        ? rise(1, "mt-3", <p
            aria-label="Comment body"
            className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-panel border border-border bg-card p-3 text-meta leading-relaxed text-foreground"
          >{body}</p>)
        : rise(1, "mt-3", <Textarea
            value={body}
            onChange={event => onBody?.(event.target.value)}
            disabled={busy}
            aria-label="Comment body"
            placeholder="Write a comment…"
            className="min-h-24"
          />))}
      {command && rise(2, "group mt-3 rounded-lg bg-muted text-caption text-muted-foreground", <details className="group">
        <summary className="flex cursor-pointer list-none select-none items-center gap-1.5 px-2.5 py-1.5 transition-colors hover:text-foreground">
          <ChevronRight size={11} aria-hidden="true" className="shrink-0 transition-transform duration-200 group-open:rotate-90" />
          Exact command
        </summary>
        <code className="block break-all pb-2 pl-6.5 pr-2.5 font-mono text-caption text-foreground/85">{command}</code>
      </details>)}
      {rise(3, "mt-3.5 flex items-center gap-2", <>
        <Button
          variant="quiet"
          size="xs"
          onClick={() => { if (!busy) onCancel(); }}
          disabled={busy}
        >
          Cancel
        </Button>
        <Kbd>esc</Kbd>
        <span className="ml-auto" />
        <Kbd>{modKey("↵")}</Kbd>
        <Button
          variant={destructive ? "destructive" : "default"}
          size="xs"
          data-confirm=""
          onClick={onConfirm}
          disabled={busy || (requiresBody && !readOnlyBody && !(body ?? "").trim())}
        >
          {confirmLabel}
        </Button>
      </>)}
    </motion.div>
  </motion.div>;
}
