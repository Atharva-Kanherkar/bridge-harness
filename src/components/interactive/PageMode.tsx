import type { ReactNode } from "react";

/** Page mode (A15): a page that is only one HTML block gives it the reading
 *  area's height, so the block's own `100vh` means the reading area. */
export function PageMode({ children }: { children: ReactNode }) {
  return <div data-page-mode="" className="h-[calc(100dvh-12rem)] min-h-80">{children}</div>;
}
