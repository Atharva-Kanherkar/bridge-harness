import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/** The longest transition on `node`, in ms. 0 where nothing animates: reduced
 *  motion, or a test without styles. */
function longestTransition(node: Element): number {
  const longest = Math.max(0, ...getComputedStyle(node).transitionDuration.split(",").map(part => {
    const seconds = Number.parseFloat(part);
    return Number.isFinite(seconds) ? seconds * 1000 : 0;
  }));
  return longest < 1 ? 0 : longest;
}

/**
 * Content that opens and closes in place. Its height follows a grid track, so
 * nothing is measured, and it stays mounted until it has finished closing. It
 * can turn around half way. What is open on the first paint does not animate.
 */
export function Reveal({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  const node = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);
  const [settled, setSettled] = useState(open);
  if (open && !mounted) setMounted(true);
  if (!open && settled) setSettled(false);

  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    // Reading the box commits the closed height, so there is one to leave from.
    if (open) element.getBoundingClientRect();
    // oxlint-disable-next-line react/set-state-in-effect -- the open height needs a closed one laid out first
    setShown(open);
    const finish = () => (open ? setSettled(true) : setMounted(false));
    const wait = longestTransition(element);
    if (wait === 0) return finish();
    const timer = window.setTimeout(finish, wait + 40);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  if (!mounted) return null;
  return <div ref={node} id={id} data-slot="reveal"
    className={cn(
      "grid transition-[grid-template-rows,opacity] duration-(--duration-slow) ease-out-bridge",
      open && shown ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0",
    )}>
    {/* It clips only while it moves; the inset leaves room for a row's hover fill. */}
    <div className={cn("-mx-3 min-h-0 min-w-0 px-3", open && shown && settled ? "overflow-visible" : "overflow-hidden")}>{children}</div>
  </div>;
}

/** The mark on whatever opens in place. It takes a 16px column of its own and
 *  sits on the middle of the first line, whatever the text's size. */
export function DisclosureChevron({ open, className }: { open: boolean; className?: string }) {
  return <span data-slot="disclosure-chevron" aria-hidden="true" className={cn("flex h-lh w-4 shrink-0 items-center justify-center", className)}>
    <ChevronRight size={16} strokeWidth={1.6} className={cn("text-foreground/50 transition-[rotate,color] duration-(--duration-base) ease-out-bridge group-hover/row:text-foreground", open && "rotate-90 text-foreground/75")} />
  </span>;
}

/**
 * A line of a list that opens in place, on a hairline. The title is drawn
 * heavier while open without changing its width, so its lines never rewrap.
 * `end` holds the row's own buttons, beside the text or under it when narrow.
 * Without `onToggle` the row only shows its text and `end`.
 */
export function DisclosureRow({ title, meta, end, open = false, onToggle, onIntent, children, ...data }: {
  title: ReactNode;
  /** One quiet line under the title. */
  meta?: ReactNode;
  end?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  /** The pointer or focus reached the row: a chance to read what it opens. */
  onIntent?: () => void;
  children?: ReactNode;
  [data: `data-${string}`]: string | undefined;
}) {
  const id = useId();
  return <div data-slot="disclosure-row" {...data} className="border-b border-foreground/8">
    <div onPointerEnter={onIntent} className={cn(
      "group/row relative -mx-3 grid items-start gap-x-4 rounded-app px-3 py-3 text-body leading-relaxed",
      onToggle && "transition-colors hover:bg-foreground/4",
      !onToggle ? "grid-cols-1" : "grid-cols-[minmax(0,1fr)_16px]",
      end && (onToggle ? "@min-[540px]/main:grid-cols-[minmax(0,1fr)_auto_16px]" : "@min-[540px]/main:grid-cols-[minmax(0,1fr)_auto]"),
    )}>
      <div className="min-w-0">
        {onToggle
          // Its hit area and focus ring cover the whole line.
          ? <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={onToggle} onFocus={onIntent}
            className="block w-full cursor-default text-left text-foreground outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset">
            <span className="u-emphasis wrap-anywhere">{title}</span>
          </button>
          : <div className="text-foreground wrap-anywhere">{title}</div>}
        {meta && <div className="text-meta leading-relaxed text-foreground/65 wrap-anywhere">{meta}</div>}
      </div>
      {end && <div className={cn("relative z-10 col-span-full row-start-2 mt-2 -ml-2 flex flex-wrap items-center gap-1 @min-[540px]/main:col-span-1 @min-[540px]/main:col-start-2 @min-[540px]/main:row-start-1 @min-[540px]/main:mt-0 @min-[540px]/main:ml-0 @min-[540px]/main:h-lh @min-[540px]/main:flex-nowrap")}>{end}</div>}
      {onToggle && <DisclosureChevron open={open} className={cn("pointer-events-none col-start-2 row-start-1", end && "@min-[540px]/main:col-start-3")} />}
    </div>
    {onToggle && <Reveal open={open} id={id}>{children}</Reveal>}
  </div>;
}
