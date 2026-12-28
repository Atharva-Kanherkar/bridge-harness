"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type React from "react";
import { cn } from "@/lib/utils";

export const badgeVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-badge border border-transparent font-medium outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-3.5 sm:[&_svg:not([class*='size-'])]:size-3 [&_svg]:pointer-events-none [&_svg]:shrink-0 [button&,a&]:cursor-pointer [button&,a&]:pointer-coarse:after:absolute [button&,a&]:pointer-coarse:after:size-full [button&,a&]:pointer-coarse:after:min-h-11 [button&,a&]:pointer-coarse:after:min-w-11",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default:
          "h-5.5 min-w-5.5 px-[calc(--spacing(1)-1px)] text-ui sm:h-4.5 sm:min-w-4.5 sm:text-meta",
        lg: "h-6.5 min-w-6.5 px-[calc(--spacing(1.5)-1px)] text-body sm:h-5.5 sm:min-w-5.5 sm:text-ui",
        sm: "h-5 min-w-5 rounded-badge px-[calc(--spacing(1)-1px)] text-meta sm:h-4 sm:min-w-4 sm:text-caption",
      },
      variant: {
        default:
          "bg-primary text-primary-foreground [button&,a&]:hover:bg-primary/90",
        destructive:
          "bg-destructive text-destructive-foreground [button&,a&]:hover:bg-destructive/90",
        error:
          "bg-destructive/8 text-destructive dark:bg-destructive/16",
        info: "bg-info/8 text-info dark:bg-info/16",
        // Secondary facts: a quiet outline in the muted ink.
        muted: "border-border font-normal text-muted-foreground",
        // A value Bridge worked out rather than read: dashed, like every estimate.
        dashed: "border-border border-dashed font-normal text-muted-foreground",
        outline:
          "border-input bg-background text-foreground dark:bg-input/32 [button&,a&]:hover:bg-accent/50 dark:[button&,a&]:hover:bg-input/48",
        secondary:
          "bg-secondary text-secondary-foreground [button&,a&]:hover:bg-secondary/90",
        // A lighter tint than the others: at 8% the green text falls under 4.5:1 on the light page.
        success: "bg-success/5 text-success dark:bg-success/16",
        warning: "bg-warning/8 text-warning dark:bg-warning/16",
      },
    },
  },
);

export interface BadgeProps extends useRender.ComponentProps<"span"> {
  variant?: VariantProps<typeof badgeVariants>["variant"];
  size?: VariantProps<typeof badgeVariants>["size"];
}

export function Badge({
  className,
  variant,
  size,
  render,
  ...props
}: BadgeProps): React.ReactElement {
  const defaultProps = {
    className: cn(badgeVariants({ className, size, variant })),
    "data-slot": "badge",
  };

  return useRender({
    defaultTagName: "span",
    props: mergeProps<"span">(defaultProps, props),
    render,
  });
}
