/**
 * Budgets and spend alerts (#1434): the arithmetic, checks and messages,
 * kept apart from the Durable Object so each rule is tested on its own.
 *
 * A budget watches billed spend only: `api_key` usage plus seats prorated to
 * date. API-equivalent value (subscription usage priced at list rates) never
 * counts toward a budget and never appears in an alert.
 */

import { toHex } from "./bytes";
import { addDays, daysInMonth } from "./seat-cost";

export const BUDGET_TARGETS = ["org", "team", "person"] as const;
export type BudgetTarget = (typeof BUDGET_TARGETS)[number];
export const isBudgetTarget = (value: unknown): value is BudgetTarget =>
  typeof value === "string" && (BUDGET_TARGETS as readonly string[]).includes(value);

export const CHANNEL_KINDS = ["email", "slack", "webhook"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export const DEFAULT_THRESHOLDS = [50, 80, 100];
export const BUDGET_LIMITS = {
  maxThresholds: 5,
  minThreshold: 1,
  maxThreshold: 200,
  maxChannels: 5,
  maxEmailPeople: 10,
  maxMonthMicrousd: 10_000_000_000_000,
  maxSlackUrl: 512,
  maxWebhookUrl: 2048,
} as const;

/** A failed delivery is tried this many times in all. */
export const DELIVERY_ATTEMPTS = 6;
export const DELIVERY_TIMEOUT_MS = 10_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** The device shows a notice from these. */
export const WARNING_PERCENT = 80;
export const OVER_PERCENT = 100;
export type BudgetState = "ok" | "warning" | "over";

/** A channel as the store keeps it: Slack and webhook URLs and secrets sealed. */
export type StoredChannel =
  | { channel_id: string; kind: "email"; people: string[] }
  | { channel_id: string; kind: "slack"; url_sealed: string; hint: string }
  | { channel_id: string; kind: "webhook"; url_sealed: string; secret_sealed: string; hint: string };

/** A channel as any response shows it: never a URL or a secret. */
export type ChannelView =
  | { channel_id: string; kind: "email"; people: string[] }
  | { channel_id: string; kind: "slack" | "webhook"; hint: string };

export const channelView = (channel: StoredChannel): ChannelView =>
  channel.kind === "email"
    ? { channel_id: channel.channel_id, kind: "email", people: channel.people }
    : { channel_id: channel.channel_id, kind: channel.kind, hint: channel.hint };

export interface Spend {
  api_key_microusd: number;
  seats_microusd: number;
  total_microusd: number;
  unpriced_turns: number;
}

export const monthOf = (day: string) => day.slice(0, 7);
export const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
export const monthEnd = (day: string) => `${day.slice(0, 7)}-${String(daysInMonth(day)).padStart(2, "0")}`;
/** Days of the month after `day`. */
export const daysLeftAfter = (day: string) => daysInMonth(day) - Number(day.slice(8, 10));
export const dayOfMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Billed spend at month end if the last 7 days' `api_key` pace holds: the
 * total so far, that pace for each day left, and what the seats open today
 * still cost this month.
 */
export function forecastOf(total: number, apiKeyLast7: number, seatsRest: number, today: string): number {
  return total + Math.round((apiKeyLast7 / 7) * daysLeftAfter(today)) + seatsRest;
}

/** Share of the budget spent, in percent; never rounded here. */
export const percentOf = (total: number, month: number) => (month > 0 ? (total * 100) / month : 0);

export const stateOf = (percent: number): BudgetState =>
  percent >= OVER_PERCENT ? "over" : percent >= WARNING_PERCENT ? "warning" : "ok";

/** Thresholds reached at `percent` that have not fired yet this month, lowest first. */
export function newlyCrossed(thresholds: number[], percent: number, fired: ReadonlySet<number>): number[] {
  return thresholds.filter((threshold) => threshold <= percent && !fired.has(threshold)).toSorted((a, b) => a - b);
}

/** How long a delivery waits after its `attempts`-th failure. */
export const backoffMs = (attempts: number) => Math.min(BACKOFF_BASE_MS * 4 ** Math.max(0, attempts - 1), BACKOFF_CAP_MS);

/** The next whole hour strictly after `nowMs`. */
export const nextHour = (nowMs: number) => (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;

/** The thresholds as a sorted list, or a reason. */
export function checkThresholds(value: unknown): number[] | string {
  if (!Array.isArray(value) || value.length < 1 || value.length > BUDGET_LIMITS.maxThresholds) {
    return `1 to ${BUDGET_LIMITS.maxThresholds} whole percentages`;
  }
  const out = new Set<number>();
  for (const item of value) {
    if (!Number.isInteger(item) || item < BUDGET_LIMITS.minThreshold || item > BUDGET_LIMITS.maxThreshold) {
      return `whole percentages from ${BUDGET_LIMITS.minThreshold} to ${BUDGET_LIMITS.maxThreshold}`;
    }
    if (out.has(item)) return "each percentage once";
    out.add(item);
  }
  return [...out].toSorted((a, b) => a - b);
}

export function checkAmount(value: unknown): number | string {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= BUDGET_LIMITS.maxMonthMicrousd
    ? (value as number)
    : `whole microdollars from 1 to ${BUDGET_LIMITS.maxMonthMicrousd}`;
}

const SLACK_PREFIX = "https://hooks.slack.com/services/";

/** A Slack incoming webhook URL, or a reason. */
export function checkSlackUrl(value: unknown): string | { reason: string } {
  if (typeof value !== "string" || value.length > BUDGET_LIMITS.maxSlackUrl || !value.startsWith(SLACK_PREFIX)) {
    return { reason: `a Slack incoming webhook URL (${SLACK_PREFIX}…), at most ${BUDGET_LIMITS.maxSlackUrl} characters` };
  }
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hostname !== "hooks.slack.com") throw new Error();
  } catch {
    return { reason: "a Slack incoming webhook URL" };
  }
  return value;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** An https URL on a DNS name, or a reason. */
export function checkWebhookUrl(value: unknown): string | { reason: string } {
  const reason = { reason: `an https URL on a public host name, at most ${BUDGET_LIMITS.maxWebhookUrl} characters` };
  if (typeof value !== "string" || value.length > BUDGET_LIMITS.maxWebhookUrl) return reason;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return reason;
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    host.startsWith("[") ||
    IPV4.test(host) ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    !host.includes(".")
  ) {
    return reason;
  }
  return value;
}

/** What a response shows of a URL: its host and, for a long path, the last 4 characters. */
export function urlHint(value: string): string {
  const url = new URL(value);
  const tail = `${url.pathname}${url.search}`;
  return `${url.host}/…${tail.length > 8 ? tail.slice(-4) : ""}`;
}

export const newChannelId = () => `ch_${toHex(crypto.getRandomValues(new Uint8Array(6)))}`;

function base64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export const newSigningSecret = () => `whsec_${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;

const encoder = new TextEncoder();

/** Hex HMAC-SHA256 of `<t>.<body>` under the secret, as a receiver recomputes it. */
export async function signatureOf(secret: string, t: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${t}.${body}`)));
}

/** The `Bridge-Signature` header for a body sent at `nowMs`. */
export async function signatureHeader(secret: string, nowMs: number, body: string): Promise<string> {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${await signatureOf(secret, t, body)}`;
}

/** Dollars with cents, from microdollars. */
export function usd(microusd: number): string {
  const cents = Math.round(microusd / 10_000);
  const sign = cents < 0 ? "-" : "";
  const whole = Math.floor(Math.abs(cents) / 100).toLocaleString("en-US");
  return `${sign}$${whole}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "December 2026" for "2026-12". */
export const monthName = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

export interface AlertFacts {
  target_kind: BudgetTarget;
  target_name: string;
  month: string;
  threshold: number;
  percent: number;
  month_microusd: number;
  spent: Spend;
}

/** The subject and text every channel sends. No API-equivalent figure, ever. */
export function alertMessage(facts: AlertFacts): { subject: string; text: string } {
  const month = monthName(facts.month);
  const percent = Math.floor(facts.percent);
  const lines = [
    `${facts.target_name} has used ${percent}% of the agent budget for ${month}.`,
    `Billed spend so far: ${usd(facts.spent.total_microusd)} of ${usd(facts.month_microusd)} (${usd(facts.spent.api_key_microusd)} API keys, ${usd(facts.spent.seats_microusd)} seats).`,
  ];
  if (facts.spent.unpriced_turns > 0) {
    lines.push(`${facts.spent.unpriced_turns} ${facts.spent.unpriced_turns === 1 ? "turn has" : "turns had"} no price and ${facts.spent.unpriced_turns === 1 ? "is" : "are"} not counted.`);
  }
  lines.push(`This alert is for the ${facts.threshold}% threshold.`);
  return { subject: `Agent budget: ${facts.target_name} at ${facts.threshold}% for ${month}`, text: lines.join("\n") };
}

/** Text for Slack, where `<!channel>` or `<url|label>` in a person's or tool's name would ping or link. */
export const slackText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The first day after `day` in the same month, or null on its last day. */
export const tomorrowInMonth = (day: string): string | null => (daysLeftAfter(day) > 0 ? addDays(day, 1) : null);
