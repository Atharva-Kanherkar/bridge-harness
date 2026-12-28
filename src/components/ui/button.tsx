"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/lib/utils";
import { pendingClass } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";

/**
 * The button standard (docs/design/design-system.md). Every control that acts
 * is one of these: 32px tall, 8px corners, a 13px medium label, a 16px icon.
 * `compact` is the one step down, for a dense row or a button inside a field.
 *
 * `bridge/button-standard` holds feature code to these names.
 */
export const buttonVariants = cva(
  "relative inline-flex shrink-0 cursor-default select-none items-center justify-center whitespace-nowrap rounded-control font-medium outline-none transition-[color,background-color,border-color,opacity] duration-150 active:duration-0 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_.lucide]:stroke-[1.75]",
  {
    defaultVariants: { size: "default", variant: "default" },
    variants: {
      size: {
        // A leading icon carries its own white space, so its side gets less.
        default: "h-control gap-1.5 px-3 text-ui has-[>svg:first-child]:pl-2.5 has-[>kbd:last-child]:gap-2 has-[>kbd:last-child]:pr-1.5 [&_svg:not([class*='size-'])]:size-4",
        compact: "h-control-sm gap-1 rounded-chip px-2.5 text-meta has-[>svg:first-child]:pl-2 has-[>kbd:last-child]:gap-1.5 has-[>kbd:last-child]:pr-1 [&_svg:not([class*='size-'])]:size-3.5",
        icon: "h-control w-8 [&_svg:not([class*='size-'])]:size-4",
        "icon-compact": "size-control-sm rounded-chip [&_svg:not([class*='size-'])]:size-3.5",
        inline: "h-auto gap-1 rounded-control p-0 font-normal text-[length:inherit] [&_svg:not([class*='size-'])]:size-[1em]",
      },
      variant: {
        default: "bg-foreground text-background hover:bg-foreground/88 active:bg-foreground/80 data-pressed:bg-foreground/80",
        outline: "border border-foreground/14 text-foreground hover:border-foreground/24 hover:bg-foreground/5 active:bg-foreground/9 data-pressed:bg-foreground/9 aria-haspopup:aria-expanded:bg-foreground/7 aria-pressed:border-foreground/24 aria-pressed:bg-foreground/9",
        secondary: "bg-foreground/8 text-foreground hover:bg-foreground/12 active:bg-foreground/15 data-pressed:bg-foreground/15 aria-haspopup:aria-expanded:bg-foreground/12 aria-pressed:bg-foreground/15",
        ghost: "text-foreground/75 hover:bg-foreground/7 hover:text-foreground active:bg-foreground/12 data-pressed:bg-foreground/9 data-pressed:text-foreground aria-pressed:bg-foreground/9 aria-pressed:text-foreground aria-haspopup:aria-expanded:bg-foreground/9 aria-expanded:text-foreground aria-selected:bg-foreground/9 aria-selected:text-foreground aria-[current=true]:bg-foreground/9 aria-[current=true]:text-foreground aria-[current=page]:bg-foreground/9 aria-[current=page]:text-foreground",
        destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80 data-pressed:bg-destructive/80",
        "destructive-ghost": "text-destructive hover:bg-destructive/10 active:bg-destructive/16 data-pressed:bg-destructive/16",
        link: "text-foreground underline-offset-4 hover:underline active:text-foreground/70 data-pressed:underline",
      },
    },
    compoundVariants: [
      { variant: "link", size: ["default", "compact"], class: "px-0 has-[>svg:first-child]:pl-0" },
    ],
  },
);

export interface ButtonProps extends useRender.ComponentProps<"button"> {
  variant?: NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
  size?: NonNullable<VariantProps<typeof buttonVariants>["size"]>;
  loading?: boolean;
  /**
   * Hover and focus hint, shown in the app's Tooltip. A string also names an
   * icon-only button for assistive tech when it has no `aria-label`.
   */
  tooltip?: React.ReactNode;
  tooltipSide?: React.ComponentProps<typeof Tip>["side"];
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    allProps,
    forwardedRef,
  ): React.ReactElement {
    // A button that can carry a hint keeps the tooltip wrapper even while the
    // hint is empty, so toggling it never remounts the button (and drops focus).
    const hintable = "tooltip" in allProps;
    const {
      className,
      variant,
      size,
      render,
      children,
      loading = false,
      tooltip,
      tooltipSide,
      disabled: disabledProp,
      ...props
    } = allProps;
    const isDisabled: boolean = Boolean(loading || disabledProp);
    const typeValue: React.ButtonHTMLAttributes<HTMLButtonElement>["type"] =
      render ? undefined : "button";

    const defaultProps = {
      children,
      // A busy button keeps its label and wears the skeleton's sweep.
      className: cn(
        buttonVariants({ variant, size }),
        className,
        pendingClass(loading),
      ),
      "aria-busy": loading || undefined,
      "aria-disabled": loading || undefined,
      // An icon-only button has no text to be named by, so the hint names it.
      "aria-label":
        typeof tooltip === "string" && size?.startsWith("icon")
          ? tooltip
          : undefined,
      "data-loading": loading ? "" : undefined,
      "data-slot": "button",
      disabled: isDisabled,
      type: typeValue,
    };

    const element = useRender({
      defaultTagName: "button",
      props: mergeProps<"button">(defaultProps, props),
      ref: forwardedRef,
      render,
    });
    if (!hintable || !element) return element as React.ReactElement;
    return <Tip label={tooltip} side={tooltipSide}>{element}</Tip>;
  },
);
