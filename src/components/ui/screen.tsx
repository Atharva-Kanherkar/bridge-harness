import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export const SCREEN_PADDING_X = "px-4 @min-[540px]/main:px-6 @min-[760px]/main:px-8";

export const SCREEN_CONTENT = `mx-auto w-full max-w-page ${SCREEN_PADDING_X} pb-12 pt-5 @min-[760px]/main:pt-6`;

export const SCREEN_CONTENT_WIDE = `mx-auto w-full max-w-page-wide ${SCREEN_PADDING_X} pb-12 pt-5 @min-[760px]/main:pt-6`;

export function ScreenHeading({ title, lead, description, action, id, className }: {
  title: string;
  lead?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  id?: string;
  className?: string;
}) {
  return <header className={cn("mb-5 flex flex-wrap items-center gap-3", className)}>
    {lead}
    <div className={cn("min-w-0 grow", description ? "basis-80" : "basis-40")}>
      <h1 id={id} className="font-display text-title font-semibold tracking-tight break-words text-foreground">{title}</h1>
      {description && <div className="mt-1.5 text-ui leading-relaxed text-foreground/70">{description}</div>}
    </div>
    {action && <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">{action}</div>}
  </header>;
}
