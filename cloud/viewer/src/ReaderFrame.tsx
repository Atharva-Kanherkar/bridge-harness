// What stands around a shared page: one bar at the top with the page's
// actions, the page, and the comments panel beside it. A page that is one
// HTML block gets the whole window under the bar, so the block lays itself
// out for the reader's window and not for a column of text.

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface ReaderFrameProps {
  /** The page is one HTML block, which fills the window. */
  fills: boolean;
  /** Named in the bar when the page fills the window and has no room for its title. */
  title: string;
  actions?: ReactNode;
  footer?: ReactNode;
  /** The open comments panel: it takes its width from the page on a wide window and lies over it on a narrow one. */
  panel?: ReactNode;
  children: ReactNode;
}

export function ReaderFrame({ fills, title, actions, footer, panel, children }: ReaderFrameProps) {
  return (
    <>
      <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-1 border-b border-border bg-background px-4 print:hidden">
        {/* The page's own h1 says it to a screen reader. */}
        <span aria-hidden="true" className="min-w-0 flex-1 truncate text-ui font-medium">
          {fills && title}
        </span>
        {actions}
      </header>
      <div className={cn("flex flex-1 flex-col", panel && "md:pr-80 print:pr-0")}>
        <div className={cn("flex flex-1 flex-col", fills ? "[&_article>h1]:sr-only" : "mx-auto w-full max-w-3xl gap-6 px-6 py-10")}>
          {children}
          {footer}
        </div>
      </div>
      {panel}
    </>
  );
}
