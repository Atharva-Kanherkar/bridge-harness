// Bridge Everywhere's words and numbers, shared by Settings → Everywhere and
// Memory → Sessions. Everything here is pure: the pages pass in what the host
// returned and the clock.

import type {
  EverywhereAccess,
  EverywhereAccessReason,
  EverywhereAssistKind,
  EverywhereAssistOutcome,
  EverywhereCaptureLevel,
  EverywhereConnector,
  EverywhereConnectorLookups,
  EverywhereConnectorStatus,
  EverywhereEffectiveAccess,
  EverywhereSettings,
  EverywhereWorkSession,
} from "./protocol/generated/protocol";

/**
 * What the desktop shell reports about the native layer. Only the Mac app has
 * one; a browser tab and the daemon's web UI report `supported: false`.
 */
export type EverywhereNativeStatus = {
  supported: boolean;
  /** Accessibility is granted to Bridge. */
  accessibility: boolean;
  /** Screen Recording is granted, so an appshot can carry a picture. */
  screenRecording: boolean;
  /** The key watcher and overlay are running. */
  running: boolean;
  /** The native layer's last try to help since Bridge started: why nothing appeared. */
  lastTry: EverywhereLastTry | null;
};

export type EverywhereLastTryOutcome = "suggested" | "nothing_to_suggest" | "no_field" | "no_caret" | "not_read" | "composing" | "error";

/** The last time the person paused in another app (or the practice field). Never any draft text. */
export type EverywhereLastTry = {
  app: string;
  outcome: EverywhereLastTryOutcome;
  /** An error's message. */
  detail: string | null;
  /** Milliseconds since 1970. */
  atMs: number;
};

export const NATIVE_UNSUPPORTED: EverywhereNativeStatus = { supported: false, accessibility: false, screenRecording: false, running: false, lastTry: null };

export const LAST_TRY_LABEL: Record<EverywhereLastTryOutcome, string> = {
  suggested: "suggested",
  nothing_to_suggest: "nothing to suggest",
  no_field: "no text field here",
  no_caret: "caret position unknown",
  not_read: "Everywhere does not read this app",
  composing: "waiting for you to confirm the text",
  error: "error",
};

/** "Mail · no text field here", "Slack · error: rate_limit". An outcome this page does not know reads as itself. */
export function lastTryWords(last: EverywhereLastTry): string {
  const words = LAST_TRY_LABEL[last.outcome] ?? String(last.outcome).replaceAll("_", " ");
  return `${last.app} · ${last.outcome === "error" && last.detail ? `${words}: ${last.detail}` : words}`;
}

/** "45 min", "1 h 20 min", "2 h". Under a minute reads as "1 min". */
export function formatMinutes(minutes: number): string {
  const whole = Math.max(1, Math.round(minutes));
  if (whole < 60) return `${whole} min`;
  const hours = Math.floor(whole / 60);
  const rest = whole % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "From Mail", "From Mail and Slack", "From Mail, Slack and 2 more". */
export function sourceChipLabel(apps: readonly string[]): string {
  const unique = [...new Set(apps.map(app => app.trim()).filter(Boolean))];
  if (unique.length === 0) return "";
  if (unique.length === 1) return `From ${unique[0]}`;
  if (unique.length === 2) return `From ${unique[0]} and ${unique[1]}`;
  const more = unique.length - 2;
  return `From ${unique[0]}, ${unique[1]} and ${more} more`;
}

/** Basis points as a whole percent, or a dash when nothing was shown yet. */
export function percentLabel(basisPoints: number | null | undefined): string {
  if (basisPoints === null || basisPoints === undefined) return "–";
  return `${Math.round(basisPoints / 100)}%`;
}

/** "850 ms", "1.2 s". */
export function latencyLabel(milliseconds: number | null | undefined): string {
  if (milliseconds === null || milliseconds === undefined) return "–";
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  return `${(milliseconds / 1000).toFixed(1)} s`;
}

export const KIND_LABEL: Record<EverywhereAssistKind, string> = {
  continue: "Suggestion",
  write: "Reply",
  expand: "Expanded notes",
  rewrite: "Rewrite",
  ask: "Ask",
};

export const OUTCOME_LABEL: Record<EverywhereAssistOutcome, string> = {
  accepted: "Accepted",
  partial: "Partly accepted",
  dismissed: "Dismissed",
  ignored: "Ignored",
  undone: "Undone",
};

export const ACCESS_LABEL: Record<EverywhereEffectiveAccess, string> = {
  off: "Off",
  suggest: "Suggest",
  remember: "Suggest and remember",
  skip: "Never",
};

export const ACCESS_OPTIONS: { value: EverywhereAccess; label: string; description: string }[] = [
  { value: "suggest", label: "Suggest", description: "Suggestions here, and only window titles are remembered." },
  { value: "remember", label: "Suggest and remember", description: "Suggestions here, and what you see and write can be remembered." },
  { value: "off", label: "Off", description: "Everywhere never reads this app." },
];

/** Why an app has the access it has, in a few words. */
export const REASON_LABEL: Record<EverywhereAccessReason, string> = {
  secure_field: "Password fields are never read",
  password_manager: "Password managers are never read",
  private_window: "Private windows are never read",
  code_or_terminal: "Terminals and code editors start off",
  bridge: "Bridge's own windows start off",
  rule: "Your choice",
  default: "Your default",
};

export const CAPTURE_OPTIONS: { value: EverywhereCaptureLevel; label: string; description: string }[] = [
  { value: "titles", label: "Titles only", description: "Which app and window, and for how long. No text is kept." },
  { value: "shared", label: "Text from apps you choose", description: "Text is kept only from apps set to Suggest and remember." },
  { value: "everything", label: "Text from every app", description: "Text is kept from every app Everywhere reads." },
];

export const LOOKUP_OPTIONS: { value: EverywhereConnectorLookups; label: string; description: string }[] = [
  { value: "ask", label: "When you ask", description: "Ask may use your connectors. Typing never does." },
  { value: "ask_and_write", label: "When you ask or write", description: "Ask may use your connectors, and Tab twice may read Claude Code's." },
  { value: "off", label: "Never", description: "Everywhere answers from this Mac only." },
];

export const CONNECTOR_STATUS: Record<EverywhereConnectorStatus, { label: string; tone: "success" | "warning" | "destructive" | "neutral" }> = {
  connected: { label: "Connected", tone: "success" },
  needs_sign_in: { label: "Needs sign-in", tone: "warning" },
  failed: { label: "Failed", tone: "destructive" },
  disabled: { label: "Turned off", tone: "neutral" },
  unknown: { label: "Not checked", tone: "neutral" },
};

const HARNESS_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

export function harnessName(id: string): string {
  return HARNESS_NAMES[id] ?? id;
}

export const PAUSE_OPTIONS = [300, 500, 800, 1200];

export type StatusLine = {
  tone: "success" | "warning" | "neutral" | "info";
  label: string;
  detail: string;
};

function clock(at: Date): string {
  return at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** The pause is over once its time has passed; an open-ended pause never ends. */
export function pausedNow(settings: EverywhereSettings, now: Date): boolean {
  if (!settings.paused) return false;
  if (!settings.pausedUntil) return true;
  const until = new Date(settings.pausedUntil);
  return Number.isNaN(until.getTime()) || until.getTime() > now.getTime();
}

/** The status line at the top of the dashboard. */
export function statusLine(settings: EverywhereSettings, native: EverywhereNativeStatus, now: Date): StatusLine {
  if (!settings.enabled) {
    return { tone: "neutral", label: "Off", detail: "Nothing is read and nothing is sent until you turn it on." };
  }
  if (pausedNow(settings, now)) {
    const until = settings.pausedUntil ? new Date(settings.pausedUntil) : null;
    return {
      tone: "info",
      label: until && !Number.isNaN(until.getTime()) ? `Paused until ${clock(until)}` : "Paused",
      detail: "Nothing is read while paused.",
    };
  }
  if (!native.supported) {
    return { tone: "neutral", label: "On", detail: "Suggestions appear in the Mac app. This window can still manage them." };
  }
  if (!native.accessibility) {
    return { tone: "warning", label: "Needs Accessibility", detail: "Allow Bridge in System Settings → Privacy & Security → Accessibility to read the field you type in." };
  }
  return { tone: "success", label: "On", detail: "Pause after typing for a suggestion, Tab to take it, Tab twice to write a reply." };
}

export type SessionDay = { key: string; label: string; sessions: EverywhereWorkSession[] };

function dayKey(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

/** Sessions grouped by the local day they started, newest day first. */
export function groupSessionsByDay(sessions: readonly EverywhereWorkSession[], now: Date): SessionDay[] {
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const days = new Map<string, SessionDay>();
  const sorted = [...sessions].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  for (const session of sorted) {
    const started = new Date(session.startedAt);
    if (Number.isNaN(started.getTime())) continue;
    const key = dayKey(started);
    const label = key === today
      ? "Today"
      : key === yesterday
        ? "Yesterday"
        : started.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
    const day = days.get(key) ?? { key, label, sessions: [] };
    day.sessions.push(session);
    days.set(key, day);
  }
  return [...days.values()];
}

/** "09:10 to 10:05" in local time. An open session runs "to now". */
export function sessionSpan(session: EverywhereWorkSession): string {
  const started = new Date(session.startedAt);
  const ended = new Date(session.endedAt);
  if (Number.isNaN(started.getTime())) return "";
  return session.open || Number.isNaN(ended.getTime()) ? `${clock(started)} to now` : `${clock(started)} to ${clock(ended)}`;
}

/** A pause that lasts an hour from `now`. */
export function pauseForAnHour(settings: EverywhereSettings, now: Date): EverywhereSettings {
  return { ...settings, paused: true, pausedUntil: new Date(now.getTime() + 60 * 60_000).toISOString() };
}

export function resume(settings: EverywhereSettings): EverywhereSettings {
  return { ...settings, paused: false, pausedUntil: null };
}

/** The settings with one app's access set, or its rule removed when it matches the default. */
export function withAppAccess(settings: EverywhereSettings, bundleId: string, name: string, access: EverywhereAccess): EverywhereSettings {
  const others = settings.apps.filter(rule => rule.bundleId !== bundleId);
  return { ...settings, apps: [...others, { bundleId, name, access }] };
}

/**
 * The settings with one connector switched on or off for Everywhere. A rule is
 * kept only where it differs from the default: on for a harness held to
 * read-only tools, off for any other.
 */
export function withConnector(settings: EverywhereSettings, connector: Pick<EverywhereConnector, "harness" | "server" | "readOnly">, enabled: boolean): EverywhereSettings {
  const { harness, server } = connector;
  const others = settings.connectors.filter(rule => !(rule.harness === harness && rule.server === server));
  return { ...settings, connectors: enabled === connector.readOnly ? others : [...others, { harness, server, enabled }] };
}

/** Harnesses whose connectors Ask may use without read-only limits, at the person's own risk. */
export const UNRESTRICTED_HARNESSES = ["codex"] as const;

/** Whether the person let Ask use this harness's connectors without read-only limits. */
export function allowsUnrestricted(settings: EverywhereSettings, harness: string): boolean {
  return (settings.unrestrictedHarnesses ?? []).includes(harness);
}

/** The settings with one harness's connectors allowed, or not, without read-only limits. */
export function withUnrestricted(settings: EverywhereSettings, harness: string, allowed: boolean): EverywhereSettings {
  const others = (settings.unrestrictedHarnesses ?? []).filter(name => name !== harness);
  return { ...settings, unrestrictedHarnesses: allowed ? [...others, harness] : others };
}
