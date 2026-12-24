import type { ClipboardEvent, KeyboardEvent, MutableRefObject, ReactNode } from "react";
import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowUp, Paperclip, Square, X } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { isImeKey } from "../imeKey";
import { useLatest } from "../useLatest";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ComposerField, ComposerFrame, type ComposerLayout } from "@/components/ui/composer";
import { ImagePreview } from "@/components/ui/image-preview";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import type { ComposerAttachment } from "@/pasteAttachments";
import { hasPicture, distinctTitle, windowLabel } from "@/appshots";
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
  return <span data-composer-harness-label="" className="inline-flex h-control min-w-0 max-w-full items-center overflow-hidden rounded-control px-1.5 text-ui text-foreground/75"><span className="truncate">{label}</span></span>;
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
  /// Images still being read. Each shows a placeholder, and Send waits for them.
  pendingImages?: number;
  /// Files are held over this chat, so the composer says what a drop does.
  dropping?: boolean;
  browserSelections?: readonly BrowserSelectionContext[];
  onRemoveBrowserSelection?: (id: string) => void;
  onAttachFiles?: (files: File[]) => void;
  /// Opens the owner's dialog for any file. Without it, as in a browser tab
  /// that cannot see the agent's disk, the paperclip takes images only.
  onPickFiles?: () => void;
  onRemoveAttachment?: (id: string) => void;
  /// Which composer this is, for an appshot taken in another app: see `appshotTargetKey`.
  appshotTarget?: string;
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
  /// Floating menu anchored to the composer frame's exact width (slash, mention, agent, harness).
  popover?: ReactNode;
  /// Status or error line below the composer, aligned with the inner column.
  status?: ReactNode;
  /// Drop the outer page gutter when the host already supplies its own padding.
  flush?: boolean;
  /// `inline` puts Stop and Send on the textarea's row, for surfaces that hold
  /// several composers at once (Mission Control tiles).
  layout?: ComposerLayout;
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
  pendingImages = 0,
  dropping = false,
  appshotTarget,
  browserSelections = [],
  onRemoveBrowserSelection,
  onAttachFiles,
  onPickFiles,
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
  popover,
  status,
  flush = false,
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
  const attachmentInput = useRef<HTMLInputElement>(null);
  const isInline = layout === "inline";
  // Shell mode: the draft is a command line, not a message.
  const shellDraft = shell ? shellCommand(draft) : null;
  const shellActive = shellDraft !== null;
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
  const canSend = !locked && !voiceBusy && pendingImages === 0 && sendable(draft);
  // The same, read from the box itself: a key typed in the frame Enter lands in has not rendered yet.
  const canSendNow = () => !locked && !voiceBusy && pendingImages === 0 && sendable(draftRef.current);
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

  const fieldOverlay = showVoiceOverlay ? (
    <>
      {voicePrefix && <span className="text-foreground">{voicePrefix}</span>}
      {shownFinalized && <span data-voice-finalized="" className="text-foreground">{shownFinalized}</span>}
      {shownProvisional && <span data-voice-provisional="" className="text-muted-foreground">{shownProvisional}</span>}
      {voiceSuffix && <span className="text-foreground">{voiceSuffix}</span>}
    </>
  ) : showSuggestion ? (
    <>
      <span className="invisible">{draft}</span>
      <span className="text-muted-foreground/50">{suggestion}</span>
    </>
  ) : undefined;

  const frameHeader = (header || replyTo) ? (
    <>
      {header}
      {replyTo && <ComposerReplyBanner target={replyTo} onCancel={onCancelReply} onReveal={onRevealReply} />}
    </>
  ) : undefined;

  return (
    <ComposerFrame
      layout={layout}
      flush={flush}
      formRef={formRef}
      header={frameHeader}
      popover={popover}
      footer={footer}
      status={status}
      onSubmit={event => {
        event.preventDefault();
        if (!canSendNow()) return;
        catchUp();
        propsRef.current.onSubmit();
      }}
      onKeyDownCapture={event => {
        if (!voiceBusy || isImeKey(event.nativeEvent)) return;
        if (event.key === "Escape" || (event.key === "Enter" && !(event.target instanceof Element && event.target.closest("button")))) {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") onVoiceCancel?.();
          else if (voiceState !== "stopping") onVoiceStop?.();
        }
      }}
    >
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
                  "inline-flex max-w-full items-center gap-1.5 rounded-chip border px-2 py-1 text-caption leading-4",
                  unknown ? "border-warning/40 bg-warning/10 text-warning" : "border-border bg-accent/60 text-foreground",
                )}
              >
                <span className="truncate font-medium">{chipSummary(chip.resolved)}</span>
                <span className="truncate text-muted-foreground">{chipDetail(chip.resolved)}</span>
                {onRemoveReference && (
                  <Button
                    variant="ghost"
                    size="icon-compact"
                    aria-label={`Remove ${chipSummary(chip.resolved)} from this message`}
                    onClick={() => onRemoveReference(chip)}
                  ><X aria-hidden="true" /></Button>
                )}
              </span></Tip>
            );
          })}
        </div>
      )}
      {browserSelections.length > 0 && <div className="flex flex-wrap gap-2 px-1 pt-0.5" aria-label="Attached browser selections">
        {browserSelections.map(selection => <Tip key={selection.id} label={`${selection.url}\n${selection.selector}`}><div className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-muted px-2 py-1.5 text-caption">
          <span className="min-w-0"><span className="block truncate font-medium">{selection.title || "Selected element"}</span><span className="block truncate text-muted-foreground">Page element · {selection.selector}</span></span>
          {onRemoveBrowserSelection && <Button variant="ghost" size="icon-compact" aria-label="Remove browser selection" onClick={() => onRemoveBrowserSelection(selection.id)}><X aria-hidden="true" /></Button>}
        </div></Tip>)}
      </div>}
      {dropping && <div role="status" className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-composer border border-dashed border-foreground/30 bg-composer text-ui text-foreground">Drop images to attach them</div>}
      {(hasAttachments || pendingImages > 0) && (
        <div className="flex flex-wrap items-center gap-2 px-1 pt-0.5">
          {attachments?.map(attachment => attachment.window ? (
            <div
              key={attachment.id}
              data-appshot=""
              className={cn("flex h-14 min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-lg border border-border bg-muted pr-1 text-caption", !hasPicture(attachment) && "pl-2.5")}
            >
              {hasPicture(attachment) && <ImagePreview src={attachment.dataUri} alt={`Window of ${windowLabel(attachment.window)}`} className="h-full w-14 shrink-0" />}
              <span className="min-w-0">
                <span className="block truncate font-medium">{attachment.window.appName}</span>
                <span className="block truncate text-muted-foreground">{distinctTitle(attachment.window) || (attachment.window.text ? "Window text" : "Window")}</span>
              </span>
              {onRemoveAttachment && (
                <Button
                  variant="ghost"
                  size="icon-compact"
                  onClick={() => onRemoveAttachment(attachment.id)}
                  aria-label={`Remove ${windowLabel(attachment.window)}`}
                  disabled={locked || voiceBusy}
                >
                  <X aria-hidden="true" />
                </Button>
              )}
            </div>
          ) : (
            <div
              key={attachment.id}
              className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-accent"
            >
              <ImagePreview src={attachment.dataUri} alt={`Attached image, ${attachment.mediaType}`} className="size-full" />
              {onRemoveAttachment && (
                <Button
                  variant="secondary"
                  size="icon-compact"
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
          {pendingImages > 0 && <SkeletonRegion label="Attaching images" className="flex flex-wrap gap-2">
            {Array.from({ length: pendingImages }, (_, index) => <Skeleton key={index} index={index} className="size-14 rounded-lg" />)}
          </SkeletonRegion>}
        </div>
      )}
      <div className={isInline ? "flex items-end gap-1.5" : "contents"}>
        <ComposerField
          ref={node => {
            textareaRef.current = node;
            if (inputRef) inputRef.current = node;
          }}
          layout={layout}
          monospace={shellActive}
          hideInputText={showVoiceOverlay}
          overlay={fieldOverlay}
          overlayProps={showVoiceOverlay ? { "data-voice-overlay": "" } : undefined}
          value={displayValue}
          data-appshot-target={appshotTarget}
          aria-label="Message Bridge"
          aria-description={voiceBusy ? "Provisional dictation. Finish to edit before sending." : undefined}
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
          onPaste={event => {
            if (voiceBusy) { event.preventDefault(); return; }
            // The owner owns the policy: intercept-and-become-attachments
            // (preventDefault) or fall through to normal text insertion.
            onPaste?.(event);
          }}
          onKeyDown={event => {
            if (voiceBusy) return;
            if (OWNER_KEYS.has(event.key) && !isImeKey(event.nativeEvent)) catchUp();
            // The owner's handlers as of the catch-up, not this render's.
            const owner = propsRef.current;
            owner.onKeyDown?.(event);
            if (event.defaultPrevented) return;
            // Read the caret live: `showSuggestion` can lag a click that has
            // not yet flushed through `onSelect`.
            if (event.key === "Tab" && !event.shiftKey && !isImeKey(event.nativeEvent) && owner.suggestion && caretAtEnd() && owner.onAcceptSuggestion) {
              event.preventDefault();
              owner.onAcceptSuggestion();
              return;
            }
            if (event.key === "Enter" && !event.shiftKey && !isImeKey(event.nativeEvent)) {
              event.preventDefault();
              if (canSendNow()) owner.onSubmit();
            }
          }}
        />

        <VoiceStatus state={voiceState} startingPhase={voiceStartingPhase} audioLevel={voiceAudioLevel} providerLabel={voiceProviderLabel} error={voiceError} notice={voiceNotice} />

        <div className={cn("flex min-h-8 items-center gap-2", isInline ? "shrink-0" : "justify-between")}>
          {/* Leading edge of the controls row: the model chip, then the chat's
              controls behind a hairline divider. It is the side that gives way
              in a narrow composer: the model name truncates so attach, mic and
              Send never wrap to a row of their own. Truncating alone cannot
              make room once the name is gone, so the row's labels also collapse
              by the composer's width (42rem, 32rem, 28rem, 24rem;
              testing/fix-composer-zoom-overlap-1565.md) and the controls never
              paint over each other (#1565). scripts/check-composer-row.mjs
              measures it in a browser. */}
          {(!isInline || modelControl || accessControl) && <div className={cn("flex min-w-0 items-center gap-1.5", !isInline && "flex-1")}>
            {modelControl && <div className="flex min-w-0">{modelControl}</div>}
            {modelControl && accessControl ? <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border @max-[22rem]/composer:hidden" /> : null}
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
              <Button variant="ghost" size="icon" disabled={locked || voiceBusy} aria-label={onPickFiles ? "Attach files" : "Attach images"} tooltip={onPickFiles ? "Attach files" : "Attach images"} onClick={onPickFiles ?? (() => attachmentInput.current?.click())}><Paperclip aria-hidden="true" /></Button>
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
                size="icon"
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
                size={steerable || shellActive ? "default" : "icon"}
                className={steerable || shellActive ? "@max-xl/composer:size-control @max-xl/composer:px-0" : undefined}
                disabled={!canSend}
                aria-label={submitLabel}
                tooltip={pendingImages > 0 ? "Waiting for the image" : shellActive ? undefined : working ? activeActionNote ?? (activeAction === "queue" ? "Held until the current step finishes" : "Send guidance into the live turn") : undefined}
              >
                {(steerable || shellActive) && <span className="@max-xl/composer:hidden">{submitLabel}</span>}
                <ArrowUp strokeWidth={2.5} aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </ComposerFrame>
  );
}
