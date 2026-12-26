import type { LevelTone } from "@/components/ui/level-slider";

/** The level slider's colour for a harness; one Bridge has no colour for is neutral. */
export function effortTone(harness: string): LevelTone {
  return harness === "claude" || harness === "codex" || harness === "antigravity" ? harness : "neutral";
}
