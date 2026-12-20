"use client";

import { Input as InputPrimitive } from "@base-ui/react/input";
import * as React from "react";
import { cn } from "@/lib/utils";
import { fieldBox } from "@/components/ui/field-look";
import { useLook } from "@/components/ui/look";

export type InputProps = Omit<
  InputPrimitive.Props & React.RefAttributes<HTMLInputElement>,
  "size"
> & {
  size?: "sm" | "default" | "lg" | "bare" | number;
  unstyled?: boolean;
  nativeInput?: boolean;
  mono?: boolean;
  look?: "default" | "launcher" | "app-field";
};

export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input({
  className,
  size = "default",
  unstyled = false,
  nativeInput = false,
  mono = false,
  look = "default",
  style,
  ...props
}, ref): React.ReactElement {
  const windowLook = useLook();
  const chat = windowLook === "chat";
  const inputClassName = cn(
    unstyled && size !== "bare" && "text-ui",
    "w-full min-w-0 rounded-[inherit] not-read-only:outline-none [transition:background-color_5000000s_ease-in-out_0s]",
    chat ? "placeholder:text-muted-foreground" : "placeholder:text-foreground/60",
    size === "bare" && "bg-transparent",
    chat && size !== "bare" && "h-8.5 px-[calc(--spacing(3)-1px)] leading-8.5 sm:h-7.5 sm:leading-7.5",
    chat && size === "sm" &&
      "h-7.5 px-[calc(--spacing(2.5)-1px)] leading-7.5 sm:h-6.5 sm:leading-6.5",
    chat && size === "lg" && "h-9.5 leading-9.5 sm:h-8.5 sm:leading-8.5",
    !chat && size !== "bare" && (unstyled ? "h-control px-3" : "h-full px-3"),
    !chat && size === "sm" && (unstyled ? "h-control-sm px-2" : "px-2"),
    mono && "font-mono",
    look === "launcher" && "pl-2 caret-info placeholder:text-foreground/60",
    look === "app-field" && "caret-info placeholder:text-foreground/70",
    props.type === "search" &&
      "[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none [&::-webkit-search-results-button]:appearance-none [&::-webkit-search-results-decoration]:appearance-none",
    props.type === "file" &&
      "text-muted-foreground file:me-3 file:bg-transparent file:font-medium file:text-foreground file:text-sm",
  );

  return (
    <span
      className={
        cn(
          !unstyled &&
            fieldBox(windowLook,
              cn("relative inline-flex h-control w-full rounded-control has-aria-invalid:border-destructive/60 has-disabled:opacity-40", size === "sm" && "h-control-sm text-meta"),
              "relative inline-flex w-full rounded-control border border-input bg-background not-dark:bg-clip-padding text-ui text-foreground shadow-xs/5 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-control)-1px)] not-has-disabled:not-has-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] has-aria-invalid:border-destructive/36 has-autofill:bg-foreground/4 has-disabled:opacity-64 has-[:disabled,[aria-invalid]]:shadow-none sm:text-ui dark:bg-input/32 dark:has-autofill:bg-foreground/8 dark:not-has-disabled:not-has-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)]"),
          className,
        ) || undefined
      }
      data-size={size}
      data-slot="input-control"
    >
      {nativeInput ? (
        <input
          ref={ref}
          className={inputClassName}
          data-slot="input"
          size={typeof size === "number" ? size : undefined}
          style={typeof style === "function" ? undefined : style}
          {...props}
        />
      ) : (
        <InputPrimitive
          ref={ref}
          className={inputClassName}
          data-slot="input"
          size={typeof size === "number" ? size : undefined}
          style={style}
          {...props}
        />
      )}
    </span>
  );
});

export { InputPrimitive };
