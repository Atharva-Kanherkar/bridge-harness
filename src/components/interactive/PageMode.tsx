import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Page mode (A15): a page that is only one HTML block gives it the reading
 *  area's height, so the block's own `100vh` means the reading area. Only a
 *  running block fills it: a paused one keeps its card's height. A host with
 *  less around the page than Bridge says how much in `--page-chrome`. The box is
 *  there with page mode off too, so a page that gains or loses words around
 *  the block does not remount it and lose what the reader did in it. */
export function PageMode({ on, children }: { on: boolean; children: ReactNode }) {
  return <div data-page-mode={on ? "" : undefined} className={cn(on && "has-[[data-fill]]:h-[calc(100dvh-var(--page-chrome,12rem))] has-[[data-fill]]:min-h-80")}>{children}</div>;
}
