import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/lib/utils";
import { pendingClass } from "@/components/ui/skeleton";

export const rowVariants = cva(
  "relative flex w-full min-w-0 cursor-default select-none items-center text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40",
  {
    defaultVariants: { size: "default", tone: "default", shape: "rounded" },
    variants: {
      size: {
        sm: "min-h-7 gap-1.5 px-1.5 py-0.5 text-caption",
        default: "min-h-8 gap-2 px-2 py-1 text-ui",
        lg: "min-h-10 gap-2.5 px-2.5 py-1.5 text-ui",
        rail: "h-9 gap-3 px-3 text-ui [&_.lucide]:size-4 [&_.lucide]:shrink-0 [&_.lucide]:stroke-[1.6]",
        "rail-lines": "min-h-9 px-3 py-1.5 text-ui",
        card: "min-h-14 gap-3 px-4 py-3.5 text-ui",
        bare: "gap-2 text-ui",
        cells: "gap-0 text-ui",
        stretched: "static block w-auto max-w-full truncate text-ui font-medium after:absolute after:inset-0 after:rounded-[inherit] focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
      },
      tone: {
        default:
          "text-foreground hover:bg-accent data-[active=true]:bg-accent aria-selected:bg-accent aria-pressed:bg-accent aria-[current=true]:bg-accent",
        muted:
          "text-muted-foreground hover:bg-accent hover:text-foreground data-[active=true]:bg-accent data-[active=true]:text-foreground aria-selected:bg-accent aria-selected:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground",
        selection:
          "text-foreground hover:bg-accent data-[active=true]:bg-selection data-[active=true]:text-selection-foreground data-[active=true]:hover:bg-selection aria-selected:bg-selection aria-selected:text-selection-foreground aria-selected:hover:bg-selection",
        nav: "text-muted-foreground hover:bg-accent hover:text-foreground data-[active=true]:bg-selection data-[active=true]:font-medium data-[active=true]:text-selection-foreground data-[active=true]:hover:bg-selection",
        rail: "text-foreground/75 hover:bg-foreground/5 hover:text-foreground data-[active=true]:bg-foreground/9 data-[active=true]:font-medium data-[active=true]:text-foreground aria-selected:bg-foreground/9 aria-selected:text-foreground",
        tab: "text-foreground hover:bg-accent aria-selected:bg-card aria-selected:shadow-control aria-selected:hover:bg-card",
        strip: "text-muted-foreground hover:text-foreground aria-selected:text-foreground",
        choice: "border border-border text-foreground hover:border-foreground/25 hover:bg-accent aria-checked:border-info/60 aria-checked:bg-info/10 aria-checked:hover:bg-info/10 aria-pressed:border-info/60 aria-pressed:bg-info/10",
        tile: "border border-foreground/12 text-foreground hover:border-foreground/30 aria-checked:border-foreground/70 aria-checked:bg-foreground/6 aria-checked:ring-1 aria-checked:ring-foreground/70",
        surface: "u-surface text-foreground hover:bg-accent",
        destructive: "text-destructive hover:bg-destructive/10 data-[active=true]:bg-destructive/10",
        plain: "text-muted-foreground hover:text-foreground",
      },
      shape: {
        rounded: "rounded-md",
        card: "rounded-lg",
        panel: "rounded-card",
        flush: "rounded-none",
        app: "rounded-app",
      },
    },
  },
);

export interface RowButtonProps extends useRender.ComponentProps<"button"> {
  size?: VariantProps<typeof rowVariants>["size"];
  tone?: VariantProps<typeof rowVariants>["tone"];
  shape?: VariantProps<typeof rowVariants>["shape"];
  active?: boolean;
  loading?: boolean;
}

export const RowButton = React.forwardRef<HTMLButtonElement, RowButtonProps>(
  function RowButton(
    { className, size, tone, shape, active, loading = false, render, disabled, ...props },
    forwardedRef,
  ): React.ReactElement {
    const defaultProps = {
      className: cn(rowVariants({ className, size, tone, shape }), pendingClass(loading)),
      "data-active": active ? "true" : undefined,
      "aria-busy": loading || undefined,
      disabled: Boolean(loading || disabled),
      "data-slot": "row",
      type: render ? undefined : ("button" as const),
    };
    return useRender({
      defaultTagName: "button",
      props: mergeProps<"button">(defaultProps, props),
      ref: forwardedRef,
      render,
    }) as React.ReactElement;
  },
);
