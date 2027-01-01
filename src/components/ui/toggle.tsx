"use client";

import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import type React from "react";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { nextButtonVariants } from "@/components/ui/button-next";
import { useKit } from "@/components/ui/kit";

/** How a toggle is drawn: the standard's ghost or outline button, in one of its two heights. */
export interface ToggleLook {
  variant?: "default" | "outline";
  size?: "default" | "sm";
}

export function Toggle({
  className,
  variant,
  size,
  ...props
}: TogglePrimitive.Props & ToggleLook): React.ReactElement {
  const standard = useKit() === "next" ? nextButtonVariants : buttonVariants;
  return (
    <TogglePrimitive
      className={cn(standard({ variant: variant === "outline" ? "outline" : "ghost", size: size === "sm" ? "compact" : "default" }), className as string | undefined)}
      data-slot="toggle"
      {...props}
    />
  );
}

export { TogglePrimitive };
