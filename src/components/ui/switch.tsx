import type * as React from "react";
import { cn } from "@/lib/utils";

/**
 * The graphite switch: a 34x20 track with 4px corners, like every control.
 *
 * Off is an outline with a dim knob on the left. On is ink in light and a
 * graphite fill in dark, with the knob at full contrast on the right, so a
 * switch that is on never turns into a white bar on a dark screen. There is no
 * hue: the shape and the knob carry the state.
 *
 * Chat and the apps draw the same switch.
 */
const TRACK = "relative inline-flex h-5 w-[34px] shrink-0 items-center rounded-app border px-0.5 transition-colors duration-150 motion-reduce:transition-none";
const TRACK_OFF = "border-foreground/26 bg-transparent";
const TRACK_ON = "border-foreground bg-foreground dark:border-foreground/30 dark:bg-foreground/22";
const THUMB = "pointer-events-none block size-3.5 rounded-[calc(var(--radius-app)*0.625)] transition-[transform,background-color] duration-150 motion-reduce:transition-none";
const THUMB_OFF = "bg-foreground/42";
const THUMB_ON = "translate-x-3.5 bg-background dark:bg-foreground";

function trackClass(checked: boolean): string {
  return cn(TRACK, checked ? TRACK_ON : TRACK_OFF);
}

function Thumb({ checked }: { checked: boolean }): React.ReactElement {
  return <span data-slot="switch-thumb" className={cn(THUMB, checked ? THUMB_ON : THUMB_OFF)} />;
}

/**
 * Controlled only, and a plain button rather than a hidden checkbox: a setting
 * flips when the save lands, so the switch reports the requested value and
 * re-renders from its prop.
 */
export function Switch({
  checked,
  onCheckedChange,
  className,
  ...props
}: Omit<React.ComponentProps<"button">, "type" | "role" | "onChange"> & {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      data-state={checked ? "on" : "off"}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        trackClass(checked),
        "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:opacity-40",
        !checked && "enabled:hover:border-foreground/45",
        className,
      )}
      {...props}
    >
      <Thumb checked={checked} />
    </button>
  );
}

/**
 * The switch's picture alone, for a row that is itself the control (a
 * `menuitemcheckbox`). It is hidden from assistive tech: the row carries the
 * role and the checked state. `busy` dims it while the row saves.
 */
export function SwitchTrack({ checked, busy = false }: { checked: boolean; busy?: boolean }): React.ReactElement {
  return (
    <span aria-hidden="true" data-slot="switch-track" data-state={checked ? "on" : "off"} className={cn(trackClass(checked), busy && "opacity-60")}>
      <Thumb checked={checked} />
    </span>
  );
}
