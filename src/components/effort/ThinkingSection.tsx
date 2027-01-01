// How hard the chosen model thinks, along the bottom of the model picker: the
// level's name, what it costs, and the slider.

import { useState, type Ref } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LevelSlider, levelToneProps, type LevelPreview } from "@/components/ui/level-slider";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { SpeedTier } from "../../protocol/generated/protocol";
import { effortName, hasGatedLevel, isTopEffort, type EffortLevel } from "./effortLevels";
import { SpeedToggle } from "./SpeedToggle";
import { useHarnessLevelTone } from "../harnessMarks";

export function ThinkingSection({ harness, levels, value, onChange, disabled, loading, speedTiers, speed, onSpeedChange, speedDisabled, onReset, sliderRef }: {
  harness: string;
  levels: EffortLevel[];
  value: string | null | undefined;
  /** Absent means read-only. */
  onChange?: (value: string) => void;
  disabled: boolean;
  loading: boolean;
  speedTiers: readonly SpeedTier[];
  speed: string | null | undefined;
  onSpeedChange?: (speed: string) => void;
  speedDisabled: boolean;
  /** Back to the user's defaults. Null once they are what the chat already
   *  runs on; absent where the host has none to go back to. */
  onReset?: (() => void) | null;
  sliderRef: Ref<HTMLDivElement>;
}) {
  const [preview, setPreview] = useState<LevelPreview | null>(null);
  const tone = useHarnessLevelTone(harness);
  const gated = hasGatedLevel(levels);
  const last = levels[levels.length - 1]?.value;
  const phase = preview?.phase ?? "idle";
  const shown = preview?.value ?? value;
  const known = levels.some(level => level.value === shown) ? shown! : null;
  const unlocked = gated && known === last;
  const top = isTopEffort(levels, known);
  const waiting = phase !== "idle";
  const title = !levels.length ? "No thinking levels" : waiting ? effortName(last) : known ? effortName(known) : "Default";
  const caption = !levels.length ? null
    : phase === "holding" ? "Keep holding to enable"
    : phase === "armed" ? "Press right again to enable"
    : unlocked ? "Teams of agents, fastest use"
    : top ? "Uses your limits faster"
    : "Thinking";

  return <div data-picker-zone="thinking" {...levelToneProps(tone)} aria-busy={loading || undefined} className="border-t border-border px-3.5 pb-3 pt-2">
    <div className="flex h-7 items-center gap-2">
      {loading ? <Skeleton className="h-3.5 w-24" /> : <>
        <span data-testid="effort-title" className={cn("shrink-0 text-ui font-medium", phase === "holding" ? "u-level-hold" : "transition-[color] duration-200", top && !waiting && "text-level-hot")}>{title}</span>
        <span data-testid="effort-caption" className="min-w-0 truncate text-caption text-muted-foreground">{caption}</span>
        <span className="-mr-1.5 ml-auto flex shrink-0 items-center">
          {onSpeedChange && <SpeedToggle tiers={speedTiers} value={speed} onChange={onSpeedChange} disabled={speedDisabled} />}
          {onReset !== undefined && <Button variant="ghost" size="icon-compact" disabled={!onReset || disabled} tooltip="Back to default" onClick={onReset ?? undefined}><RotateCcw aria-hidden="true" /></Button>}
        </span>
      </>}
    </div>
    <span role="status" className="sr-only">{waiting ? `${title}. ${caption}` : ""}</span>
    <div className="mt-1 flex h-[53px] items-end">
      {loading ? <Skeleton className="h-8 w-full rounded-full" />
        : levels.length > 0 ? <div data-testid="effort-control" className="w-full"><LevelSlider
          ref={sliderRef} label="Thinking" tone={tone} gated={gated}
          levels={levels.map(level => ({ value: level.value, label: effortName(level.value) }))}
          value={value ?? null} onChange={onChange} onPreview={setPreview} disabled={disabled}
        /></div>
        : <div aria-hidden="true" className="h-8 w-full rounded-full bg-foreground/6" />}
    </div>
  </div>;
}
