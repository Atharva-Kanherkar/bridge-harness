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
  /** `bare`: no box of its own, for a field drawn inside a composer or popover frame. */
  size?: "sm" | "default" | "lg" | "bare" | number;
  unstyled?: boolean;
  nativeInput?: boolean;
  /** Code-like values: paths, ids, cron expressions. */
  mono?: boolean;
  /** `launcher`: the launcher's search box, its words set 8px past the glyph
   *  in softer ink with the link-blue caret. `app-field`: a field inside an
   *  app screen's framed box, with a lighter placeholder. */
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
    // The type size lives on the field too, so an unstyled input (one drawn
    // inside a header or a composer) keeps the UI size instead of the body's.
    unstyled && size !== "bare" && "text-ui",
    "w-full min-w-0 rounded-[inherit] outline-none [transition:background-color_5000000s_ease-in-out_0s]",
    chat ? "placeholder:text-muted-foreground" : "placeholder:text-foreground/60",
    size === "bare" && "bg-transparent",
    chat && size !== "bare" && "h-8.5 px-[calc(--spacing(3)-1px)] leading-8.5 sm:h-7.5 sm:leading-7.5",
    chat && size === "sm" &&
      "h-7.5 px-[calc(--spacing(2.5)-1px)] leading-7.5 sm:h-6.5 sm:leading-6.5",
    chat && size === "lg" && "h-9.5 leading-9.5 sm:h-8.5 sm:leading-8.5",
    // The box sets the height, so a field and the button beside it match.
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
              cn("relative inline-flex h-control w-full rounded-control has-focus-visible:border-ring has-focus-visible:ring-2 has-focus-visible:ring-ring/30 has-aria-invalid:border-destructive/60 has-focus-visible:has-aria-invalid:ring-destructive/20 has-disabled:opacity-40", size === "sm" && "h-control-sm text-meta"),
              "relative inline-flex w-full rounded-control border border-input bg-background not-dark:bg-clip-padding text-ui text-foreground shadow-xs/5 ring-ring/24 transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-control)-1px)] not-has-disabled:not-has-focus-visible:not-has-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] has-focus-visible:has-aria-invalid:border-destructive/64 has-focus-visible:has-aria-invalid:ring-destructive/16 has-aria-invalid:border-destructive/36 has-focus-visible:border-ring has-autofill:bg-foreground/4 has-disabled:opacity-64 has-[:disabled,:focus-visible,[aria-invalid]]:shadow-none has-focus-visible:ring-[3px] sm:text-ui dark:bg-input/32 dark:has-autofill:bg-foreground/8 dark:has-aria-invalid:ring-destructive/24 dark:not-has-disabled:not-has-focus-visible:not-has-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)]"),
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
