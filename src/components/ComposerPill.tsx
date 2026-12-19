import type { ClipboardEvent, KeyboardEvent, MutableRefObject, ReactNode } from "react";
import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowUp, Paperclip, Square, X } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { useLatest } from "../useLatest";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import type { ComposerAttachment } from "@/pasteAttachments";
import type { BrowserSelectionContext } from "../browserSelection";
import { chipDetail, chipSummary, type ReferenceChipModel } from "../referenceChip";
import { VoiceControls, VoiceStatus, voiceIsBusy } from "./VoiceControls";
import { useSmoothDictation } from "./smoothText";
import { ComposerReplyBanner } from "./ReplyContext";
import { harnessLabel } from "../utils";
import type { ReplyTarget } from "@/replyTo";
import type { VoiceDraftSegments, VoiceView, VoiceState } from "@/voiceDictation";
import type { VoiceRecoveryAction } from "@/protocol/generated/protocol";
import { shellCommand } from "@/transcript/shellRun";

/// The model slot of a chat drawn without the model picker (an imported chat):
/// the harness's name as plain text. It truncates like the picker's chip, so a
/// narrow composer shortens the name instead of drawing it over the next control.
export function ComposerHarnessLabel({ harness }: { harness: string }) {
  const label = harnessLabel(harness);
  return <span data-composer-harness-label="" className="inline-flex h-8 min-w-0 items-center rounded-full px-2.5 text-ui text-foreground/75"><span className="truncate">{label}</span></span>;
}

export type ComposerCaretRequest = { text: string; caret: number; nonce: number };

export function useCaretRequest(): readonly [
  ComposerCaretRequest | undefined,
  (text: string, caret: number) => void,
  () => void,
] {
  const [request, setRequest] = useState<ComposerCaretRequest | undefined>(undefined);
  const nonceRef = useRef(0);
  const requestCaret = useCallback((text: string, caret: number) => {
    nonceRef.current += 1;
    setRequest({ text, caret, nonce: nonceRef.current });
  }, []);
  const clearCaret = useCallback(() => {
    setRequest(undefined);
  }, []);
  return [request, requestCaret, clearCaret] as const;
}

export type ComposerPillProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onSelectionChange?: (start: number, end: number) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  /// Intercepts the paste before the textarea's default text insertion. The
  /// handler decides whether the paste stays text or becomes attachments —
  /// calling `preventDefault` there is what stops the default insertion.
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  /// Present when this surface accepts image attachments; renders the preview
  /// chips above the input and lets Enter send with no text at all.
  attachments?: ComposerAttachment[];
  browserSelections?: readonly BrowserSelectionContext[];
  onRemoveBrowserSelection?: (id: string) => void;
  onAttachFiles?: (files: File[]) => void;
  onRemoveAttachment?: (id: string) => void;
  /// The earlier agent reply the next message answers, drawn as a banner
  /// above the input. ✕ calls `onCancelReply`; the preview calls `onRevealReply`.
  replyTo?: ReplyTarget;
  onCancelReply?: () => void;
  onRevealReply?: () => void;
  placeholder?: string;
  disabled?: boolean;
  working?: boolean;
  /// What submitting does while the agent is working. `steer` means the provider
  /// takes the words into the turn in flight; `queue` means they are held and
  /// delivered at its next phase boundary. Omitted keeps the composer read-only
  /// during a turn, for surfaces that genuinely cannot be steered.
  activeAction?: "steer" | "queue";
  activeActionNote?: string;
  onStop?: () => void;
  voiceAvailable?: boolean;
  voiceState?: VoiceState;
  voicePreview?: string;
  voiceDraftPreview?: string;
  voiceSegments?: VoiceDraftSegments;
  voiceAudioLevel?: number;
  voiceStartingPhase?: VoiceView["startingPhase"];
  voiceNotice?: string;
  voiceError?: string;
  voiceUnavailableReason?: string;
  /** What the provider says fixes it; nothing is offered for transient states. */
  voiceRecovery?: VoiceRecoveryAction;
  voiceProviderLabel?: string;
  onVoiceStart?: () => void;
  onVoiceStop?: () => void;
  onVoiceCancel?: () => void;
  onVoiceRetry?: () => void;
  onVoiceSetup?: () => void;
  onVoicePrewarm?: () => void;
  /// Agents this chat started are still running while its own turn is idle.
  /// Stop stays offered, but Send is a plain send: words go to the
  /// orchestrator, never into an agent.
  agentsWorking?: boolean;
  /// Immediate feedback after Stop until the turn actually clears.
  stopping?: boolean;
  /// Lets the owner put the caret back in the composer after an action of its
  /// own — opening the file picker is useless if the user then has to click
  /// into the box to filter it.
  inputRef?: MutableRefObject<HTMLTextAreaElement | null>;
  /// Programmatic caret placement to apply once the composer commits `text`.
  caretRequest?: ComposerCaretRequest;
  /// Called once `caretRequest` has been applied so the owner clears it and
  /// remounts do not replay a stale focus/selection command.
  onCaretRequestApplied?: () => void;
  /// Optional control immediately after the attachment button.
  leading?: ReactNode;
  trailing?: ReactNode;
  /// The model chip (ChatModelControl) that leads the controls row, below the
  /// input. Restyle target 2a: the chip sits at the composer's leading edge with
  /// the access control beside it, rather than riding the far-right `trailing`
  /// slot. Optional so surfaces that keep the model picker on the right still work.
  modelControl?: ReactNode;
  /// The chat's controls after `modelControl`, behind a hairline divider:
  /// tools and chat options. The access mode lives in the model picker's
  /// footer and only joins this row for a chat drawn without the picker.
  accessControl?: ReactNode;
  /// The context strip, a row just below the composer frame. The hero leaves
  /// more room above it, since the new-chat row carries the boxed mode toggle.
  footer?: ReactNode;
  /// A line attached to the top of the frame, above the input, behind a
  /// hairline: the work shelf. Absent by default; it never reserves height.
  header?: ReactNode;
  className?: string;
  /// `inline` puts Stop and Send on the textarea's row, for surfaces that hold
  /// several composers at once (Mission Control tiles).
  layout?: "hero" | "dock" | "inline";
  autocomplete?: { controls: string; activeDescendant?: string };
  /// The inline typeahead's continuation of `value`, rendered as ghost text
  /// right after it. Only ever shown while the caret sits at the end of the
  /// draft — a suggestion for text the user has since moved away from would
  /// be misleading, not helpful.
  suggestion?: string;
  /// Accept `suggestion` — appends it to `value`. Bound to Tab, and only when
  /// a suggestion is showing and the caret is still at the end of the draft.
  onAcceptSuggestion?: () => void;
  /** Reference chips for `brio_…`/`@session:` tokens currently in the draft. */
  references?: ReferenceChipModel[];
  /** Remove a chip: strip its token from the draft. */
  onRemoveReference?: (chip: ReferenceChipModel) => void;
  /** Present when a leading `!` runs the line as a shell command, the way
   *  Claude Code's CLI does. `folder` names where it runs. */
  shell?: { folder?: string };
};

const ACTIVE_ACTION_LABEL = { steer: "Steer", queue: "Queue" } as const;

/** Keys an owner's `onKeyDown` acts on. Before one reaches it, the owner is
 *  handed the box's latest text, so a menu or a send never reads an older draft. */
const OWNER_KEYS = new Set(["Enter", "Tab", "Escape", "ArrowUp", "ArrowDown"]);

export function ComposerPill(props: ComposerPillProps) {
  const {
  value,
  onChange,
  onSelectionChange,
  onPaste,
  attachments,
  browserSelections = [],
  onRemoveBrowserSelection,
  onAttachFiles,
  onRemoveAttachment,
  replyTo,
  onCancelReply,
  onRevealReply,
  placeholder = "Ask Bridge…",
  disabled,
  working,
  activeAction,
  activeActionNote,
  onStop,
  voiceAvailable = false,
  voiceState = "idle",
  voicePreview,
  voiceDraftPreview,
  voiceSegments,
  voiceAudioLevel,
  voiceStartingPhase,
  voiceNotice,
  voiceError,
  voiceUnavailableReason,
  voiceRecovery,
  voiceProviderLabel,
  onVoiceStart,
  onVoiceStop,
  onVoiceCancel,
  onVoiceRetry,
  onVoiceSetup,
  onVoicePrewarm,
  agentsWorking = false,
  stopping = false,
  inputRef,
  caretRequest,
  onCaretRequestApplied,
  leading,
  trailing,
  modelControl,
  accessControl,
  footer,
  header,
  className,
  layout = "dock",
  autocomplete,
  suggestion,
  references = [],
  onRemoveReference,
  shell,
  } = props;
  // Typing stays local. A keystroke renders this component alone, and the
  // owner hears of it in a transition: in a busy app the owner's render (all
  // of App, with a long chat and others streaming) can take tens of
  // milliseconds, and drawn first it made every keystroke wait for it. React
  // renders a transition in slices and drops it for the next keystroke.
  const [draft, setDraft] = useState(value);
  const draftRef = useRef(value);
  // Texts handed to `onChange` that the owner has not yet given back as `value`.
  const handedRef = useRef<string[]>([]);
  const propsRef = useRef(props);
  useLayoutEffect(() => { propsRef.current = props; });
  useLayoutEffect(() => {
    const handed = handedRef.current;
    if (value === draftRef.current) { handed.length = 0; return; }
    // The owner caught up with an earlier keystroke; the box is still ahead.
    const at = handed.indexOf(value);
    if (at >= 0) { handed.splice(0, at + 1); return; }
    // Anything else is the owner's own edit (a picked command, a send
    // clearing the box, another chat's draft), and it wins.
    handed.length = 0;
    draftRef.current = value;
    setDraft(value);
  }, [value]);
  /** Hand the owner the box's text now, before an action that reads it. */
  const catchUp = () => {
    const text = draftRef.current;
    if (propsRef.current.value === text) return;
    handedRef.current.length = 0;
    flushSync(() => propsRef.current.onChange(text));
  };
  const reportedSelection = useRef<[number, number]>();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const onCaretRequestAppliedLatest = useLatest(onCaretRequestApplied);
  const appliedCaretNonceRef = useRef(0);
  useLayoutEffect(() => {
    if (!caretRequest || caretRequest.nonce === appliedCaretNonceRef.current) return;
    if (draft !== caretRequest.text) return;
    const node = textareaRef.current;
    if (!node || node.value !== caretRequest.text) return;
    appliedCaretNonceRef.current = caretRequest.nonce;
    node.focus();
    node.setSelectionRange(caretRequest.caret, caretRequest.caret);
    onCaretRequestAppliedLatest.current?.();
  }, [caretRequest, draft, onCaretRequestAppliedLatest]);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // Ghost text only makes sense continuing from where typing left off. Selection
  // changes do not re-render on their own, so a click into the middle of the
  // draft would leave the overlay painted; `caretEpoch` exists only to force a
  // render when the caret moves. Tab itself reads the caret live, so it cannot
  // accept a suggestion the overlay has not yet had a chance to hide.
  const caretAtEnd = () => {
    const node = textareaRef.current;
    return !!node && node.selectionStart === draftRef.current.length && node.selectionEnd === draftRef.current.length;
  };
  const [, setCaretEpoch] = useState(0);
  const voiceBusy = voiceIsBusy(voiceState);
  const displayValue = voiceBusy ? voiceDraftPreview ?? (voicePreview || draft) : draft;
  const dictatedTarget = voiceBusy
    ? voiceSegments
      ? voiceSegments.finalized + voiceSegments.separator + voiceSegments.provisional
      : (voicePreview ?? "")
    : "";
  const finalizedLen = voiceBusy && voiceSegments ? voiceSegments.finalized.length : 0;
  const smoothDictation = useSmoothDictation(dictatedTarget, voiceBusy);
  const showVoiceOverlay = voiceBusy && dictatedTarget.length > 0;
  const shownFinalized = showVoiceOverlay ? smoothDictation.text.slice(0, finalizedLen) : "";
  const shownProvisional = showVoiceOverlay ? smoothDictation.text.slice(finalizedLen) : "";
  const voicePrefix = voiceSegments ? voiceSegments.before + voiceSegments.lead : "";
  const voiceSuffix = voiceSegments ? voiceSegments.trail + voiceSegments.after : "";
  // The live caret, read in render on purpose: `caretEpoch` re-renders when it moves.
  // A suggestion continues the owner's text, so it waits until the owner has the box's.
  // oxlint-disable-next-line react/refs -- the caret position lives in the DOM, not in state
  const showSuggestion = !voiceBusy && !!suggestion && draft === value && caretAtEnd();
  const noteCaret = () => {
    setCaretEpoch(n => n + 1);
    const node = textareaRef.current;
    if (!node || !onSelectionChange) return;
    // Every keyup and click lands here: only a caret that moved is news, and it is never urgent.
    const { selectionStart: start, selectionEnd: end } = node;
    const last = reportedSelection.current;
    if (last && last[0] === start && last[1] === end) return;
    reportedSelection.current = [start, end];
    startTransition(() => onSelectionChange(start, end));
  };
  const syncOverlayScroll = () => {
    const overlay = overlayRef.current;
    const textarea = textareaRef.current;
    if (overlay && textarea) overlay.scrollTop = textarea.scrollTop;
  };
  const attachmentInput = useRef<HTMLInputElement>(null);
  const isHero = layout === "hero";
  const isInline = layout === "inline";
  // Shell mode: the draft is a command line, not a message.
  const shellDraft = shell ? shellCommand(draft) : null;
  const shellActive = shellDraft !== null;
  const fieldMetrics = cn(
    "w-full whitespace-pre-wrap wrap-break-word leading-relaxed tracking-tight",
    shellActive && "font-mono",
    isInline ? "text-sm" : "text-message",
    isHero ? "min-h-16 max-h-44 px-1 py-1" : "min-h-7 max-h-35 px-1 py-0.5",
  );
  // A working agent is exactly when supervision is worth the most, so a turn in
  // flight no longer locks the composer. Where an active turn cannot take input
  // at all (`activeAction` omitted) the old behaviour stands.
  const steerable = !!working && !!activeAction;
  const locked = !!disabled || (!!working && !activeAction);
  const hasAttachments = !!attachments && attachments.length > 0;
  // An image is a message on its own: a send with no text must stay possible.
  // A bare `!` has nothing to run.
  const sendable = (text: string) => {
    const command = shell ? shellCommand(text) : null;
    return command !== null ? command.length > 0 : text.trim().length > 0 || hasAttachments;
  };
  const canSend = !locked && !voiceBusy && sendable(draft);
  // The same, read from the box itself: a key typed in the frame Enter lands in has not rendered yet.
  const canSendNow = () => !locked && !voiceBusy && sendable(draftRef.current);
  // Enter stops or sends only if the composer has focus. Dictation starts from
  // a pointer press that may leave focus nowhere, so take it back at both ends.
  const formRef = useRef<HTMLFormElement | null>(null);
  const wasVoiceBusy = useRef(voiceBusy);
  useEffect(() => {
    if (wasVoiceBusy.current === voiceBusy) return;
    wasVoiceBusy.current = voiceBusy;
    const form = formRef.current;
    if (!form) return;
    if (!voiceBusy && document.activeElement?.hasAttribute("data-voice-control")) { textareaRef.current?.focus({ preventScroll: true }); return; }
    if (form.contains(document.activeElement)) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, [voiceBusy]);
  const submitLabel = shellActive ? "Run" : steerable ? ACTIVE_ACTION_LABEL[activeAction] : "Send";

  return (
    <div className={cn("w-full", isHero ? "mx-auto max-w-3xl" : isInline ? "px-2 pb-2 pt-1.5" : "mx-auto max-w-conversation-frame px-4 pb-3 pt-2 sm:px-8 sm:pb-4", className)}>
      {/* The pill's box also anchors any floating composer controls. */}
      <div data-composer-frame className="relative">
        <form
          ref={formRef}
          className={cn(
            "@container/composer relative flex flex-col rounded-composer",
            // Resting surface: its own fill a step above the canvas, no blur,
            // with the input tone as its hairline.
            "border border-composer-border bg-composer shadow-control",
            "transition-colors duration-200",
          )}
          onSubmit={event => {
            event.preventDefault();
            if (!canSendNow()) return;
            catchUp();
            propsRef.current.onSubmit();
          }}
          onKeyDownCapture={event => {
            if (!voiceBusy || event.nativeEvent.isComposing) return;
            if (event.key === "Escape" || (event.key === "Enter" && !(event.target instanceof Element && event.target.closest("button")))) {
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Escape") onVoiceCancel?.();
              else if (voiceState !== "stopping") onVoiceStop?.();
            }
          }}
        >
          {header}
          {replyTo && <ComposerReplyBanner target={replyTo} onCancel={onCancelReply} onReveal={onRevealReply} />}
          {/* Keep workspace metadata outside the writing surface. */}
          <div className={cn("flex flex-col gap-1", isHero ? "px-4 py-3.5 sm:px-5 sm:py-4" : isInline ? "py-1 pl-2.5 pr-1" : "px-3 py-2")}>
          {shellActive && <div data-shell-mode className="flex min-w-0 items-center gap-1.5 px-1 pt-0.5 text-meta text-muted-foreground">
            <APP_GLYPHS.terminals aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="shrink-0 font-medium text-foreground">Shell</span>
            <span className="min-w-0 truncate">Runs in {shell?.folder ?? "this chat's folder"}. The agent sees the output with your next message.</span>
          </div>}
          {references.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 px-1 pt-0.5">
              {references.map(chip => {
                const unknown = chip.resolved.kind === "unknown";
                return (
                  <Tip key={chip.token} label={chip.token}><span
                    className={cn(
                      "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-1 text-caption leading-4",
                      unknown ? "border-warning/40 bg-warning/10 text-warning" : "border-border bg-accent/60 text-foreground",
                    )}
                  >
                    <span className="truncate font-medium">{chipSummary(chip.resolved)}</span>
                    <span className="truncate text-muted-foreground">{chipDetail(chip.resolved)}</span>
                    {onRemoveReference && (
                      <Button
                        variant="quiet"
                        size="icon-2xs"
                        shape="round"
                        aria-label={`Remove ${chipSummary(chip.resolved)} from this message`}
                        onClick={() => onRemoveReference(chip)}
                      ><X aria-hidden="true" /></Button>
                    )}
                  </span></Tip>
                );
              })}
            </div>
          )}
          {browserSelections.length > 0 && <div className="flex flex-wrap gap-2 px-3 pt-3" aria-label="Attached browser selections">
            {browserSelections.map(selection => <Tip key={selection.id} label={`${selection.url}\n${selection.selector}`}><div className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-muted px-2 py-1.5 text-caption">
              <span className="min-w-0"><span className="block truncate font-medium">{selection.title || "Selected element"}</span><span className="block truncate text-muted-foreground">Page element · {selection.selector}</span></span>
              {onRemoveBrowserSelection && <Button variant="quiet" size="icon-2xs" aria-label="Remove browser selection" onClick={() => onRemoveBrowserSelection(selection.id)}><X aria-hidden="true" /></Button>}
            </div></Tip>)}
          </div>}
          {hasAttachments && (
            <div className="flex flex-wrap items-center gap-2 px-1 pt-0.5">
              {attachments!.map(attachment => (
                <div
                  key={attachment.id}
                  className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-accent"
                >
                  <img
                    src={attachment.dataUri}
                    alt={`Attached image, ${attachment.mediaType}`}
                    className="h-full w-full object-cover"
                  />
                  {onRemoveAttachment && (
                    <Button
                      variant="secondary"
                      size="icon-2xs"
                      shape="round"
                      onClick={() => onRemoveAttachment(attachment.id)}
                      className="absolute right-0.5 top-0.5"
                      aria-label="Remove attached image"
                      disabled={locked || voiceBusy}
                    >
                      <X strokeWidth={2} aria-hidden="true" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className={isInline ? "flex items-end gap-1.5" : "contents"}>
          <div className={cn("relative", isInline && "min-w-0 flex-1 self-center")}>
            <div aria-hidden="true" className={cn(fieldMetrics, "invisible select-none overflow-hidden")}>
              {/* A zero-width space keeps a final newline in the measured height.
                  It holds the placeholder as real text, so it never joins a selection. */}
              {displayValue || placeholder}{"\u200b"}
            </div>
            {showVoiceOverlay && (
              <div
                ref={overlayRef}
                aria-hidden="true"
                data-voice-overlay=""
                className={cn(fieldMetrics, "pointer-events-none absolute inset-0 select-none overflow-hidden")}
              >
                {voicePrefix && <span className="text-foreground">{voicePrefix}</span>}
                {shownFinalized && <span data-voice-finalized="" className="text-foreground">{shownFinalized}</span>}
                {shownProvisional && <span data-voice-provisional="" className="text-muted-foreground">{shownProvisional}</span>}
                {voiceSuffix && <span className="text-foreground">{voiceSuffix}</span>}
              </div>
            )}
            {showSuggestion && (
              <div
                ref={overlayRef}
                aria-hidden="true"
                className={cn(fieldMetrics, "pointer-events-none absolute inset-0 select-none overflow-hidden")}
              >
                <span className="invisible">{draft}</span>
                <span className="text-muted-foreground/50">{suggestion}</span>
              </div>
            )}
            {/* oxlint-disable-next-line bridge/no-raw-controls -- the composer's own editing surface, measured against its mirror */}
            <textarea
              ref={node => {
                textareaRef.current = node;
                if (inputRef) inputRef.current = node;
              }}
              value={displayValue}
              aria-label="Message Bridge"
              aria-description={voiceBusy ? "Provisional dictation. Finish to edit before sending." : undefined}
              rows={1}
              placeholder={placeholder}
              disabled={locked}
              readOnly={voiceBusy}
              role={autocomplete ? "combobox" : undefined}
              aria-autocomplete={autocomplete ? "list" : undefined}
              aria-expanded={autocomplete ? true : undefined}
              aria-controls={autocomplete?.controls}
              aria-activedescendant={autocomplete?.activeDescendant}
              onChange={event => {
                if (voiceBusy) return;
                const text = event.target.value;
                draftRef.current = text;
                setDraft(text);
                handedRef.current.push(text);
                startTransition(() => onChange(text));
                noteCaret();
              }}
              onSelect={noteCaret}
              onClick={noteCaret}
              onKeyUp={noteCaret}
              onScroll={syncOverlayScroll}
              onPaste={event => {
                if (voiceBusy) { event.preventDefault(); return; }
                // The owner owns the policy: intercept-and-become-attachments
                // (preventDefault) or fall through to normal text insertion.
                onPaste?.(event);
              }}
              onKeyDown={event => {
                if (voiceBusy) return;
                if (OWNER_KEYS.has(event.key) && !event.nativeEvent.isComposing) catchUp();
                // The owner's handlers as of the catch-up, not this render's.
                const owner = propsRef.current;
                owner.onKeyDown?.(event);
                if (event.defaultPrevented) return;
                // Read the caret live: `showSuggestion` can lag a click that has
                // not yet flushed through `onSelect`.
                if (event.key === "Tab" && !event.shiftKey && !event.nativeEvent.isComposing && owner.suggestion && caretAtEnd() && owner.onAcceptSuggestion) {
                  event.preventDefault();
                  owner.onAcceptSuggestion();
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (canSendNow()) owner.onSubmit();
                }
              }}
              className={cn(
                fieldMetrics,
                "absolute inset-0 z-10 h-full resize-none select-text overflow-x-hidden overflow-y-auto scrollbar-none! bg-transparent outline-none placeholder:text-muted-foreground",
                showVoiceOverlay ? "caret-transparent text-transparent" : "text-foreground",
              )}
            />
          </div>

          <VoiceStatus state={voiceState} startingPhase={voiceStartingPhase} audioLevel={voiceAudioLevel} providerLabel={voiceProviderLabel} error={voiceError} notice={voiceNotice} />

          <div className={cn("flex min-h-8 items-center gap-2", isInline ? "shrink-0" : "justify-between")}>
            {/* Leading edge of the controls row: the model chip, then the chat's
                controls behind a hairline divider. Pulled in by the field's own
                inset so the chip's icon starts on the text column. It is the
                side that gives way in a narrow composer: the model name
                truncates so attach, mic and Send never wrap to a row of their
                own. Truncating alone cannot make room once the name is gone,
                so the row's labels also collapse by the composer's width
                (42rem, 32rem, 28rem, 24rem; testing/fix-composer-zoom-overlap-1565.md)
                and the controls never paint over each other (#1565).
                scripts/check-composer-row.mjs measures it in a browser. */}
            {(!isInline || modelControl || accessControl) && <div className={cn("flex min-w-0 items-center gap-1.5", !isInline && "-ml-1 flex-1")}>
              {modelControl && <div className="flex min-w-0">{modelControl}</div>}
              {modelControl && accessControl ? <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" /> : null}
              {accessControl && <div className="flex shrink-0 items-center gap-1.5">{accessControl}</div>}
            </div>}

            <div className="ml-auto flex shrink-0 items-center justify-end gap-1">
              {trailing}
              {onAttachFiles && <>
                <input ref={attachmentInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple className="hidden" aria-label="Choose images" onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  if (files.length && !voiceBusy) onAttachFiles(files);
                }} />
                <Button variant="quiet" size="icon-sm" disabled={locked || voiceBusy} aria-label="Attach images" tooltip="Attach images" onClick={() => attachmentInput.current?.click()}><Paperclip aria-hidden="true" /></Button>
              </>}
              {leading}
              {onVoiceStart && onVoiceStop && <VoiceControls state={voiceState} available={voiceAvailable} disabled={locked}
                unavailableReason={voiceUnavailableReason} providerLabel={voiceProviderLabel} error={voiceError} recovery={voiceRecovery}
                onStart={onVoiceStart} onStop={onVoiceStop} onCancel={onVoiceCancel} onRetry={onVoiceRetry} onSetup={onVoiceSetup} onPrewarm={onVoicePrewarm} />}
              {/* Stop and submit are separate actions, and while a turn is running
                  both are present: sending guidance must never read as cancelling
                  the work. */}
              {(working || stopping || agentsWorking) && onStop && (
                <Button
                  variant="outline"
                  size="icon-sm"
                  onClick={onStop}
                  disabled={stopping}
                  tooltip={!working && agentsWorking ? "Stop the agents this chat started" : undefined}
                  loading={stopping}
                  aria-label={stopping ? "Stopping" : "Stop"}
                >
                  <Square className="size-3.5 fill-current" aria-hidden="true" />
                </Button>
              )}
              {(!working || steerable) && (
                <Button
                  type="submit"
                  variant={canSend ? "default" : "secondary"}
                  size={steerable || shellActive ? "sm" : "icon-sm"}
                  shape="round"
                  disabled={!canSend}
                  aria-label={submitLabel}
                  tooltip={shellActive ? undefined : working ? activeActionNote ?? (activeAction === "queue" ? "Held until the current step finishes" : "Send guidance into the live turn") : undefined}
                >
                  {(steerable || shellActive) && <span>{submitLabel}</span>}
                  <ArrowUp strokeWidth={2.5} aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
          </div>
          </div>
        </form>
      </div>
      {footer && <div className={isHero ? "pt-3" : "pt-1.5"}>{footer}</div>}
    </div>
  );
}
