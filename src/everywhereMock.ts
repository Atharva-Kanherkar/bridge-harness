// Bridge Everywhere outside the desktop app (the dev server, component tests):
// a day of demo activity, settings that stick, connectors from two harnesses,
// and history that can be deleted. The native layer reports itself granted,
// so the dashboard can be seen as a person with Everywhere on would see it.

import type { EverywhereNativeStatus } from "./everywhere";
import type {
  DeleteEverywhereHistoryResult,
  EverywhereConnector,
  EverywhereHistoryScope,
  EverywhereKnownApp,
  EverywhereOverview,
  EverywhereSettings,
  EverywhereSettingsSnapshot,
  EverywhereWorkSession,
  ListEverywhereConnectorsResult,
  ListEverywhereSessionsResult,
} from "./protocol/generated/protocol";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const POLICY = {
  hardSkippedBundles: ["com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.apple.keychainaccess", "com.apple.Passwords"],
  defaultOffBundles: ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.microsoft.VSCode", "com.apple.dt.Xcode"],
  defaultOffPrefixes: ["com.jetbrains."],
  privateWindowPatterns: ["Private Browsing", "Incognito", "InPrivate", "— Private"],
};

let settings: EverywhereSettings = {
  enabled: true,
  appshots: false,
  appshotDestination: "automatic",
  provider: "claude",
  model: "haiku",
  tabTwice: true,
  askEnabled: true,
  askIncludeFrontApp: true,
  hideFromScreenShare: true,
  captureLevel: "shared",
  defaultAccess: "suggest",
  pauseMs: 500,
  paused: false,
  pausedUntil: null,
  showEdgeHandle: true,
  apps: [
    { bundleId: "com.apple.mail", name: "Mail", access: "remember" },
    { bundleId: "com.tinyspeck.slackmacgap", name: "Slack", access: "remember" },
  ],
  connectorLookups: "ask",
  connectors: [],
  unrestrictedHarnesses: [],
};

const SEEN: { bundleId: string; name: string; minutes: number }[] = [
  { bundleId: "com.apple.mail", name: "Mail", minutes: 6 },
  { bundleId: "com.tinyspeck.slackmacgap", name: "Slack", minutes: 18 },
  { bundleId: "com.figma.Desktop", name: "Figma", minutes: 52 },
  { bundleId: "com.apple.iWork.Numbers", name: "Numbers", minutes: 95 },
  { bundleId: "com.apple.Safari", name: "Safari", minutes: 130 },
  { bundleId: "com.apple.Terminal", name: "Terminal", minutes: 210 },
  { bundleId: "com.1password.1password", name: "1Password", minutes: 260 },
];

let deletedApps = new Set<string>();
let historyDeleted = false;

function knownApps(): EverywhereKnownApp[] {
  return SEEN.filter(app => !historyDeleted && !deletedApps.has(app.bundleId)).map(app => {
    if (POLICY.hardSkippedBundles.includes(app.bundleId)) {
      return { bundleId: app.bundleId, name: app.name, access: "skip", reason: "password_manager", lastSeenAt: minutesAgo(app.minutes) };
    }
    const rule = settings.apps.find(candidate => candidate.bundleId === app.bundleId);
    if (rule) return { bundleId: app.bundleId, name: app.name, access: rule.access, reason: "rule", lastSeenAt: minutesAgo(app.minutes) };
    if (POLICY.defaultOffBundles.includes(app.bundleId)) {
      return { bundleId: app.bundleId, name: app.name, access: "off", reason: "code_or_terminal", lastSeenAt: minutesAgo(app.minutes) };
    }
    return { bundleId: app.bundleId, name: app.name, access: settings.defaultAccess, reason: "default", lastSeenAt: minutesAgo(app.minutes) };
  });
}

export function mockEverywhereSettings(): EverywhereSettingsSnapshot {
  return { configured: true, settings: structuredClone(settings), policy: structuredClone(POLICY), knownApps: knownApps() };
}

export function mockSaveEverywhereSettings(next: EverywhereSettings): EverywhereSettingsSnapshot {
  settings = structuredClone(next);
  return mockEverywhereSettings();
}

export function mockEverywhereOverview(): EverywhereOverview {
  if (historyDeleted) {
    const empty = { suggested: 0, accepted: 0, partial: 0, dismissed: 0, written: 0, asked: 0, charsAccepted: 0, acceptanceRateBps: null, medianLatencyMs: null };
    return { today: empty, week: empty, recent: [], apps: [], sessionsToday: 0 };
  }
  const all: EverywhereOverview["recent"] = [
    { id: "a1", kind: "continue", appName: "Mail", bundleId: "com.apple.mail", createdAt: minutesAgo(6), outcome: "accepted", preview: " $4,180.00, due December 15.", sources: ["Numbers"], latencyMs: 940 },
    { id: "a2", kind: "write", appName: "Slack", bundleId: "com.tinyspeck.slackmacgap", createdAt: minutesAgo(18), outcome: "accepted", preview: "Hi Priya, it moved to Thursday at 3pm in room 4B.", sources: ["Bridge memory"], latencyMs: 1180 },
    { id: "a3", kind: "ask", appName: "Ask", bundleId: "", createdAt: minutesAgo(40), outcome: null, preview: "", sources: ["Linear", "Bridge memory"], latencyMs: 4420 },
    { id: "a4", kind: "continue", appName: "Figma", bundleId: "com.figma.Desktop", createdAt: minutesAgo(52), outcome: "dismissed", preview: "", sources: [], latencyMs: 870 },
    { id: "a5", kind: "rewrite", appName: "Mail", bundleId: "com.apple.mail", createdAt: minutesAgo(75), outcome: "partial", preview: "We can't ship on Friday: the build is broken and QA has not signed off.", sources: [], latencyMs: 2310 },
  ];
  const recent = all.filter(item => !deletedApps.has(item.bundleId));
  return {
    today: { suggested: 42, accepted: 23, partial: 4, dismissed: 15, written: 6, asked: 5, charsAccepted: 1834, acceptanceRateBps: 6429, medianLatencyMs: 980 },
    week: { suggested: 268, accepted: 141, partial: 22, dismissed: 105, written: 31, asked: 24, charsAccepted: 11_920, acceptanceRateBps: 6082, medianLatencyMs: 1010 },
    recent,
    apps: knownApps().filter(app => app.access !== "skip").map((app, index) => ({
      bundleId: app.bundleId,
      appName: app.name,
      access: app.access,
      reason: app.reason,
      lastSeenAt: app.lastSeenAt,
      suggested: [96, 71, 38, 30, 22, 0][index] ?? 0,
      accepted: [61, 40, 14, 15, 11, 0][index] ?? 0,
    })),
    sessionsToday: 4,
  };
}

const CONNECTORS: EverywhereConnector[] = [
  { harness: "claude", server: "claude.ai Linear", displayName: "Linear", family: "linear", status: "connected", usable: true, enabled: true, readOnly: true, reason: null },
  { harness: "claude", server: "claude.ai Slack", displayName: "Slack", family: "slack", status: "connected", usable: true, enabled: true, readOnly: true, reason: null },
  { harness: "claude", server: "github", displayName: "Github", family: "github", status: "connected", usable: true, enabled: true, readOnly: true, reason: null },
  { harness: "claude", server: "claude.ai Gmail", displayName: "Gmail", family: "gmail", status: "needs_sign_in", usable: false, enabled: true, readOnly: true, reason: "Sign in to it again in Claude Code." },
  { harness: "codex", server: "notion", displayName: "Notion", family: "notion", status: "connected", usable: true, enabled: false, readOnly: false, reason: null },
  { harness: "codex", server: "railway", displayName: "Railway", family: null, status: "connected", usable: true, enabled: false, readOnly: false, reason: null },
];

const NOT_ALLOWED = "Codex cannot be held to read-only tools. Turn on Codex connectors to let Ask use it, at your own risk.";

// As the host does: a connector on a harness held to read-only tools starts
// on, any other starts off and is usable only once its harness is allowed.
export function mockEverywhereConnectors(): ListEverywhereConnectorsResult {
  const allowed = settings.unrestrictedHarnesses ?? [];
  const connectors = CONNECTORS.map(connector => {
    const rule = settings.connectors.find(candidate => candidate.harness === connector.harness && candidate.server === connector.server);
    const enabled = rule ? rule.enabled : connector.readOnly;
    if (connector.readOnly || allowed.includes(connector.harness)) return { ...connector, enabled };
    return { ...connector, enabled, usable: false, reason: NOT_ALLOWED };
  });
  return { lookups: settings.connectorLookups, connectors };
}

let sessions: EverywhereWorkSession[] = [
  { id: "s1", name: "Acme October invoice", summary: "Checked the October total in Numbers and confirmed it to Tom in Mail.", namedBy: "model", startedAt: minutesAgo(110), endedAt: minutesAgo(62), minutes: 48, apps: ["Numbers", "Mail"], open: false },
  { id: "s2", name: "Checkout redesign review", summary: "Apple Pay button placement in Figma, then notes for the review in Slack.", namedBy: "model", startedAt: minutesAgo(55), endedAt: minutesAgo(12), minutes: 43, apps: ["Figma", "Slack"], open: false },
  { id: "s3", name: "Working in Mail", summary: "8 minutes in Mail.", namedBy: "pending", startedAt: minutesAgo(8), endedAt: minutesAgo(1), minutes: 8, apps: ["Mail"], open: true },
  { id: "s4", name: "Refund flow for annual plans", summary: "Read PAY-19 and drafted the prorating rules in Notes.", namedBy: "model", startedAt: minutesAgo(26 * 60), endedAt: minutesAgo(25 * 60), minutes: 61, apps: ["Safari", "Notes"], open: false },
  { id: "s5", name: "Q2 planning notes", summary: "Two hours in Notes and Numbers on the Q2 plan.", namedBy: "heuristic", startedAt: minutesAgo(50 * 60), endedAt: minutesAgo(48 * 60), minutes: 120, apps: ["Notes", "Numbers"], open: false },
];

export function mockEverywhereSessions(query?: string | null): ListEverywhereSessionsResult {
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const matching = sessions.filter(session => {
    const haystack = `${session.name} ${session.summary} ${session.apps.join(" ")}`.toLowerCase();
    return words.every(word => haystack.includes(word));
  });
  return { sessions: structuredClone(matching) };
}

export function mockDeleteEverywhereHistory(scope: EverywhereHistoryScope): DeleteEverywhereHistoryResult {
  if (scope.kind === "session") {
    const before = sessions.length;
    sessions = sessions.filter(session => session.id !== scope.id);
    return { sessions: before - sessions.length, activity: 0, assists: 0, samples: 0 };
  }
  if (scope.kind === "app") {
    deletedApps = new Set([...deletedApps, scope.bundleId]);
    return { sessions: 0, activity: 12, assists: 3, samples: 1 };
  }
  const removed = sessions.length;
  sessions = [];
  historyDeleted = true;
  return { sessions: removed, activity: 140, assists: 42, samples: 6 };
}

export function mockEverywhereNativeStatus(): EverywhereNativeStatus {
  return {
    supported: true,
    accessibility: true,
    screenRecording: true,
    running: settings.enabled,
    lastTry: settings.enabled ? { app: "Mail", outcome: "suggested", detail: null, atMs: Date.now() - 90_000 } : null,
  };
}
