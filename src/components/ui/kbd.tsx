import type * as React from "react";
import { cn } from "@/lib/utils";

/** `app` is the launcher's and app toolbars' key cap: 4px corners, a hairline ring. */
export function Kbd({
  className,
  look = "default",
  ...props
}: React.ComponentProps<"kbd"> & { look?: "default" | "app" }): React.ReactElement {
  return (
    <kbd
      className={cn(
        look === "app"
          ? "pointer-events-none inline-flex h-5 min-w-5 shrink-0 select-none items-center justify-center rounded-app bg-foreground/6 px-1.5 font-sans text-caption text-foreground/75 ring-1 ring-foreground/10 [&_svg:not([class*='size-'])]:size-3"
          : "pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded-sm bg-muted px-1 font-medium font-sans text-muted-foreground text-xs [&_svg:not([class*='size-'])]:size-3",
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
