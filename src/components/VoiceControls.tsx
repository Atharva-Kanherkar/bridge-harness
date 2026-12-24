import { useEffect, useRef, useState } from "react";
import { Mic, RotateCcw, Settings, Square, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { VoiceState, VoiceView } from "@/voiceDictation";
import type { VoiceRecoveryAction } from "@/protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

const WAVEFORM_WEIGHTS = [0.38, 0.68, 0.92, 1, 0.92, 0.68, 0.38] as const;

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function shortProviderLabel(label?: string): string | undefined {
  if (!label) return undefined;
  if (label.startsWith("Cloud dictation")) {
    const parts = label.split("·");
    return parts[1]?.trim() ? `Cloud · ${parts[1].trim()}` : "Cloud";
  }
  if (label.startsWith("Local dictation")) return "Local";
  return undefined;
}

export function voiceIsBusy(state: VoiceState): boolean {
  return state === "starting" || state === "recording" || state === "stopping";
}

/** The same controls serve the composer and the settings microphone test. */
export function VoiceControls({ state, available, disabled, unavailableReason, providerLabel, error, recovery,
  onStart, onStop, onCancel, onRetry, onSetup, onPrewarm }: {
  state: VoiceState;
  available: boolean;
  disabled?: boolean;
  unavailableReason?: string;
  providerLabel?: string;
  error?: string;
  recovery?: VoiceRecoveryAction;
  onStart(): void;
  onStop(): void;
  onCancel?(): void;
  onRetry?(): void;
  onSetup?(): void;
  onPrewarm?(): void;
}) {
  const busy = voiceIsBusy(state);
  const pointer = useRef<{ id: number; at: number; alreadyActive: boolean }>();
  const heldKey = useRef(false);
  const latest = useLatest({ onStop, busy });
  useEffect(() => {
    if (!busy) { heldKey.current = false; pointer.current = undefined; }
  }, [busy]);
  useEffect(() => {
    // A key released after focus moved must not leave the microphone running.
    const release = (event: KeyboardEvent) => {
      if (event.key === " " && heldKey.current) { heldKey.current = false; latest.current.onStop(); }
    };
    // Its release will never arrive here, so losing focus ends the hold. That
    // finishes the take: another window taking focus is not a request to
    // throw away what was said. Only Cancel and Escape do that.
    const blur = () => {
      if (heldKey.current || pointer.current) {
        heldKey.current = false;
        pointer.current = undefined;
        latest.current.onStop();
      }
    };
    window.addEventListener("keyup", release);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keyup", release); window.removeEventListener("blur", blur); };
  }, [latest]);
  // With these controls gone nothing on screen shows or stops the microphone.
  useEffect(() => () => { if (latest.current.busy) latest.current.onStop(); }, [latest]);
  const recoveryAction = error && recovery !== "setup" ? "retry" : recovery;
  const recover = recoveryAction === "setup" && onSetup ? { label: "Set up voice", icon: Settings, run: onSetup }
    : recoveryAction === "retry" && onRetry ? { label: "Retry voice", icon: RotateCcw, run: onRetry } : undefined;
  const pending = state === "starting" || state === "stopping";

  return <>
    {/* A narrow composer keeps the action as an icon, so the row never runs
        its controls into each other (#1565). */}
    {!busy && recover && <Button variant="quiet" size="xs" aria-label={recover.label} tooltip={unavailableReason ?? recover.label} onClick={recover.run} disabled={disabled} className="@max-sm/composer:hidden"
     ><recover.icon aria-hidden="true" className="hidden size-3.5 @max-2xl/composer:block" /><span className="@max-2xl/composer:hidden">{recover.label}</span></Button>}
    <Button variant={state === "recording" ? "destructive-ghost" : "quiet"} size="icon-sm" data-voice-control disabled={disabled || (!available && !busy) || state === "stopping"}
      aria-label={busy ? "Stop dictating" : "Hold to dictate"} aria-pressed={busy} loading={pending}
      aria-description={!available && !busy ? unavailableReason : providerLabel}
      tooltip={!available && !busy ? unavailableReason ?? "Dictation unavailable" : [providerLabel, busy ? "Finish dictation" : "Click to dictate, or hold to talk"].filter(Boolean).join(". ")}
      onPointerEnter={() => { if (!busy && available) onPrewarm?.(); }}
      onFocus={() => { if (!busy && available) onPrewarm?.(); }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        pointer.current = { id: event.pointerId, at: Date.now(), alreadyActive: busy };
        if (!busy) onStart();
      }}
      onPointerUp={event => {
        const press = pointer.current;
        if (!press || press.id !== event.pointerId) return;
        pointer.current = undefined;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        if (press.alreadyActive || Date.now() - press.at >= 300) onStop();
      }}
      onPointerCancel={() => { pointer.current = undefined; onStop(); }}
      onLostPointerCapture={() => { if (pointer.current) { pointer.current = undefined; onStop(); } }}
      onClick={event => { if (event.detail === 0) { if (busy) onStop(); else onStart(); } }}
      onKeyDown={event => {
        if (event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) { heldKey.current = true; if (!busy) onStart(); }
      }}
      onKeyUp={event => {
        if (event.key === " ") {
          event.preventDefault();
          if (heldKey.current) { heldKey.current = false; onStop(); }
        }
      }}
    >{state === "recording" ? <Square className="h-3 w-3 fill-current" aria-hidden="true" /> : <Mic className="h-4 w-4" aria-hidden="true" />}</Button>
    {busy && onCancel && <Button variant="quiet" size="icon-sm" tooltip="Cancel dictation (Esc)" data-voice-control onClick={onCancel} aria-label="Cancel dictation"
     ><X className="h-4 w-4" aria-hidden="true" /></Button>}
  </>;
}

export function VoiceStatus({ state, startingPhase, audioLevel = 0, providerLabel, error, notice }: Pick<VoiceView, "state" | "startingPhase" | "audioLevel" | "error" | "notice"> & { providerLabel?: string }) {
  const busy = voiceIsBusy(state);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  useResetOnChange([busy], () => setElapsedSeconds(0));
  useEffect(() => {
    if (state !== "recording") return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [state]);

  const badge = shortProviderLabel(providerLabel);
  const activeLevel = state === "recording" ? Math.max(0, Math.min(1, audioLevel)) : 0;

  return <>
    {busy && <div data-voice-status="" className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-control bg-muted/50 px-2 py-1 text-meta text-muted-foreground">
      <span className="inline-flex items-center gap-2">
        <span aria-hidden="true" className="flex h-3.5 items-center gap-0.5">
          {WAVEFORM_WEIGHTS.map((weight, index) => {
            const scale = state === "recording"
              ? Math.max(0.22, Math.min(1, 0.22 + activeLevel * weight * 0.85))
              : 0.22;
            const lit = state === "recording" && activeLevel > 0.05;
            return <span key={index}
              className={cn(
                "h-3.5 w-0.5 origin-center rounded-full transition-transform duration-150 motion-reduce:transition-none",
                lit ? "bg-foreground" : "bg-muted-foreground/35",
              )}
              style={{ transform: `scaleY(${scale.toFixed(2)})` }} />;
          })}
        </span>
        {state === "recording" && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-destructive" />}
        {state === "starting" && startingPhase !== "microphone" || state === "stopping"
          ? <SkeletonRegion label={state === "stopping" ? "Finishing" : "Loading speech model"}><Skeleton className="h-2.5 w-24" /></SkeletonRegion>
          : <span role="status" className="font-medium text-foreground/85">{state === "starting" ? "Allow microphone access" : "Listening"}</span>}
        {(state === "recording" || state === "stopping") && (
          <span className="font-mono text-caption tabular-nums text-muted-foreground">{formatElapsed(elapsedSeconds)}</span>
        )}
        {badge && <span className="text-caption text-muted-foreground/80">· {badge}</span>}
      </span>
      <span className="inline-flex items-center gap-1.5 text-caption">
        {state !== "stopping" && <>
          <Kbd>Enter</Kbd>
          <span>finish</span>
          <span aria-hidden="true" className="text-muted-foreground/50">·</span>
        </>}
        <Kbd>Esc</Kbd>
        <span>cancel</span>
      </span>
    </div>}
    {error && <p role="alert" className="px-1 py-1 text-meta leading-relaxed text-destructive">{error}</p>}
    {notice && !error && <p role="status" className="px-1 py-1 text-meta leading-relaxed text-muted-foreground">{notice}</p>}
  </>;
}
