"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export type ComposerLayout = "hero" | "dock" | "inline";

export function composerFieldMetrics({
  layout = "dock",
  monospace = false,
  empty = false,
}: {
  layout?: ComposerLayout;
  monospace?: boolean;
  empty?: boolean;
}): string {
  const isHero = layout === "hero";
  const isInline = layout === "inline";
  return cn(
    "w-full whitespace-pre-wrap wrap-break-word leading-relaxed tracking-tight",
    monospace && "font-mono",
    empty ? "text-ui" : isInline ? "text-sm" : "text-message",
    isHero ? "min-h-16 max-h-44 px-1 py-1" : "min-h-7 max-h-35 px-1 py-0.5",
  );
}

export interface ComposerFrameProps {
  layout?: ComposerLayout;
  flush?: boolean;
  formRef?: React.Ref<HTMLFormElement>;
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
  onKeyDownCapture?: React.KeyboardEventHandler<HTMLFormElement>;
  header?: React.ReactNode;
  popover?: React.ReactNode;
  footer?: React.ReactNode;
  status?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

export function ComposerFrame({
  layout = "dock",
  flush = false,
  formRef,
  onSubmit,
  onKeyDownCapture,
  header,
  popover,
  footer,
  status,
  className,
  children,
}: ComposerFrameProps): React.ReactElement {
  const isHero = layout === "hero";
  const isInline = layout === "inline";
  return (
    <div
      data-slot="composer-frame"
      data-layout={layout}
      className={cn(
        "w-full",
        !flush && (
          isHero
            ? "mx-auto max-w-3xl"
            : isInline
              ? "px-2 pb-2 pt-1.5"
              : "mx-auto max-w-conversation-frame px-4 pb-3 pt-2 sm:px-8 sm:pb-4"
        ),
        className,
      )}
    >
      <div data-composer-frame className="relative">
        {popover && (
          <div data-composer-popover="" className="absolute inset-x-0 bottom-full z-20 mb-2">
            {popover}
          </div>
        )}
        <form
          ref={formRef}
          className={cn(
            "@container/composer relative flex flex-col rounded-composer",
            "border border-composer-border bg-composer shadow-control",
            "transition-colors duration-200",
          )}
          onSubmit={onSubmit}
          onKeyDownCapture={onKeyDownCapture}
        >
          {header}
          <div
            data-composer-body=""
            className={cn(
              "flex flex-col",
              isHero
                ? "gap-2 px-4 py-3.5 sm:px-5 sm:py-4"
                : isInline
                  ? "gap-1 py-1 pl-2.5 pr-1"
                  : "gap-1.5 px-3.5 py-2.5",
            )}
          >
            {children}
          </div>
        </form>
      </div>
      {footer && (
        <div data-composer-footer="" className={cn("px-1", isHero ? "pt-3" : "pt-1.5")}>
          {footer}
        </div>
      )}
      {status && (
        <div data-composer-status="" className="px-1 pt-1.5">
          {status}
        </div>
      )}
    </div>
  );
}

export interface ComposerFieldProps
  extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "rows"> {
  value: string;
  layout?: ComposerLayout;
  monospace?: boolean;
  hideInputText?: boolean;
  overlay?: React.ReactNode;
  overlayProps?: React.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
}

export const ComposerField = React.forwardRef<HTMLTextAreaElement, ComposerFieldProps>(
  function ComposerField(
    {
      value,
      placeholder,
      layout = "dock",
      monospace = false,
      hideInputText = false,
      overlay,
      overlayProps,
      onScroll,
      className,
      ...rest
    },
    forwardedRef,
  ): React.ReactElement {
    const isInline = layout === "inline";
    const overlayRef = React.useRef<HTMLDivElement | null>(null);
    const typedMetrics = composerFieldMetrics({ layout, monospace });
    const mirrorMetrics = composerFieldMetrics({ layout, monospace, empty: value.length === 0 });

    return (
      <div data-slot="composer-field" className={cn("relative", isInline && "min-w-0 flex-1 self-center")}>
        <div
          aria-hidden="true"
          data-composer-mirror=""
          className={cn(mirrorMetrics, "invisible select-none overflow-hidden")}
        >
          {value || placeholder}{"\u200b"}
        </div>
        {overlay && (
          <div
            ref={overlayRef}
            aria-hidden="true"
            {...overlayProps}
            className={cn(
              typedMetrics,
              "pointer-events-none absolute inset-0 select-none overflow-hidden",
              overlayProps?.className,
            )}
          >
            {overlay}
          </div>
        )}
        <textarea
          ref={forwardedRef}
          value={value}
          rows={1}
          placeholder={placeholder}
          onScroll={event => {
            if (overlayRef.current) overlayRef.current.scrollTop = event.currentTarget.scrollTop;
            onScroll?.(event);
          }}
          className={cn(
            typedMetrics,
            "absolute inset-0 z-10 h-full resize-none select-text overflow-x-hidden overflow-y-auto scrollbar-none! bg-transparent outline-none placeholder:text-ui placeholder:tracking-normal placeholder:text-foreground/60",
            hideInputText ? "caret-transparent text-transparent" : "text-foreground",
            className,
          )}
          {...rest}
        />
      </div>
    );
  },
);
