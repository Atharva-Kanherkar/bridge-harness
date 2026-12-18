import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { VoiceProviderId } from "../../protocol/generated/protocol";
import { useVoiceDictation } from "../../useVoiceDictation";
import { VoiceControls, VoiceStatus } from "../VoiceControls";
import { useSmoothDictation } from "../smoothText";
import { SettingsBlockRow, TextButton } from "./kit";
import { Textarea } from "@/components/ui/textarea";
import { useLatest } from "../../useLatest";

/** Uses production capture and transcription, without creating or sending a chat. */
export function VoiceMicrophoneTest({
  onActiveChange,
  provider = "local",
  providerName,
}: {
  onActiveChange(active: boolean): void;
  provider?: VoiceProviderId;
  providerName?: string;
}) {
  const ownerKey = `voice-test:${useId()}`;
  const [text, setText] = useState("");
  const draft = useRef({ text: "", revision: 0 });
  const input = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const update = (value: string) => {
    draft.current = { text: value, revision: draft.current.revision + 1 };
    setText(value);
  };
  const voice = useVoiceDictation({
    ownerKey,
    provider,
    readDraft: () => ({
      ...draft.current,
      ownerKey,
      selectionStart: input.current?.selectionStart ?? draft.current.text.length,
      selectionEnd: input.current?.selectionEnd ?? draft.current.text.length,
    }),
    commit: (value, caret) => {
      update(value);
      const revision = draft.current.revision;
      requestAnimationFrame(() => {
        if (draft.current.revision === revision && input.current?.value === value) {
          input.current.focus({ preventScroll: true });
          input.current.setSelectionRange(caret, caret);
        }
      });
    },
  });
  const notify = useLatest(onActiveChange);
  useEffect(() => { notify.current(voice.active); }, [voice.active, notify]);
  useEffect(() => () => { notify.current(false); }, [notify]);
  const previousState = useRef(voice.state);
  useEffect(() => {
    if (previousState.current === voice.state) return;
    previousState.current = voice.state;
    const focused = document.activeElement;
    // Pointer presses prevent focus, while keyboard holds must keep button focus.
    // Disabling the stop button can also blur it during finalization.
    // Restore the transcript without stealing unrelated settings focus.
    if (focused === document.body || (!voice.active && container.current?.contains(focused) && focused?.hasAttribute("data-voice-control"))) {
      input.current?.focus({ preventScroll: true });
    }
  }, [voice.active, voice.state]);

  const displayValue = voice.active ? voice.draftPreview ?? text : text;
  const dictatedTarget = voice.active
    ? voice.segments
      ? voice.segments.finalized + voice.segments.separator + voice.segments.provisional
      : voice.preview
    : "";
  const finalizedLen = voice.active && voice.segments ? voice.segments.finalized.length : 0;
  const smooth = useSmoothDictation(dictatedTarget, voice.active);
  const showOverlay = voice.active && dictatedTarget.length > 0;
  const shownFinalized = showOverlay ? smooth.text.slice(0, finalizedLen) : "";
  const shownProvisional = showOverlay ? smooth.text.slice(finalizedLen) : "";
  const voicePrefix = voice.segments ? voice.segments.before + voice.segments.lead : "";
  const voiceSuffix = voice.segments ? voice.segments.trail + voice.segments.after : "";
  const providerLabel = provider === "cloud"
    ? `Cloud dictation · ${providerName ?? "Cloud"}`
    : "Local dictation · audio stays on this Mac";
  const fieldMetrics = "block min-h-14 w-full whitespace-pre-wrap wrap-break-word text-ui leading-relaxed";

  return <SettingsBlockRow label="Try your microphone" description="Click or hold the mic to test live transcription here.">
    <div
      ref={container}
      className="u-surface rounded-card border border-border px-3 py-2.5 text-ui leading-relaxed has-focus-visible:border-ring"
      onKeyDownCapture={event => {
        if (!voice.active || event.nativeEvent.isComposing) return;
        if (event.key === "Escape" || (event.key === "Enter" && !(event.target instanceof Element && event.target.closest("button")))) {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") voice.cancel();
          else if (voice.state !== "stopping") void voice.stop();
        }
      }}
    >
      <div className="relative">
        <div aria-hidden="true" className={cn(fieldMetrics, "invisible select-none overflow-hidden")}>
          {displayValue || "Your words will appear here…"}{"\u200b"}
        </div>
        {showOverlay && (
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
        <div className={cn("absolute inset-0 z-10", showOverlay && "opacity-0")}>
          <Textarea
            unstyled
            size="bare"
            ref={input}
            aria-label="Microphone test transcript"
            rows={2}
            readOnly={voice.active}
            value={displayValue}
            placeholder="Your words will appear here…"
            onChange={event => update(event.target.value)}
            onScroll={() => {
              if (overlayRef.current && input.current) {
                overlayRef.current.scrollTop = input.current.scrollTop;
              }
            }}
            className="block h-full min-h-14 w-full"
          />
        </div>
      </div>
      <VoiceStatus {...voice} providerLabel={providerLabel} />
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-2">
        <span className="text-meta text-muted-foreground">
          {provider === "cloud"
            ? `Audio streams to ${providerName ?? "your selected cloud provider"}.`
            : "Audio stays on this Mac."}
        </span>
        <div className="flex items-center gap-1">
          {text && !voice.active && <TextButton onClick={() => update("")}>Clear test</TextButton>}
          <VoiceControls
            state={voice.state}
            available={voice.available}
            unavailableReason={voice.unavailableReason}
            providerLabel={providerLabel}
            error={voice.error}
            recovery={voice.recovery}
            onStart={() => void voice.start()}
            onStop={() => void voice.stop()}
            onCancel={voice.cancel}
            onRetry={voice.retry}
            onPrewarm={voice.prewarm}
          />
        </div>
      </div>
    </div>
  </SettingsBlockRow>;
}
