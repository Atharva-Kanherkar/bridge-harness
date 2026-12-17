import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Shared page rhythm for desktop destinations. Toolbars stay outside the
 * scroll region; a title describes the destination, not a second navigation. */
export const SCREEN_PADDING_X = "px-4 @min-[540px]/main:px-6 @min-[760px]/main:px-8";

export const SCREEN_CONTENT = `mx-auto w-full max-w-page ${SCREEN_PADDING_X} pb-12 pt-5 @min-[760px]/main:pt-6`;

export const SCREEN_CONTENT_WIDE = `mx-auto w-full max-w-page-wide ${SCREEN_PADDING_X} pb-12 pt-5 @min-[760px]/main:pt-6`;

export function ScreenHeading({ title, lead, description, action, id, className }: {
  title: string;
  /** A mark before the title: a plugin's logo. */
  lead?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  id?: string;
  className?: string;
}) {
  // The title block keeps a real basis: with `flex-1` its basis is zero, so a
  // crowded header never wraps and the actions squeeze the title to nothing
  // instead. Past the basis the actions drop under the title, and wrap among
  // themselves when even a full row cannot hold them.
  return <header className={cn("mb-5 flex flex-wrap items-center gap-3", className)}>
    {lead}
    <div className={cn("min-w-0 grow", description ? "basis-80" : "basis-40")}>
      <h1 id={id} className="font-display text-title font-semibold tracking-tight break-words text-foreground">{title}</h1>
      {description && <div className="mt-1.5 text-ui leading-relaxed text-foreground/70">{description}</div>}
    </div>
    {action && <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">{action}</div>}
  </header>;
}
