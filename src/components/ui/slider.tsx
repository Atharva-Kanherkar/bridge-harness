import * as React from "react";
import { cn } from "@/lib/utils";

/** A value between two ends, by dragging or by arrow keys. `onSlide` hears every step, `onSettle` the one it rests on. */
export function Slider({ label, value, min = 0, max = 100, step = 1, unit = "%", disabled, onSlide, onSettle, className }: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  /** What the number is read out with. */
  unit?: string;
  disabled?: boolean;
  onSlide: (value: number) => void;
  onSettle?: () => void;
  className?: string;
}): React.ReactElement {
  return <input type="range" data-slot="slider" aria-label={label} aria-valuetext={`${value}${unit}`} min={min} max={max} step={step} value={value} disabled={disabled}
    onChange={event => onSlide(event.currentTarget.valueAsNumber)}
    onPointerUp={onSettle} onKeyUp={onSettle} onBlur={onSettle}
    className={cn(
      "h-5 w-full cursor-pointer appearance-none rounded-full bg-transparent outline-none disabled:cursor-default disabled:opacity-50",
      "[&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-foreground/20",
      "[&::-webkit-slider-thumb]:-mt-1.25 [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-foreground",
      "focus-visible:[&::-webkit-slider-thumb]:ring-2 focus-visible:[&::-webkit-slider-thumb]:ring-ring focus-visible:[&::-webkit-slider-thumb]:ring-offset-2 focus-visible:[&::-webkit-slider-thumb]:ring-offset-popover",
      className,
    )} />;
}
