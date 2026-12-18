import type { ClipboardEvent, KeyboardEvent, MutableRefObject, ReactNode } from "react";
import { startTransition, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowUp, Paperclip, Square, X } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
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

export function ComposerHarnessLabel({ harness }: { harness: string }) {
  const label = harnessLabel(harness);
  return <span data-composer-harness-label="" className="inline-flex h-8 min-w-0 items-center rounded-full px-2.5 text-ui text-foreground/75"><span className="truncate">{label}</span></span>;
}

export type ComposerPillProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onSelectionChange?: (start: number, end: number) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  attachments?: ComposerAttachment[];
  browserSelections?: readonly BrowserSelectionContext[];
  onRemoveBrowserSelection?: (id: string) => void;
  onAttachFiles?: (files: File[]) => void;
  onRemoveAttachment?: (id: string) => void;
  replyTo?: ReplyTarget;
  onCancelReply?: () => void;
  onRevealReply?: () => void;
  placeholder?: string;
  disabled?: boolean;
  working?: boolean;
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
  voiceRecovery?: VoiceRecoveryAction;
  voiceProviderLabel?: string;
  onVoiceStart?: () => void;
  onVoiceStop?: () => void;
  onVoiceCancel?: () => void;
  onVoiceRetry?: () => void;
  onVoiceSetup?: () => void;
  onVoicePrewarm?: () => void;
  agentsWorking?: boolean;
  stopping?: boolean;
  inputRef?: MutableRefObject<HTMLTextAreaElement | null>;
  leading?: ReactNode;
  trailing?: ReactNode;
  modelControl?: ReactNode;
  accessControl?: ReactNode;
  footer?: ReactNode;
  header?: ReactNode;
  className?: string;
  layout?: "hero" | "dock" | "inline";
  autocomplete?: { controls: string; activeDescendant?: string };
  suggestion?: string;
  onAcceptSuggestion?: () => void;
  references?: ReferenceChipModel[];
  onRemoveReference?: (chip: ReferenceChipModel) => void;
  shell?: { folder?: string };
};

const ACTIVE_ACTION_LABEL = { steer: "Steer", queue: "Queue" } as const;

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
  const [draft, setDraft] = useState(value);
  const draftRef = useRef(value);
  const handedRef = useRef<string[]>([]);
  const propsRef = useRef(props);
  useLayoutEffect(() => { propsRef.current = props; });
  useLayoutEffect(() => {
    const handed = handedRef.current;
    if (value === draftRef.current) { handed.length = 0; return; }
    const at = handed.indexOf(value);
    if (at >= 0) { handed.splice(0, at + 1); return; }
    handed.length = 0;
    draftRef.current = value;
    setDraft(value);
  }, [value]);
  const catchUp = () => {
    const text = draftRef.current;
    if (propsRef.current.value === text) return;
    handedRef.current.length = 0;
    flushSync(() => propsRef.current.onChange(text));
  };
  const reportedSelection = useRef<[number, number]>();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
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
  // oxlint-disable-next-line react/refs -- the caret position lives in the DOM, not in state
  const showSuggestion = !voiceBusy && !!suggestion && draft === value && caretAtEnd();
  const noteCaret = () => {
    setCaretEpoch(n => n + 1);
    const node = textareaRef.current;
    if (!node || !onSelectionChange) return;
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
  const shellDraft = shell ? shellCommand(draft) : null;
  const shellActive = shellDraft !== null;
  const fieldMetrics = cn(
    "w-full whitespace-pre-wrap wrap-break-word leading-relaxed tracking-tight",
    shellActive && "font-mono",
    isInline ? "text-sm" : "text-message",
    isHero ? "min-h-16 max-h-44 px-1 py-1" : "min-h-7 max-h-35 px-1 py-0.5",
  );
  const steerable = !!working && !!activeAction;
  const locked = !!disabled || (!!working && !activeAction);
  const hasAttachments = !!attachments && attachments.length > 0;
  const sendable = (text: string) => {
    const command = shell ? shellCommand(text) : null;
    return command !== null ? command.length > 0 : text.trim().length > 0 || hasAttachments;
  };
  const canSend = !locked && !voiceBusy && sendable(draft);
  const canSendNow = () => !locked && !voiceBusy && sendable(draftRef.current);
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
      <div data-composer-frame className="relative">
        <form
          ref={formRef}
          className={cn(
            "@container/composer relative flex flex-col rounded-composer",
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
                onPaste?.(event);
              }}
              onKeyDown={event => {
                if (voiceBusy) return;
                if (OWNER_KEYS.has(event.key) && !event.nativeEvent.isComposing) catchUp();
                const owner = propsRef.current;
                owner.onKeyDown?.(event);
                if (event.defaultPrevented) return;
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
