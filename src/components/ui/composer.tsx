"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import type { CaretPreference } from "@/protocol/generated/protocol";
import { useCaretSettings } from "@/caretSettings";

export type ComposerLayout = "hero" | "dock" | "inline";

/**
 * Shared text metrics for the composer's editing surface and its hidden
 * mirrors. Typed text sits at reading size (`text-message` in hero/dock,
 * `text-body` in inline); the placeholder stays on the UI scale (`text-ui`, 13px)
 * so hints never loom larger than the controls around the box. The line height
 * is fixed rather than relative, so an empty field and a typed one are the same
 * height and the first character never moves the box.
 */
export function composerFieldMetrics({
  layout = "dock",
  monospace = false,
  empty = false,
}: {
  layout?: ComposerLayout;
  monospace?: boolean;
  /** True when the height mirror is measuring the placeholder rather than typed text. */
  empty?: boolean;
}): string {
  const isHero = layout === "hero";
  const isInline = layout === "inline";
  return cn(
    "w-full whitespace-pre-wrap wrap-break-word",
    monospace && "font-mono",
    empty ? "text-ui tracking-normal" : cn("tracking-tight", isInline ? "text-body" : "text-message"),
    "leading-6",
    isHero ? "min-h-16 max-h-44 px-1 py-1" : "min-h-7 max-h-35 px-1 py-0.5",
  );
}

export interface ComposerFrameProps {
  layout?: ComposerLayout;
  /** Drop the outer page gutter when the host already supplies its own padding (e.g. a docked panel). */
  flush?: boolean;
  formRef?: React.Ref<HTMLFormElement>;
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
  onKeyDownCapture?: React.KeyboardEventHandler<HTMLFormElement>;
  /** Rendered inside the top of the frame, above the writing body (e.g. work shelf, reply banner). */
  header?: React.ReactNode;
  /** Floating menu anchored directly to the frame's outer edges, never wider than the composer. */
  popover?: React.ReactNode;
  /** Metadata strip directly below the frame, aligned with the inner column. */
  footer?: React.ReactNode;
  /** Status or error line below the composer, aligned with the inner column. */
  status?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

/**
 * The composer's outer shell and slots. Owns the frame corner radius,
 * concentric inner padding, popover width anchor, and footer/status alignment
 * so feature code cannot drift out of step with the design system.
 */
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
      {/* The frame box anchors any floating composer menus to its exact width. */}
      <div data-composer-frame className="relative">
        {popover && (
          <div data-composer-popover="" className="absolute inset-x-0 bottom-full z-20 mb-2">
            {popover}
          </div>
        )}
        <form
          ref={formRef}
          data-slot="composer-host"
          className={cn(
            "@container/composer relative flex flex-col rounded-composer",
            // Resting surface: its own fill a step above the canvas, no blur,
            // with the input tone as its hairline.
            "border border-composer-border bg-composer shadow-control picture:border-transparent picture:bg-transparent",
            // Over a picture the fill and hairline are a blurred layer behind the
            // content. On the form itself the filter would make a stacking context,
            // and its menus would paint under whatever follows the composer.
            "picture:before:pointer-events-none picture:before:absolute picture:before:-inset-px picture:before:rounded-[inherit] picture:before:border picture:before:border-composer-border picture:before:bg-composer/50 picture:before:backdrop-blur-lg",
            "transition-colors duration-200",
          )}
          onSubmit={onSubmit}
          onKeyDownCapture={onKeyDownCapture}
        >
          {header && <div className="relative">{header}</div>}
          <div
            data-composer-body=""
            className={cn(
              "relative flex flex-col",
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
  /** Hides native textarea text and caret while an overlay (e.g. live dictation) paints it. */
  hideInputText?: boolean;
  /** Optional mirror-aligned overlay (dictation segments or inline typeahead ghost text). */
  overlay?: React.ReactNode;
  overlayProps?: React.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  /** Text arriving on its own, such as dictation, whose newest words stay in view. */
  follow?: ComposerFollow;
  /** The caret to draw. Defaults to the person's choice in Settings. */
  caret?: CaretPreference;
}

export interface ComposerFollow {
  /** Where in `value` the newest word on show ends. */
  at: number;
  /** How much of `value` comes after the arriving text. */
  rest: number;
}

/** How long the caret stays solid after it moves before it blinks again. */
const CARET_REST_MS = 500;

/** Keys that move the caret without typing, for the `explicit` glide. */
const NAVIGATION_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

const CARET_COLOR: Record<CaretPreference["color"], string> = {
  text: "bg-foreground border-foreground",
  accent: "bg-ring border-ring",
};

function caretInkClass(caret: CaretPreference): string {
  return cn(
    "composer-caret-ink block size-full",
    CARET_COLOR[caret.color],
    caret.style === "block" && "opacity-50",
    caret.style === "blockOutline" && "border bg-transparent",
    caret.style !== "block" && caret.style !== "blockOutline" && "rounded-full",
  );
}

/** Where and how big the caret is, in the field's own pixels. */
export interface CaretBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The caret's box for one style, from the marker that stands where the caret
 * is. `markerTop` and `markerHeight` are the marker's content box, which holds
 * the glyphs of the text beside it, not the taller line box.
 */
export function caretBox(
  caret: Pick<CaretPreference, "style" | "width">,
  marker: { left: number; top: number; height: number; charWidth: number; fontSize: number },
): CaretBox {
  const height = Math.round(marker.fontSize * 1.2);
  const top = Math.round(marker.top + (marker.height - height) / 2);
  const charWidth = Math.max(1, Math.round(marker.charWidth || marker.fontSize * 0.55));
  switch (caret.style) {
    case "line":
      return { x: marker.left, y: top, width: caret.width, height };
    case "thinLine":
      return { x: marker.left, y: top, width: 1, height };
    case "block":
    case "blockOutline":
      return { x: marker.left, y: top, width: charWidth, height };
    case "underline":
    case "thinUnderline": {
      const thickness = caret.style === "underline" ? 2 : 1;
      return { x: marker.left, y: top + height - thickness, width: charWidth, height: thickness };
    }
  }
}

/** The text before the caret, the marker standing in its place, and the rest.
 *  Built once, outside React, so each move only rewrites text. */
function caretMirrorParts(mirror: HTMLDivElement): { before: Text; marker: HTMLSpanElement; after: Text } {
  const [first, second, third] = Array.from(mirror.childNodes);
  if (mirror.childNodes.length === 3 && first instanceof Text && second instanceof HTMLSpanElement && third instanceof Text) {
    return { before: first, marker: second, after: third };
  }
  const doc = mirror.ownerDocument;
  const before = doc.createTextNode("");
  const marker = doc.createElement("span");
  marker.dataset.composerCaretMarker = "";
  const after = doc.createTextNode("");
  mirror.replaceChildren(before, marker, after);
  return { before, marker, after };
}

/** Puts the mirror's marker at `at` in `text`, over the character there if it has one. */
function markInMirror(mirror: HTMLDivElement, text: string, at: number, placeholder = ""): { marker: HTMLSpanElement; holdsChar: boolean } {
  const next = text.charAt(at);
  const holdsChar = next !== "" && next !== "\n";
  const { before, marker, after } = caretMirrorParts(mirror);
  before.data = text.slice(0, at);
  marker.textContent = holdsChar ? next : "\u200b";
  after.data = (text.length === 0 ? placeholder : text.slice(at + (holdsChar ? 1 : 0))) + "\u200b";
  return { marker, holdsChar };
}

/** How much of the followed line may be cut off before it counts as scrolled away. */
const FOLLOW_SLACK = 16;

/**
 * Keeps the line `follow` points at in view, moving the textarea and its
 * overlay together and only as far as needed. Scrolling that line out of view
 * pauses it, and scrolling it back resumes it.
 */
function useFollowText(
  value: string,
  follow: ComposerFollow | undefined,
  textareaRef: React.RefObject<HTMLTextAreaElement>,
  overlayRef: React.RefObject<HTMLDivElement>,
  mirrorRef: React.RefObject<HTMLDivElement>,
): () => void {
  const state = React.useRef({ active: false, paused: false, top: 0, rest: 0, line: { top: 0, bottom: 0 } });
  const active = follow !== undefined;
  const at = follow?.at;
  const rest = follow?.rest;

  React.useLayoutEffect(() => {
    const now = state.current;
    if (active) {
      now.active = true;
      now.paused = false;
      return;
    }
    if (!now.active) return;
    // The finished text can reach the field a render after following ends, still before the next frame.
    const frame = requestAnimationFrame(() => { now.active = false; });
    return () => cancelAnimationFrame(frame);
  }, [active]);

  React.useLayoutEffect(() => {
    const now = state.current;
    const textarea = textareaRef.current;
    const mirror = mirrorRef.current;
    if (!now.active || !textarea || !mirror) return;
    if (rest !== undefined) now.rest = rest;
    const { marker } = markInMirror(mirror, value, Math.max(0, at ?? value.length - now.rest));
    const box = marker.getBoundingClientRect();
    const style = getComputedStyle(mirror);
    const leading = Math.max(0, (Number.parseFloat(style.lineHeight) || box.height) - box.height) / 2;
    const top = box.top - mirror.getBoundingClientRect().top;
    now.line = {
      top: Math.floor(top - leading - (Number.parseFloat(style.paddingTop) || 0)),
      bottom: Math.ceil(top + box.height + leading + (Number.parseFloat(style.paddingBottom) || 0)),
    };
    if (!now.paused) now.top = Math.min(now.line.top, Math.max(now.top, now.line.bottom - textarea.clientHeight));
    // WebKit sends a textarea back to the top when its value is replaced, so a paused one is put back too.
    textarea.scrollTop = now.top;
    now.top = textarea.scrollTop;
    if (overlayRef.current) overlayRef.current.scrollTop = now.top;
  }, [value, at, rest, active, textareaRef, overlayRef, mirrorRef]);

  return React.useCallback(() => {
    const now = state.current;
    const textarea = textareaRef.current;
    if (!textarea || Math.abs(textarea.scrollTop - now.top) <= 1) return;
    now.top = textarea.scrollTop;
    now.paused = now.line.bottom - now.top - textarea.clientHeight > FOLLOW_SLACK || now.top - now.line.top > FOLLOW_SLACK;
  }, [textareaRef]);
}

/**
 * Auto-growing composer text field coupled to its invisible height mirror and
 * optional overlay. Lives in `src/components/ui/` so feature code never renders
 * a raw `<textarea>` behind a lint bypass.
 *
 * The native caret is hidden and one is drawn instead: CSS cannot size a
 * caret to the text, nor give it a width, shape or motion. A second hidden
 * mirror with the textarea's exact metrics holds the text up to the caret and
 * a marker, and the drawn caret takes the marker's place. Every update is
 * written to the DOM directly, never through React state, so typing renders
 * nothing extra.
 */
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
      follow,
      caret: caretProp,
      onScroll,
      className,
      disabled,
      ...rest
    },
    forwardedRef,
  ): React.ReactElement {
    const isInline = layout === "inline";
    const [savedCaret] = useCaretSettings();
    const caret = caretProp ?? savedCaret;
    const overlayRef = React.useRef<HTMLDivElement | null>(null);
    const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
    const caretMirrorRef = React.useRef<HTMLDivElement | null>(null);
    const caretRef = React.useRef<HTMLSpanElement | null>(null);
    const caretInkRef = React.useRef<HTMLSpanElement | null>(null);
    const empty = value.length === 0;
    const typedMetrics = composerFieldMetrics({ layout, monospace });
    const mirrorMetrics = composerFieldMetrics({ layout, monospace, empty });

    const setRefs = React.useCallback((node: HTMLTextAreaElement | null) => {
      textareaRef.current = node;
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    }, [forwardedRef]);

    // Before the caret is placed, which reads where the field is scrolled to.
    const noteScroll = useFollowText(value, follow, textareaRef, overlayRef, caretMirrorRef);

    /** Everything the measuring pass reads, kept current without re-subscribing. */
    const live = React.useRef({ value, placeholder, caret, hideInputText, disabled: Boolean(disabled) });

    const frame = React.useRef(0);
    const restTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    /** Why the caret is about to move: a glide is only for an explicit move. */
    const cause = React.useRef<"type" | "explicit" | "none">("none");
    const shown = React.useRef(false);

    const place = React.useCallback(() => {
      frame.current = 0;
      const textarea = textareaRef.current;
      const mirror = caretMirrorRef.current;
      const outer = caretRef.current;
      const ink = caretInkRef.current;
      if (!textarea || !mirror || !outer || !ink) return;
      const { value: text, placeholder: hint, caret: style, hideInputText: hidden, disabled: off } = live.current;
      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? 0;
      const focused = textarea.ownerDocument.activeElement === textarea;
      if (!focused || hidden || off || start !== end) {
        outer.hidden = true;
        shown.current = false;
        return;
      }
      const { marker, holdsChar } = markInMirror(mirror, text, start, hint);
      const fontSize = Number.parseFloat(getComputedStyle(marker).fontSize) || 15;
      // Rects, not offsetTop/offsetHeight: those round to whole pixels and set the caret a pixel low.
      const markerRect = marker.getBoundingClientRect();
      const mirrorRect = mirror.getBoundingClientRect();
      const box = caretBox(style, {
        left: markerRect.left - mirrorRect.left,
        top: markerRect.top - mirrorRect.top - textarea.scrollTop,
        height: markerRect.height,
        charWidth: holdsChar ? markerRect.width : 0,
        fontSize,
      });
      const glide = shown.current && (style.motion === "on" || (style.motion === "explicit" && cause.current === "explicit"));
      outer.dataset.glide = glide ? "true" : "false";
      outer.style.transform = `translate(${box.x}px, ${box.y}px)`;
      outer.style.width = `${box.width}px`;
      outer.style.height = `${box.height}px`;
      outer.hidden = false;
      shown.current = true;
      cause.current = "none";
      // Solid while it moves; the blink starts over once it rests.
      ink.dataset.resting = "false";
      if (restTimer.current) clearTimeout(restTimer.current);
      restTimer.current = setTimeout(() => {
        if (caretInkRef.current) caretInkRef.current.dataset.resting = "true";
      }, CARET_REST_MS);
    }, []);

    const schedule = React.useCallback(() => {
      if (frame.current) return;
      frame.current = requestAnimationFrame(place);
    }, [place]);

    React.useLayoutEffect(() => {
      live.current = { value, placeholder, caret, hideInputText, disabled: Boolean(disabled) };
      place();
    }, [place, value, placeholder, caret, hideInputText, disabled, layout, monospace]);

    React.useEffect(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const doc = textarea.ownerDocument;
      const onKeyDown = (event: KeyboardEvent) => {
        cause.current = NAVIGATION_KEYS.has(event.key) ? "explicit" : "type";
      };
      const onPointer = () => { cause.current = "explicit"; };
      // Watched only while focused: the caret is drawn only then.
      let resize: ResizeObserver | undefined;
      const onFocus = () => {
        if (!resize && typeof ResizeObserver !== "undefined") {
          resize = new ResizeObserver(schedule);
          resize.observe(textarea);
        }
        schedule();
      };
      const onBlur = () => {
        resize?.disconnect();
        resize = undefined;
        shown.current = false;
        schedule();
      };
      const onSelection = () => {
        if (doc.activeElement === textarea) schedule();
      };
      textarea.addEventListener("keydown", onKeyDown);
      textarea.addEventListener("pointerdown", onPointer);
      textarea.addEventListener("focus", onFocus);
      textarea.addEventListener("blur", onBlur);
      textarea.addEventListener("input", schedule);
      textarea.addEventListener("select", schedule);
      textarea.addEventListener("scroll", schedule);
      textarea.addEventListener("compositionupdate", schedule);
      doc.addEventListener("selectionchange", onSelection);
      if (doc.activeElement === textarea) onFocus();
      return () => {
        textarea.removeEventListener("keydown", onKeyDown);
        textarea.removeEventListener("pointerdown", onPointer);
        textarea.removeEventListener("focus", onFocus);
        textarea.removeEventListener("blur", onBlur);
        textarea.removeEventListener("input", schedule);
        textarea.removeEventListener("select", schedule);
        textarea.removeEventListener("scroll", schedule);
        textarea.removeEventListener("compositionupdate", schedule);
        doc.removeEventListener("selectionchange", onSelection);
        resize?.disconnect();
        if (frame.current) cancelAnimationFrame(frame.current);
        frame.current = 0;
        if (restTimer.current) clearTimeout(restTimer.current);
      };
    }, [schedule]);

    return (
      <div data-slot="composer-field" className={cn("relative", isInline && "min-w-0 flex-1 self-center")}>
        <div
          aria-hidden="true"
          data-composer-mirror=""
          className={cn(mirrorMetrics, "invisible select-none overflow-hidden")}
        >
          {/* A zero-width space keeps a final newline in the measured height.
              It holds the placeholder as real text, so it never joins a selection. */}
          {value || placeholder}{"\u200b"}
        </div>
        <div
          ref={caretMirrorRef}
          aria-hidden="true"
          data-composer-caret-mirror=""
          className={cn(mirrorMetrics, "pointer-events-none invisible absolute inset-0 select-none overflow-hidden")}
        />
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
          ref={setRefs}
          value={value}
          rows={1}
          placeholder={placeholder}
          disabled={disabled}
          onScroll={event => {
            noteScroll();
            if (overlayRef.current) overlayRef.current.scrollTop = event.currentTarget.scrollTop;
            onScroll?.(event);
          }}
          className={cn(
            typedMetrics,
            "absolute inset-0 z-10 h-full resize-none select-text overflow-x-hidden overflow-y-auto scrollbar-none! bg-transparent caret-transparent outline-none placeholder:text-ui placeholder:tracking-normal placeholder:text-foreground/60",
            hideInputText ? "text-transparent" : "text-foreground",
            className,
          )}
          {...rest}
        />
        <span
          ref={caretRef}
          aria-hidden="true"
          hidden
          data-composer-caret=""
          data-caret-style={caret.style}
          className="composer-caret pointer-events-none absolute left-0 top-0 z-20"
        >
          <span
            ref={caretInkRef}
            data-caret-ink=""
            data-blinking={caret.blinking}
            data-resting="false"
            className={caretInkClass(caret)}
          />
        </span>
      </div>
    );
  },
);

/** A still sample of `caret` beside a word, blinking as the composer's does. */
export function ComposerCaretPreview({ caret, className }: { caret: CaretPreference; className?: string }): React.ReactElement {
  const fontSize = 15;
  const height = Math.round(fontSize * 1.2);
  const box = caretBox(caret, { left: 0, top: 0, height, charWidth: 0, fontSize });
  return (
    <span data-caret-preview="" aria-hidden="true" className={cn("inline-flex items-center text-message leading-6 tracking-tight text-foreground", className)}>
      Bridge
      <span className="relative ml-px inline-block h-4.5 w-2.5">
        <span
          data-composer-caret=""
          data-caret-style={caret.style}
          className="composer-caret absolute left-0 top-0"
          style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: box.width, height: box.height }}
        >
          <span
            data-caret-ink=""
            data-blinking={caret.blinking}
            data-resting="true"
            className={caretInkClass(caret)}
          />
        </span>
      </span>
    </span>
  );
}
