import { DEFAULT_ATTENTION_SETTINGS, isQuiet, type AttentionSettings, type AttentionSettingKind } from "./attentionSettings";
import type { AttentionItem } from "./types";

export const TOAST_QUEUE_MAX = 8;

export type Presence = {
  focused: boolean;
  onScreen: ReadonlySet<string>;
  bannerOwner?: boolean;
};

export type Decision = {
  toast: boolean;
  banner: boolean;
  sound: boolean;
  durationMs: number | null;
};

const DURATION_MS: Partial<Record<AttentionItem["kind"], number | null>> = {
  needsYou: 8_000,
  failed: 8_000,
  finished: 5_000,
  escalation: null,
  posted: 8_000,
};

export function decide(
  item: AttentionItem,
  presence: Presence,
  settings: AttentionSettings = DEFAULT_ATTENTION_SETTINGS,
  now: Date = new Date(),
): Decision | null {
  const sessionId = item.sessionId;
  if (!sessionId || item.seenAt || item.resolvedAt) return null;
  const kindDuration = DURATION_MS[item.kind];
  if (kindDuration === undefined) return null;
  const durationMs = item.kind === "posted" && item.severity !== "actionable" ? DURATION_MS.finished! : kindDuration;
  if (presence.focused && presence.onScreen.has(sessionId)) return null;
  const channels = settings.kinds[item.kind as AttentionSettingKind];
  const quiet = isQuiet(settings.quietHours, now);
  const decision = {
    toast: channels.toast,
    banner: channels.banner && !presence.focused && !quiet && presence.bannerOwner !== false,
    sound: channels.sound && !quiet,
    durationMs,
  };
  return decision.toast || decision.banner || decision.sound ? decision : null;
}
