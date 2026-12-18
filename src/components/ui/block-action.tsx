import * as React from "react";
import { cn } from "@/lib/utils";

export const BlockAction = React.forwardRef<
  HTMLButtonElement,
  Omit<React.ComponentProps<"button">, "type"> & { floating?: boolean }
>(function BlockAction({ floating = false, className, ...props }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      data-slot="block-action"
      className={cn(
        floating ? "rich-block-copy" : "code-block-copy",
        "select-none disabled:cursor-not-allowed disabled:opacity-40",
        className,
      )}
      {...props}
    />
  );
});
