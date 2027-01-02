import { useEffect, useRef, useState } from "react";
import { Mic, RotateCcw, Square, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { VoiceState, VoiceView } from "@/voiceDictation";
import type { VoiceMeter } from "@/voiceMeter";
import type { VoiceRecoveryAction } from "@/protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { SkeletonRegion } from "@/components/ui/skeleton";
import { VoiceWaveform } from "./VoiceWaveform";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function voiceIsBusy(state: VoiceState): boolean {
  return state === "starting" || state === "recording" || state === "stopping";
}

/** The same controls serve the composer and the settings microphone test. */
export function VoiceControls({ state, available, disabled, unavailableReason, providerLabel, holdSpace = false, error, recovery,
  onStart, onStop, onCancel, onRetry, onSetup, onPrewarm }: {
  state: VoiceState;
  available: boolean;
  disabled?: boolean;
  unavailableReason?: string;
  providerLabel?: string;
  /** Holding Space dictates here too, so the microphone says so. */
  holdSpace?: boolean;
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
  // Setup is the microphone's own click, so the row carries no second button for it.
  const setup = !busy && recoveryAction === "setup" ? onSetup : undefined;
  const recover = recoveryAction === "retry" && onRetry ? { label: "Retry voice", icon: RotateCcw, run: onRetry } : undefined;
  const pending = state === "starting" || state === "stopping";

  return <>
    {/* A narrow composer keeps the action as an icon, so the row never runs
        its controls into each other (#1565). */}
    {!busy && recover && <Button variant="ghost" aria-label={recover.label} tooltip={unavailableReason ?? recover.label} onClick={recover.run} disabled={disabled} className="@max-sm/composer:hidden"
     ><recover.icon aria-hidden="true" className="hidden size-3.5 @max-2xl/composer:block" /><span className="@max-2xl/composer:hidden">{recover.label}</span></Button>}
    {busy && state !== "stopping" && onCancel && <span className="mr-1 whitespace-nowrap text-caption text-muted-foreground @max-2xl/composer:hidden">Esc cancel · Enter finish</span>}
    {/* Before the microphone, so the button being held stays under the pointer. */}
    {busy && onCancel && <Button variant="ghost" size="icon" tooltip="Cancel dictation (Esc)" data-voice-control onClick={onCancel} aria-label="Cancel dictation"
     ><X className="h-4 w-4" aria-hidden="true" /></Button>}
    <Button variant={state === "recording" ? "destructive-ghost" : "ghost"} size="icon" data-voice-control disabled={disabled || (!available && !busy && !setup) || state === "stopping"}
      aria-label={busy ? "Stop dictating" : setup ? "Set up voice" : "Hold to dictate"} aria-pressed={busy} loading={pending}
      aria-description={!available && !busy ? unavailableReason : providerLabel}
      tooltip={setup ? [unavailableReason, "Click to set up voice"].filter(Boolean).join(". ") : !available && !busy ? unavailableReason ?? "Dictation unavailable" : [providerLabel, busy ? "Finish dictation" : holdSpace ? "Click to dictate, or hold Space to talk" : "Click to dictate, or hold to talk"].filter(Boolean).join(". ")}
      onPointerEnter={() => { if (!busy && available) onPrewarm?.(); }}
      onFocus={() => { if (!busy && available) onPrewarm?.(); }}
      onPointerDown={event => {
        if (event.button !== 0 || setup) return;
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
      onClick={event => {
        if (setup) setup();
        else if (event.detail === 0) { if (busy) onStop(); else onStart(); }
      }}
      onKeyDown={event => {
        if (event.key !== " " || setup) return;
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
  </>;
}

/** What the microphone is doing, above the controls that stop it. */
export function VoiceStatus({ state, startingPhase, meter, error, notice }: Pick<VoiceView, "state" | "startingPhase" | "error" | "notice"> & { meter?: VoiceMeter }) {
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

  const waiting = state === "stopping" ? "Finishing" : state === "starting" && startingPhase !== "microphone" ? "Loading speech model" : undefined;

  return <>
    {busy && <div data-voice-status="" className="flex h-9 items-center gap-3.5 px-1 text-meta text-muted-foreground">
      {meter ? <VoiceWaveform meter={meter} live={state !== "stopping"} /> : <span className="flex-1" />}
      {waiting
        ? <SkeletonRegion label={waiting} className="shrink-0"><span aria-hidden="true">{waiting}</span></SkeletonRegion>
        : <span role="status" className={cn("shrink-0", state === "recording" && "sr-only")}>{state === "starting" ? "Allow microphone access" : "Listening"}</span>}
      {state !== "starting" && <span className="shrink-0 font-mono text-caption tabular-nums text-foreground">{formatElapsed(elapsedSeconds)}</span>}
    </div>}
    {error && <p role="alert" className="px-1 py-1 text-meta leading-relaxed text-destructive">{error}</p>}
    {notice && !error && <p role="status" className="px-1 py-1 text-meta leading-relaxed text-muted-foreground">{notice}</p>}
  </>;
}
