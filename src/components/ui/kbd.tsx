import type * as React from "react";
import { cn } from "@/lib/utils";

/** A key cap: 4px corners and a hairline ring. */
export function Kbd({
  className,
  ...props
}: React.ComponentProps<"kbd">): React.ReactElement {
  return (
    <kbd
      className={cn(
        "pointer-events-none inline-flex h-5 min-w-5 shrink-0 select-none items-center justify-center rounded-app bg-foreground/6 px-1.5 font-sans text-caption text-foreground/75 ring-1 ring-foreground/10 [&_svg:not([class*='size-'])]:size-3",
        className,
      )}
      data-slot="kbd"
      {...props}
    />
  );
}

export function KbdGroup({
  className,
  ...props
}: React.ComponentProps<"kbd">): React.ReactElement {
  return (
    <kbd
      className={cn("inline-flex items-center gap-1", className)}
      data-slot="kbd-group"
      {...props}
    />
  );
}
