import { usd } from "../budgets";
import { harnessName } from "../decision-rules";
import type { Candidate } from "./types";

export interface FindingText {
  title: string;
  detail: string;
  fix: string;
}

export type Reader = { name: string } | "self";

const HOUR_MS = 3_600_000;
const HALF_CENT = 5_000;
const SERVER_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

const STATUS_PAGES: ReadonlySet<string> = new Set(["claude", "codex"]);

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export function ago(fromMs: number, nowMs: number): string {
  const ms = Math.max(0, nowMs - fromMs);
  if (ms < HOUR_MS) return count(Math.max(1, Math.floor(ms / 60_000)), "minute");
  if (ms < 48 * HOUR_MS) return count(Math.floor(ms / HOUR_MS), "hour");
  return count(Math.floor(ms / (24 * HOUR_MS)), "day");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayText = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;

export function describeFinding(finding: Pick<Candidate, "detector" | "evidence" | "harness" | "scope_id">, reader: Reader, nowMs: number): FindingText {
  const self = reader === "self";
  const name = self ? "You" : reader.name;
  const whose = self ? "Your" : `${reader.name}'s`;
  const harness = harnessName(finding.harness);
  const item = finding as Candidate;
  switch (item.detector) {
    case "login_expired": {
      const { failed_at: failedAt, times } = item.evidence;
      return {
        title: `${whose} ${harness} sign-in stopped working`,
        detail:
          times > 1
            ? `${times.toLocaleString("en-US")} turns failed on sign-in, the last ${ago(Date.parse(failedAt), nowMs)} ago, and nothing has worked since.`
            : `The last turn failed on sign-in ${ago(Date.parse(failedAt), nowMs)} ago, and nothing has worked since.`,
        fix: self
          ? `Sign in to ${harness} again in Bridge, under Settings, Coding agents.`
          : `Ask them to sign in to ${harness} again in Bridge, under Settings, Coding agents.`,
      };
    }
    case "provider_down":
      return {
        title: `${harness} is failing for ${count(item.evidence.people, "person", "people")}`,
        detail: `Their last turns ended in a provider error or a lost connection, starting ${ago(Date.parse(item.evidence.since), nowMs)} ago, and nothing has worked since.`,
        fix: `${STATUS_PAGES.has(finding.harness) ? `Check ${harness}'s status page.` : `Check that the provider behind ${harness} is up.`} Work can move to another agent until it is back.`,
      };
    case "limit_days":
      return {
        title: `${name} ran out of ${harness} on ${item.evidence.days} of the last 7 days`,
        detail: `${self ? "You" : "They"} hit the plan limit and had to wait. The last time was ${dayText(item.evidence.last_day)}.`,
        fix: self ? "Ask for a bigger plan, or move some work to another agent." : "Look at their seat. A bigger plan may cost less than the waiting.",
      };
    case "spend_jump": {
      const { day, microusd, usual_microusd: usual, times, api_key_microusd: apiKey } = item.evidence;
      return {
        title: `${name} used ${times > 100 ? "over 100" : times} times ${self ? "your" : "their"} usual day`,
        detail:
          `${usd(microusd)} at list price on ${dayText(day)}, against a usual ${usd(usual)}. ` +
          (apiKey >= HALF_CENT ? `${usd(apiKey)} of it was charged to API keys.` : `${apiKey > 0 ? "Almost none" : "None"} of it was charged to an API key.`),
        fix: "Open the sessions that used the most and check the work was worth it.",
      };
    }
    case "tool_failing": {
      const { calls, failures, people } = item.evidence;
      return {
        title: `The ${item.scope_id} MCP server fails for ${count(people, "person", "people")}`,
        detail: `${failures.toLocaleString("en-US")} of ${count(calls, "call")} failed since yesterday.`,
        fix: "Check that the server is up and its sign-in still works, then tell the people who use it.",
      };
    }
    case "harness_silent":
      return {
        title: `${harness} stopped reporting`,
        detail: `${count(item.evidence.people, "person", "people")} used it in the week up to ${dayText(item.evidence.last_day)}. Nothing has arrived for ${count(item.evidence.days, "working day")}.`,
        fix: "If people still use it, check that Bridge is up to date and signed in on one of their Macs.",
      };
    case "person_silent":
      return {
        title: self ? `Nothing recorded from you for ${count(item.evidence.days, "working day")}` : `Nothing from ${name} for ${count(item.evidence.days, "working day")}`,
        detail: `${self ? "You were" : "They were"} active on ${item.evidence.active_days} of the 14 days up to ${dayText(item.evidence.last_day)}.`,
        fix: self ? "If you used agents since, check that Bridge is signed in on your Mac." : "They may be away. If not, check that Bridge is signed in on their Mac.",
      };
  }
}

export function digestText(finding: Pick<Candidate, "detector" | "evidence" | "harness" | "scope_id">, label: string | null, nowMs: number): FindingText {
  const named = finding.detector !== "tool_failing" || SERVER_NAME.test(finding.scope_id);
  return describeFinding(named ? finding : { ...finding, scope_id: "unnamed" }, { name: label ?? "A person" }, nowMs);
}
