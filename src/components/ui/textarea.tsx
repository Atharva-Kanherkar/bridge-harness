"use client";

import { Field as FieldPrimitive } from "@base-ui/react/field";
import { mergeProps } from "@base-ui/react/merge-props";
import * as React from "react";
import { cn } from "@/lib/utils";
import { FIELD_BOX } from "@/components/ui/field-look";

export type TextareaProps = React.ComponentPropsWithoutRef<"textarea"> &
  React.RefAttributes<HTMLTextAreaElement> & {
    /** `bare`: no box of its own, for a field drawn inside a composer or popover frame. */
    size?: "sm" | "default" | "lg" | "bare" | number;
    unstyled?: boolean;
  };

// forwardRef: React 18 drops `ref` from a function component's props.
export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({
  className,
  size = "default",
  unstyled = false,
  ...props
}, ref): React.ReactElement {
  return (
    <span
      className={
        cn(
          !unstyled &&
            cn(FIELD_BOX, "relative inline-flex w-full rounded-control has-aria-invalid:border-destructive/60 has-disabled:opacity-40"),
          className,
        ) || undefined
      }
      data-size={size}
      data-slot="textarea-control"
    >
      <FieldPrimitive.Control
        ref={ref}
        value={props.value}
        defaultValue={props.defaultValue}
        disabled={props.disabled}
        id={props.id}
        name={props.name}
        render={(defaultProps: React.ComponentProps<"textarea">) => (
          <textarea
            className={cn(
              unstyled && size !== "bare" && "text-ui",
              "field-sizing-content w-full rounded-[inherit] not-read-only:outline-none",
              "placeholder:text-foreground/60",
              size !== "bare" &&
                "min-h-17.5 px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] max-sm:min-h-20.5",
              size === "bare" && "h-full resize-none bg-transparent",
              size === "sm" &&
                "min-h-16.5 px-[calc(--spacing(2.5)-1px)] py-[calc(--spacing(1)-1px)] max-sm:min-h-19.5",
              size === "lg" &&
                "min-h-18.5 py-[calc(--spacing(2)-1px)] max-sm:min-h-21.5",
            )}
            data-slot="textarea"
            {...mergeProps(defaultProps, props)}
          />
        )}
      />
    </span>
  );
});

export { FieldPrimitive };
