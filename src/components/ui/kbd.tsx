import type * as React from "react";
import { cn } from "@/lib/utils";
import { useLook, type Look } from "@/components/ui/look";

/** A key cap: 4px corners and a hairline ring on app screens and the launcher;
 *  chat keeps its filled one, except where a caller asks for `look="app"`. */
export function Kbd({
  className,
  look: chosen,
  ...props
}: React.ComponentProps<"kbd"> & { look?: Look }): React.ReactElement {
  const around = useLook();
  const look = chosen ?? around;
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
