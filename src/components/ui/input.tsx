"use client";

import { Input as InputPrimitive } from "@base-ui/react/input";
import * as React from "react";
import { cn } from "@/lib/utils";
import { FIELD_BOX } from "@/components/ui/field-look";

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
  const inputClassName = cn(
    // The type size lives on the field too, so an unstyled input (one drawn
    // inside a header or a composer) keeps the UI size instead of the body's.
    unstyled && size !== "bare" && "text-ui",
    "w-full min-w-0 rounded-[inherit] not-read-only:outline-none [transition:background-color_5000000s_ease-in-out_0s]",
    "placeholder:text-foreground/60",
    size === "bare" && "bg-transparent",
    // The box sets the height, so a field and the button beside it match.
    size !== "bare" && (unstyled ? "h-control px-3" : "h-full px-3"),
    size === "sm" && (unstyled ? "h-control-sm px-2" : "px-2"),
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
            cn(FIELD_BOX, "relative inline-flex h-control w-full rounded-control has-aria-invalid:border-destructive/60 has-disabled:opacity-40", size === "sm" && "h-control-sm text-meta"),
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
