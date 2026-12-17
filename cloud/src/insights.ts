/**
 * Org insights (#1437), the pure parts: scopes and periods, the digest a
 * model reads, and the check every report passes before it is stored.
 *
 * The division of labour is strict. Every figure is computed by the store and
 * written into the digest by `renderDigest`; a model on an admin's own Bridge
 * writes prose about it; `judgeReport` refuses any number, person or target
 * the digest does not hold. The Mac runs the same check before it posts
 * (`bridge-core/src/org_insights.rs`), and both read the cases in
 * `testing/fixtures/org-insights/validator-cases.json`, so the two cannot
 * drift apart.
 *
 * People never appear by id, name or email in anything a model reads: only as
 * `Person N`, numbered within one context.
 */

import { badRequest } from "./http";
import type { DayRange } from "./org-telemetry";
import type { TelemetryLevel } from "./policy";
import { OWNER_ID } from "./validate";

export const INSIGHT_LIMITS = {
  defaultDays: 7,
  maxDays: 31,
  contextTtlMs: 24 * 60 * 60 * 1000,
  headline: 80,
  summary: 600,
  title: 48,
  detail: 240,
  highlights: 5,
  risks: 5,
  recommendations: 4,
  recommendationTitle: 60,
  why: 240,
  action: 240,
  target: 60,
  model: 128,
  /** People listed by label in a digest; the rest are counted. */
  peopleListed: 15,
  /** Teams listed by name in a digest; the rest are counted. */
  teamsListed: 25,
  listPage: 50,
  /** Open findings a digest names. */
  findingsListed: 10,
} as const;

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
export const HARNESS_NAME = /^[a-z0-9._-]{1,64}$/;

export type InsightScope = { kind: "org" } | { kind: "team"; team_id: string } | { kind: "person"; person_id: string };

/** `org`, `team:<team id>` or `person:<person id>`; anything else is a 400. */
export function parseInsightScope(raw: string | undefined, where = "query.scope"): InsightScope {
  if (raw === "org") return { kind: "org" };
  if (raw?.startsWith("team:")) {
    const teamId = raw.slice(5);
    if (OWNER_ID.test(teamId)) return { kind: "team", team_id: teamId };
  }
  if (raw?.startsWith("person:")) {
    const personId = raw.slice(7);
    if (PERSON_ID.test(personId)) return { kind: "person", person_id: personId };
  }
  throw badRequest(`${where}: org, team:<team id> or person:<person id>`);
}

/** The scope as one string, as stored and as the console filters by. */
export function scopeKey(scope: InsightScope): string {
  return scope.kind === "org" ? "org" : scope.kind === "team" ? `team:${scope.team_id}` : `person:${scope.person_id}`;
}

const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseDay(raw: string, name: string): string {
  if (!DAY.test(raw) || raw < "1970-01-01" || !Number.isFinite(dayMs(raw)) || dayOf(dayMs(raw)) !== raw) {
    throw badRequest(`query.${name}: a day as YYYY-MM-DD, 1970-01-01 or later`);
  }
  return raw;
}

/**
 * The period a report covers and the one before it, of the same length. By
 * default the 7 days ending yesterday: today is not over. At most 31 days,
 * never past today.
 */
export function insightPeriod(query: Map<string, string>, nowMs: number): { period: DayRange; previous: DayRange } {
  const today = dayOf(nowMs);
  const toRaw = query.get("to");
  const fromRaw = query.get("from");
  const to = toRaw === undefined ? dayOf(nowMs - DAY_MS) : parseDay(toRaw, "to");
  if (to > today) throw badRequest("query.to: today or earlier");
  const from = fromRaw === undefined ? dayOf(dayMs(to) - (INSIGHT_LIMITS.defaultDays - 1) * DAY_MS) : parseDay(fromRaw, "from");
  if (from > to) throw badRequest("query.from: on or before to");
  const days = (dayMs(to) - dayMs(from)) / DAY_MS + 1;
  if (days > INSIGHT_LIMITS.maxDays) throw badRequest(`query.from: at most ${INSIGHT_LIMITS.maxDays} days up to to`);
  const previousTo = dayOf(dayMs(from) - DAY_MS);
  return { period: { from, to }, previous: { from: dayOf(dayMs(previousTo) - (days - 1) * DAY_MS), to: previousTo } };
}

// ------------------------------------------------------------------ the check

export const TONES = ["neutral", "good", "watch"] as const;
export type Tone = (typeof TONES)[number];

export interface InsightReport {
  headline: string;
  summary: string;
  highlights: { title: string; detail: string; tone: Tone }[];
  risks: { title: string; detail: string }[];
  recommendations: { title: string; why: string; action: string; target: string }[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Printable text of 1 to `max` characters after trimming, else null. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if ((code < 0x20 && code !== 0x0a) || code === 0x7f) return null;
  }
  return trimmed;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value);
}

/**
 * A report's shape and bounds (V4), trimmed. Unknown keys, missing keys, a
 * string out of bounds or a list too long are each refused with a reason.
 */
export function checkReport(raw: unknown): { report: InsightReport } | { error: string } {
  if (!isObject(raw) || !onlyKeys(raw, ["headline", "summary", "highlights", "risks", "recommendations"])) {
    return { error: "The report must have exactly headline, summary, highlights, risks and recommendations." };
  }
  const headline = text(raw.headline, INSIGHT_LIMITS.headline);
  const summary = text(raw.summary, INSIGHT_LIMITS.summary);
  if (headline === null) return { error: `The headline must be 1 to ${INSIGHT_LIMITS.headline} characters.` };
  if (summary === null) return { error: `The summary must be 1 to ${INSIGHT_LIMITS.summary} characters.` };
  const { highlights, risks, recommendations } = raw;
  if (!Array.isArray(highlights) || highlights.length < 1 || highlights.length > INSIGHT_LIMITS.highlights) {
    return { error: `There must be 1 to ${INSIGHT_LIMITS.highlights} highlights.` };
  }
  if (!Array.isArray(risks) || risks.length > INSIGHT_LIMITS.risks) return { error: `There must be at most ${INSIGHT_LIMITS.risks} risks.` };
  if (!Array.isArray(recommendations) || recommendations.length > INSIGHT_LIMITS.recommendations) {
    return { error: `There must be at most ${INSIGHT_LIMITS.recommendations} recommendations.` };
  }
  const report: InsightReport = { headline, summary, highlights: [], risks: [], recommendations: [] };
  for (const item of highlights) {
    if (!isObject(item) || !onlyKeys(item, ["title", "detail", "tone"])) return { error: "A highlight must have exactly title, detail and tone." };
    const title = text(item.title, INSIGHT_LIMITS.title);
    const detail = text(item.detail, INSIGHT_LIMITS.detail);
    if (title === null || detail === null) return { error: "A highlight's title or detail is empty or too long." };
    if (!(TONES as readonly unknown[]).includes(item.tone)) return { error: "A highlight's tone must be neutral, good or watch." };
    report.highlights.push({ title, detail, tone: item.tone as Tone });
  }
  for (const item of risks) {
    if (!isObject(item) || !onlyKeys(item, ["title", "detail"])) return { error: "A risk must have exactly title and detail." };
    const title = text(item.title, INSIGHT_LIMITS.title);
    const detail = text(item.detail, INSIGHT_LIMITS.detail);
    if (title === null || detail === null) return { error: "A risk's title or detail is empty or too long." };
    report.risks.push({ title, detail });
  }
  for (const item of recommendations) {
    if (!isObject(item) || !onlyKeys(item, ["title", "why", "action", "target"])) {
      return { error: "A recommendation must have exactly title, why, action and target." };
    }
    const title = text(item.title, INSIGHT_LIMITS.recommendationTitle);
    const why = text(item.why, INSIGHT_LIMITS.why);
    const action = text(item.action, INSIGHT_LIMITS.action);
    const target = text(item.target, INSIGHT_LIMITS.target);
    if (title === null || why === null || action === null || target === null) {
      return { error: "A recommendation's title, why, action or target is empty or too long." };
    }
    report.recommendations.push({ title, why, action, target });
  }
  return { report };
}

const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
const LABEL = /\bperson\s+(\d+)\b/gi;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/**
 * A number as written, compared by value: commas dropped, leading zeros and
 * trailing decimal zeros removed. `$1,234.50` is `1234.5`; `07` is `7`.
 */
export function canonicalNumber(raw: string): string {
  const plain = raw.replace(/,/g, "");
  const [whole = "", fraction] = plain.split(".");
  const integer = whole.replace(/^0+(?=\d)/, "");
  const decimals = (fraction ?? "").replace(/0+$/, "");
  return decimals === "" ? integer : `${integer}.${decimals}`;
}

/** Every number in `text`, canonical, in order. */
export function numbersIn(value: string): string[] {
  return [...value.matchAll(NUMBER)].map((match) => canonicalNumber(match[0]));
}

/** Every `Person N` in `text`, written `Person N`, in order. */
export function labelsIn(value: string): string[] {
  return [...value.matchAll(LABEL)].map((match) => `Person ${canonicalNumber(match[1] ?? "")}`);
}

/** Every string of a report a reader sees. */
export function reportStrings(report: InsightReport): string[] {
  return [
    report.headline,
    report.summary,
    ...report.highlights.flatMap((item) => [item.title, item.detail]),
    ...report.risks.flatMap((item) => [item.title, item.detail]),
    ...report.recommendations.flatMap((item) => [item.title, item.why, item.action, item.target]),
  ];
}

export interface Verdict {
  ok: boolean;
  /** Numbers the digest does not hold, canonical, sorted, each once. */
  numbers: string[];
  /** `Person N` labels the context does not have, sorted, each once. */
  people: string[];
  emails: boolean;
  /** Recommendation targets that are neither `org` nor in the digest. */
  targets: string[];
  /** What was wrong, in words a model can act on; null when ok. */
  reason: string | null;
}

/** Each once, by `key` then by text. Numbers sort by value, labels by their number, targets by text. */
function sortedUnique(values: string[], key: (value: string) => number): string[] {
  return [...new Set(values)].toSorted((a, b) => key(a) - key(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** V1 to V3 and the target rule, on a report that passed `checkReport`. */
export function judgeReport(report: InsightReport, digest: string, labels: readonly string[]): Verdict {
  const allowed = new Set(numbersIn(digest));
  const known = new Set(labels);
  const strings = reportStrings(report);
  const numbers = sortedUnique(strings.flatMap(numbersIn).filter((value) => !allowed.has(value)), Number);
  const people = sortedUnique(strings.flatMap(labelsIn).filter((label) => !known.has(label)), (label) => Number(label.slice(7)));
  const emails = strings.some((value) => EMAIL.test(value));
  const targets = sortedUnique(report.recommendations.map((item) => item.target).filter((target) => target !== "org" && !digest.includes(target)), () => 0);
  const reasons: string[] = [];
  if (numbers.length > 0) reasons.push(`These figures are not in the digest: ${numbers.join(", ")}.`);
  if (people.length > 0) reasons.push(`These people are not in the digest: ${people.join(", ")}.`);
  if (emails) reasons.push("The answer contains an email address.");
  if (targets.length > 0) reasons.push(`These recommendation targets are not in the digest: ${targets.join(", ")}.`);
  return { ok: reasons.length === 0, numbers, people, emails, targets, reason: reasons.length === 0 ? null : reasons.join(" ") };
}

// ----------------------------------------------------------------- the digest

/** Labels for the people in a context: most tokens first, ties by id, then the rest by id. */
export function labelPeople(rows: { person_id: string; tokens: number | null }[], extra: readonly string[] = []): Map<string, string> {
  const ranked = rows.toSorted((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || (a.person_id < b.person_id ? -1 : a.person_id > b.person_id ? 1 : 0));
  const labels = new Map<string, string>();
  for (const row of ranked) if (!labels.has(row.person_id)) labels.set(row.person_id, `Person ${labels.size + 1}`);
  for (const id of [...extra].toSorted()) if (!labels.has(id)) labels.set(id, `Person ${labels.size + 1}`);
  return labels;
}

export interface PeriodFigures {
  sessions: number;
  turns: number;
  tokens: number | null;
  /** API-key turns. Null when none was priced. */
  billed_microusd: number | null;
  /** Subscription turns at list price, not billed. Null when none was priced. */
  api_equivalent_microusd: number | null;
  active_people: number;
  unpriced_turns: number;
}

export interface HarnessFigures {
  sessions: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
}

export const PERSON_STATUS_TEXT = {
  active: "active",
  quiet: "quiet",
  not_reporting: "not reporting",
  never_reported: "never reported",
} as const;
export type InsightPersonStatus = keyof typeof PERSON_STATUS_TEXT;

export interface InsightFigures {
  scope: InsightScope["kind"];
  /** The organization's or team's name, or the person's label. */
  scope_name: string;
  period: DayRange;
  previous: DayRange;
  level: TelemetryLevel;
  totals: { now: PeriodFigures; before: PeriodFigures };
  harnesses: { harness: string | null; now: HarnessFigures; before: HarnessFigures }[];
  /** Null for a person scope. */
  teams:
    | {
        name: string;
        members: number;
        not_reporting: number;
        /** People at plan-limit pressure in the period. */
        pressure: number;
        now: HarnessFigures;
        before: HarnessFigures;
      }[]
    | null;
  /** Teams in scope not listed one by one. */
  teams_unlisted: number;
  people: {
    label: string;
    status: InsightPersonStatus;
    sessions: number;
    tokens: number | null;
    billed_microusd: number | null;
    api_equivalent_microusd: number | null;
    /** Highest 7-day plan reading, whole percent; null with none. */
    peak_7d: number | null;
    five_hour_hits: number | null;
  }[];
  /** People in scope not listed one by one. */
  people_unlisted: number;
  statuses: Record<InsightPersonStatus, number>;
  coverage: { managed: number; signed_in: number; reporting: number; never_reported: number } | null;
  budgets: { name: string; percent: number; state: "ok" | "warning" | "over" }[];
  /** Open "Needs attention" findings in scope (#1439), the most severe first. Absent with none. */
  findings?: { severity: "high" | "medium" | "low"; title: string; detail: string; fix: string }[];
}

const grouped = (value: number) => {
  const sign = value < 0 ? "-" : "";
  return sign + String(Math.abs(Math.trunc(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};

/** `1,234`, or `unknown`. */
export const countText = (value: number | null) => (value === null ? "unknown" : grouped(value));

/** `$1,234.50` from microdollars, or `unknown`. */
export function usdText(microusd: number | null): string {
  if (microusd === null) return "unknown";
  const cents = Math.round(microusd / 10_000);
  // The sign goes before the dollar, and on its own: -50 cents has no whole dollars to carry it.
  const sign = cents < 0 ? "-" : "";
  const whole = Math.abs(cents);
  return `${sign}$${grouped(Math.trunc(whole / 100))}.${String(whole % 100).padStart(2, "0")}`;
}

/** How `now` compares with `before`, in whole percent. */
export function changeText(now: number | null, before: number | null): string {
  if (now === null || before === null) return "change unknown";
  if (now === before) return "no change";
  if (before === 0) return "new this period";
  const percent = Math.round(((now - before) / before) * 100);
  if (percent === 0) return "no change";
  return percent > 0 ? `up ${percent}%` : `down ${-percent}%`;
}

const LEVEL_TEXT: Record<TelemetryLevel, string> = { 0: "Off", 1: "Usage", 2: "Activity", 3: "Prompts", 4: "Transcripts" };

/** `<now> (previous <before>, <change>)` for one figure. */
function compared(now: number | null, before: number | null, format: (value: number | null) => string): string {
  return `${format(now)} (previous period ${format(before)}, ${changeText(now, before)})`;
}

/**
 * The digest a model reads: every figure written exactly as it may be quoted,
 * billed spend and API-equivalent value always on separate lines, and a
 * figure nobody reported written `unknown`.
 */
export function renderDigest(figures: InsightFigures): string {
  const lines: string[] = [];
  const scopeText = figures.scope === "org" ? "the organization" : figures.scope === "team" ? "the team" : "one person";
  lines.push(`Scope: ${scopeText}, ${figures.scope_name}.`);
  lines.push(`Period: ${figures.period.from} to ${figures.period.to}. Previous period: ${figures.previous.from} to ${figures.previous.to}.`);
  lines.push(`Capture level: ${LEVEL_TEXT[figures.level]}.`);
  lines.push("");
  const { now, before } = figures.totals;
  lines.push("Totals:");
  lines.push(`- Sessions: ${compared(now.sessions, before.sessions, countText)}`);
  lines.push(`- Turns: ${compared(now.turns, before.turns, countText)}`);
  lines.push(`- Tokens: ${compared(now.tokens, before.tokens, countText)}`);
  lines.push(`- Billed spend (API keys): ${compared(now.billed_microusd, before.billed_microusd, usdText)}`);
  lines.push(`- API-equivalent value of subscription use (not billed): ${compared(now.api_equivalent_microusd, before.api_equivalent_microusd, usdText)}`);
  lines.push(`- Active people: ${compared(now.active_people, before.active_people, countText)}`);
  lines.push(`- Turns with no price: ${countText(now.unpriced_turns)}`);
  lines.push("");
  lines.push("By harness:");
  if (figures.harnesses.length === 0) lines.push("- none");
  for (const row of figures.harnesses) {
    lines.push(
      `- ${row.harness ?? "unknown harness"}: sessions ${compared(row.now.sessions, row.before.sessions, countText)}; ` +
        `tokens ${compared(row.now.tokens, row.before.tokens, countText)}; ` +
        `billed ${usdText(row.now.billed_microusd)}; API-equivalent ${usdText(row.now.api_equivalent_microusd)}`,
    );
  }
  if (figures.teams !== null) {
    lines.push("");
    lines.push("Teams:");
    if (figures.teams.length === 0) lines.push("- none");
    for (const team of figures.teams) {
      lines.push(
        `- ${team.name}: ${countText(team.members)} members; sessions ${compared(team.now.sessions, team.before.sessions, countText)}; ` +
          `tokens ${countText(team.now.tokens)}; billed ${usdText(team.now.billed_microusd)}; ` +
          `API-equivalent ${usdText(team.now.api_equivalent_microusd)}; ${countText(team.pressure)} at plan-limit pressure; ` +
          `${countText(team.not_reporting)} not reporting`,
      );
    }
    if (figures.teams_unlisted > 0) lines.push(`- ${countText(figures.teams_unlisted)} more teams not listed`);
  }
  lines.push("");
  lines.push("People, most tokens first:");
  if (figures.people.length === 0) lines.push("- none");
  for (const person of figures.people) {
    lines.push(
      `- ${person.label} (${PERSON_STATUS_TEXT[person.status]}): ${countText(person.sessions)} sessions; ${countText(person.tokens)} tokens; ` +
        `billed ${usdText(person.billed_microusd)}; API-equivalent ${usdText(person.api_equivalent_microusd)}; ` +
        `7-day plan peak ${person.peak_7d === null ? "unknown" : `${countText(person.peak_7d)}%`}; ` +
        `5-hour limit hits ${countText(person.five_hour_hits)}`,
    );
  }
  if (figures.people_unlisted > 0) lines.push(`- ${countText(figures.people_unlisted)} more people not listed`);
  lines.push(
    `People by status: ${countText(figures.statuses.active)} active, ${countText(figures.statuses.quiet)} quiet, ` +
      `${countText(figures.statuses.not_reporting)} not reporting, ${countText(figures.statuses.never_reported)} never reported.`,
  );
  if (figures.coverage !== null) {
    const coverage = figures.coverage;
    lines.push(
      `Reporting: ${countText(coverage.managed)} managed people, ${countText(coverage.signed_in)} signed in, ` +
        `${countText(coverage.reporting)} reporting in the last 14 days, ${countText(coverage.never_reported)} never reported.`,
    );
  }
  lines.push("");
  lines.push("Budgets this month:");
  if (figures.budgets.length === 0) lines.push("- none");
  for (const budget of figures.budgets) lines.push(`- ${budget.name}: ${countText(budget.percent)}% used (${budget.state})`);
  if (figures.findings !== undefined && figures.findings.length > 0) {
    lines.push("");
    lines.push("Needs attention now:");
    for (const item of figures.findings) lines.push(`- ${item.title} (${item.severity}). ${item.detail} ${item.fix}`);
  }
  return lines.join("\n");
}

/** A digest never carries an email address: the Mac refuses to run on one that does. */
export const digestHasEmail = (digest: string) => EMAIL.test(digest);

// ---------------------------------------------------------------- delivery

/** The text a Slack message or email carries for a stored org insight. */
export function insightMessage(report: InsightReport, period: DayRange, consoleUrl: string | null): { subject: string; text: string } {
  const lines = [`${period.from} to ${period.to}`, "", report.summary, ""];
  for (const item of report.highlights) lines.push(`- ${item.title}: ${item.detail}`);
  if (report.risks.length > 0) {
    lines.push("", "Risks:");
    for (const item of report.risks) lines.push(`- ${item.title}: ${item.detail}`);
  }
  if (report.recommendations.length > 0) {
    lines.push("", "Recommendations:");
    for (const item of report.recommendations) lines.push(`- ${item.title} (${item.target}): ${item.action}`);
  }
  if (consoleUrl) lines.push("", consoleUrl);
  return { subject: `Bridge digest: ${report.headline}`, text: lines.join("\n") };
}
