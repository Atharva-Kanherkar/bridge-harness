"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/lib/utils";
import { chatButtonVariants } from "@/components/ui/button-chat";
import { useLook } from "@/components/ui/look";
import { pendingClass } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";

/**
 * The button standard (docs/design/design-system.md). Every control that acts
 * is one of these: 29px tall, 4px corners, a 13px medium label, a 14px icon.
 * `compact` is the one step down, for a dense row or a button inside a field.
 *
 * `bridge/button-standard` holds feature code to these names.
 */
export const buttonVariants = cva(
  "relative inline-flex shrink-0 cursor-default select-none items-center justify-center whitespace-nowrap rounded-control font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_.lucide]:stroke-[1.6]",
  {
    defaultVariants: { size: "default", variant: "default" },
    variants: {
      size: {
        default: "h-control gap-2 px-3 text-ui [&_svg:not([class*='size-'])]:size-3.5",
        compact: "h-control-sm gap-1.5 px-2 text-meta [&_svg:not([class*='size-'])]:size-3.5",
        icon: "h-control w-8 [&_svg:not([class*='size-'])]:size-4",
        "icon-compact": "size-control-sm [&_svg:not([class*='size-'])]:size-3.5",
        // Sits in a line of text: no box of its own, so it takes the text's size.
        inline: "h-auto gap-1 rounded-sm p-0 font-normal text-[length:inherit] [&_svg:not([class*='size-'])]:size-[1em]",
      },
      variant: {
        // The screen's one main action: filled ink.
        default: "bg-foreground text-background shadow-sm hover:bg-foreground/88 data-pressed:bg-foreground/80",
        // A real alternative to the main action, or a menu that picks a value.
        outline: "border border-foreground/14 text-foreground hover:bg-foreground/5 data-pressed:bg-foreground/8 aria-haspopup:aria-expanded:bg-foreground/5 aria-pressed:border-foreground/30 aria-pressed:bg-foreground/8",
        // Tinted: an action that belongs to the row or field it sits in.
        secondary: "bg-foreground/7 text-foreground hover:bg-foreground/10 data-pressed:bg-foreground/12 aria-haspopup:aria-expanded:bg-foreground/10 aria-pressed:bg-foreground/12",
        // Everything else. Recedes until hovered, fills while on or while its menu is
        // open. A disclosure only turns its chevron: the open content says the rest.
        ghost: "text-foreground/75 hover:bg-foreground/6 hover:text-foreground data-pressed:bg-foreground/7 data-pressed:text-foreground aria-pressed:bg-foreground/7 aria-pressed:text-foreground aria-haspopup:aria-expanded:bg-foreground/7 aria-expanded:text-foreground aria-selected:bg-foreground/7 aria-selected:text-foreground aria-[current=true]:bg-foreground/7 aria-[current=true]:text-foreground aria-[current=page]:bg-foreground/7 aria-[current=page]:text-foreground",
        // Confirms something that cannot be undone.
        destructive: "bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90 data-pressed:bg-destructive/90",
        // Offers it: a row's delete, a Disconnect beside a setting.
        "destructive-ghost": "text-destructive hover:bg-destructive/10 data-pressed:bg-destructive/10",
        // Words that act inside a sentence.
        link: "text-foreground underline-offset-4 hover:underline data-pressed:underline",
      },
    },
    compoundVariants: [
      // A link on its own line still lines up with the text above it.
      { variant: "link", size: ["default", "compact"], class: "px-0" },
    ],
  },
);

type StandardVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
type StandardSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>;
type ChatVariant = NonNullable<VariantProps<typeof chatButtonVariants>["variant"]>;
type ChatSize = NonNullable<VariantProps<typeof chatButtonVariants>["size"]>;

// Components shared with chat still use its names. Outside chat each one
// resolves to a standard button, so an app screen never draws a second style.
const STANDARD_VARIANT: Partial<Record<ChatVariant, StandardVariant>> = {
  quiet: "ghost", inherit: "ghost", tab: "ghost", text: "ghost",
  chip: "outline", dashed: "outline",
  "destructive-outline": "destructive-ghost", "destructive-quiet": "destructive-ghost",
};
const STANDARD_SIZE: Partial<Record<ChatSize, StandardSize>> = {
  "2xs": "compact", xs: "default", sm: "default", lg: "default", xl: "default",
  "icon-3xs": "icon-compact", "icon-2xs": "icon-compact", "icon-xs": "icon", "icon-sm": "icon", "icon-lg": "icon", "icon-xl": "icon",
};
// The other way round, for a shared control that uses the standard's names.
const CHAT_SIZE: Partial<Record<StandardSize, ChatSize>> = { compact: "2xs", "icon-compact": "icon-2xs" };

/** The standard button a name stands for outside chat. */
export function standardButton(variant: ChatVariant | StandardVariant = "default", size: ChatSize | StandardSize = "default"): { variant: StandardVariant; size: StandardSize } {
  const resolvedSize = STANDARD_SIZE[size as ChatSize] ?? (size as StandardSize);
  // Words in a sentence have no fill to hover, whichever name they used.
  const resolvedVariant = variant === "text" && resolvedSize === "inline" ? "link" : STANDARD_VARIANT[variant as ChatVariant] ?? (variant as StandardVariant);
  return { variant: resolvedVariant, size: resolvedSize };
}

export interface ButtonProps extends useRender.ComponentProps<"button"> {
  variant?: StandardVariant | ChatVariant;
  size?: StandardSize | ChatSize;
  /** Chat only: the composer's round send and stop. Ignored elsewhere. */
  shape?: VariantProps<typeof chatButtonVariants>["shape"];
  loading?: boolean;
  /**
   * Hover and focus hint, shown in the app's Tooltip. A string also names an
   * icon-only button for assistive tech when it has no `aria-label`.
   */
  tooltip?: React.ReactNode;
  tooltipSide?: React.ComponentProps<typeof Tip>["side"];
}

const withoutHover = (classes: string) => classes.split(" ").filter(name => !name.startsWith("hover:")).join(" ");

const block = (event: React.SyntheticEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * What a disabled button with a hint wears instead of `disabled`, which would
 * take away the hover and focus that show the hint. Presses are stopped in the
 * capture phase, before any other handler. It keeps its `type`: a form with no
 * submit button left sends itself on Enter.
 */
const refusal = {
  "aria-disabled": true,
  disabled: undefined,
  onClickCapture: block,
  onKeyDownCapture: (event: React.KeyboardEvent) => { if (event.key === "Enter" || event.key === " ") block(event); },
  onKeyUpCapture: (event: React.KeyboardEvent) => { if (event.key === " ") block(event); },
} as const;

const withoutHandlers = <T extends object>(props: T): T =>
  Object.fromEntries(Object.entries(props).filter(([name]) => !/^on[A-Z]/.test(name))) as T;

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
      shape,
      render,
      children,
      loading = false,
      tooltip,
      tooltipSide,
      disabled: disabledProp,
      ...props
    } = allProps;
    const look = useLook();
    const isDisabled: boolean = Boolean(loading || disabledProp);
    const hinted = tooltip !== undefined && tooltip !== null && tooltip !== false && tooltip !== "";
    // A `render` target may read `disabled` itself, so it keeps the real thing.
    const refusing = Boolean(disabledProp) && !loading && hinted && !render;
    const typeValue: React.ButtonHTMLAttributes<HTMLButtonElement>["type"] =
      render ? undefined : "button";

    const classes = look === "chat"
      ? chatButtonVariants({ shape, variant, size: CHAT_SIZE[size as StandardSize] ?? (size as ChatSize | undefined) })
      : buttonVariants(standardButton(variant, size));
    const defaultProps = {
      children,
      // A busy button keeps its label and wears the skeleton's sweep.
      className: cn(
        refusing ? withoutHover(classes) : classes,
        refusing && "opacity-40",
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
      props: refusing
        ? mergeProps<"button">(defaultProps, withoutHandlers(props), refusal)
        : mergeProps<"button">(defaultProps, props),
      ref: forwardedRef,
      render,
    });
    if (!hintable || !element) return element as React.ReactElement;
    return <Tip label={tooltip} side={tooltipSide}>{element}</Tip>;
  },
);
