import { useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { cn } from "@/lib/utils";
import { useAppChrome } from "@/components/ui/app-toolbar";

/**
 * An app screen: its toolbar stays put and the body scrolls under it. `lead`
 * says what the body opens with, because a tab strip sits closer to the
 * toolbar than a page title does, and a single card sits in a narrow column
 * with air above it. `fill` hands the space under the toolbar to
 * a screen that manages its own panes (Notes, Terminals).
 */
export function AppPage({ toolbar, lead = "heading", fill = false, scrollRef, children, className }: {
  toolbar: ReactNode;
  lead?: "heading" | "tabs" | "card";
  fill?: boolean;
  scrollRef?: Ref<HTMLDivElement>;
  children: ReactNode;
  className?: string;
}) {
  return <div className="flex h-full min-h-0 flex-col" data-slot="app-page">
    {toolbar}
    <NoticeSlot />
    {fill
      ? <div className={cn("flex min-h-0 flex-1", className)}>{children}</div>
      : <div ref={scrollRef} data-slot="app-page-scroll" className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("mx-auto w-full max-w-page-wide px-4 pb-12 @min-[540px]/main:px-6 @min-[760px]/main:px-8", { heading: "pt-7", tabs: "pt-3", card: "max-w-2xl pt-7 @min-[540px]/main:pt-12" }[lead], className)}>{children}</div>
      </div>}
  </div>;
}

/** Takes the window's notices into this spot while it is mounted (NoticeTray):
 *  a row under an app's toolbar, or with `floating` the corner a chat gives
 *  them, below the chrome row and clear of the composer. `clearRight` moves that
 *  corner left of a native page, which would paint over it. */
export function NoticeSlot({ host, floating = false, clearRight = 0 }: { host?: HTMLElement; floating?: boolean; clearRight?: number }) {
  const chrome = useAppChrome();
  const target = host ?? chrome?.noticeHost;
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (target) slot.current?.append(target); }, [target]);
  return <div ref={slot} data-slot="notice-slot" style={floating && clearRight > 0 ? { right: clearRight + 12 } : undefined} className={floating ? "pointer-events-none fixed right-3 top-12 traffic:top-14 z-30 flex max-h-[calc(100dvh-4rem)] flex-col items-end gap-2 overflow-hidden sm:right-[18px]" : "contents"} />;
}

/** A section inside a page: its name, a count, and what acts on the section. */
export function SectionHeading({ title, count, description, action, id, ruled = false, className }: {
  title: string;
  count?: number;
  description?: ReactNode;
  action?: ReactNode;
  id?: string;
  /** A hairline under the heading, where no row draws one. */
  ruled?: boolean;
  className?: string;
}) {
  return <header className={cn("flex min-h-control flex-wrap items-center gap-x-3 gap-y-2", ruled && "border-b border-foreground/8 pb-3", className)}>
    <div className="min-w-0 grow basis-40">
      <h2 id={id} className="text-body font-semibold text-foreground">{title}{count !== undefined && <Count>{count}</Count>}</h2>
      {description && <p className="mt-1 text-ui leading-relaxed text-foreground/70">{description}</p>}
    </div>
    {action && <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">{action}</div>}
  </header>;
}

/** A count read after a word, in lighter ink. */
export function Count({ children }: { children: ReactNode }) {
  return <span className="ml-1.5 text-meta font-normal text-foreground/60 tabular-nums">{children}</span>;
}

const META_TONE = { default: "text-foreground/68", success: "text-success", warning: "text-warning" };

/** A line of secondary facts under a title: an icon, then text. */
export function MetaLine({ children, tone = "default", spread = false, className }: {
  children: ReactNode;
  tone?: keyof typeof META_TONE;
  /** Separate facts stand further apart than an icon and its text. */
  spread?: boolean;
  className?: string;
}) {
  return <div className={cn("flex min-w-0 flex-wrap items-center gap-y-1 text-meta", spread ? "gap-x-4" : "gap-x-2", META_TONE[tone], "[&_.lucide]:size-3.5 [&_.lucide]:shrink-0 [&_.lucide]:stroke-[1.6]", className)}>{children}</div>;
}
