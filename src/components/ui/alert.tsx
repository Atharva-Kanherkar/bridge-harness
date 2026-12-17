import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const alertVariants = cva(
  "relative grid w-full items-start gap-x-2 gap-y-0.5 rounded-panel border text-card-foreground text-sm has-[>svg]:has-data-[slot=alert-action]:grid-cols-[calc(var(--spacing)*4)_1fr_auto] has-[>svg]:grid-cols-[calc(var(--spacing)*4)_1fr] has-data-[slot=alert-action]:grid-cols-[1fr_auto] has-[>svg]:gap-x-2 [&>svg]:h-lh [&>svg]:w-4",
  {
    compoundVariants: [
      { variant: "default", glass: false, className: "bg-transparent dark:bg-input/32" },
      { variant: "error", glass: false, className: "bg-destructive/4" },
      { variant: "info", glass: false, className: "bg-info/4" },
      { variant: "success", glass: false, className: "bg-success/4" },
      { variant: "warning", glass: false, className: "bg-warning/4" },
    ],
    defaultVariants: {
      glass: false,
      size: "default",
      variant: "default",
    },
    variants: {
      // Floats over content: blurred glass instead of the tint, so what sits
      // beneath stays readable through it. Keeps the variant's border and icon.
      glass: {
        false: "",
        true: "u-glass-liquid bg-popover/55 reduced-transparency:bg-popover contrast-more:bg-popover",
      },
      // One line that sits in a 44px toolbar row.
      size: {
        default: "px-3.5 py-3",
        sm: "px-3 py-1.5",
      },
      variant: {
        default: "[&>svg]:text-muted-foreground",
        error: "border-destructive/32 [&>svg]:text-destructive",
        info: "border-info/32 [&>svg]:text-info",
        success: "border-success/32 [&>svg]:text-success",
        warning: "border-warning/32 [&>svg]:text-warning",
      },
    },
  },
);

export function Alert({
  className,
  variant,
  glass,
  size,
  floating = false,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof alertVariants> & {
    /** A toast over the app: the overlay shadow on a popover surface. */
    floating?: boolean;
  }): React.ReactElement {
  return (
    <div
      className={cn(alertVariants({ variant, glass, size }), floating && "u-overlay bg-popover", className)}
      data-slot="alert"
      role="alert"
      {...props}
    />
  );
}

export function AlertTitle({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("min-w-0 break-words font-medium [svg~&]:col-start-2", className)}
      data-slot="alert-title"
      {...props}
    />
  );
}

export function AlertDescription({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn(
        "flex min-w-0 select-text flex-col gap-2.5 break-words text-muted-foreground [svg~&]:col-start-2",
        className,
      )}
      data-slot="alert-description"
      {...props}
    />
  );
}

export function AlertAction({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn(
        "flex gap-1 max-sm:col-start-2 max-sm:mt-2 sm:row-start-1 sm:row-end-3 sm:self-center sm:[[data-slot=alert-description]~&]:col-start-2 sm:[[data-slot=alert-title]~&]:col-start-2 sm:[svg~&]:col-start-2 sm:[svg~[data-slot=alert-description]~&]:col-start-3 sm:[svg~[data-slot=alert-title]~&]:col-start-3",
        className,
      )}
      data-slot="alert-action"
      {...props}
    />
  );
}
