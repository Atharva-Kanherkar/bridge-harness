// Outcomes (Team Dashboard 17): what the agent work the organization paid for turned into, read from the
// pull requests Bridge linked to sessions. Pure, so the figures can be checked without a store: the Durable
// Object reads the rows and this module counts them.
//
// A pull request is `repo#number`. Its state is the furthest any of its events saw (merged, then closed, then
// open), its time to merge runs from the earliest start of the sessions linked to it to the first event that
// saw it merged, and its cost is the turn cost of those sessions, billed and API-equivalent kept apart and
// never added. Lines of code, commits and per-person figures are deliberately not reported.

/** One `pr.linked` event, as the store holds it. */
export interface OutcomeLink {
  repo: string;
  number: number;
  /** RFC 3339, as stored. */
  at: string;
  state: string | null;
  findings: number | null;
  /** The person and session the link came from, or null when it carried no session. */
  session: string | null;
  harness: string | null;
  team_ids: string[];
}

/** One linked session: when it started and what its turns cost, by billing mode. */
export interface OutcomeSession {
  started_at: string | null;
  /** `api_key` turn cost, or null when no such turn was priced. */
  billed_microusd: number | null;
  /** `subscription` turn cost at list API prices, or null when no such turn was priced. */
  api_equivalent_microusd: number | null;
}

export interface OutcomeFigures {
  prs: number;
  merged: number;
  closed: number;
  open: number;
  merge_rate: number | null;
  median_hours_to_merge: number | null;
  billed_per_merged_microusd: number | null;
  api_equivalent_per_merged_microusd: number | null;
  reviewed: number;
  findings_per_reviewed: number | null;
}

export interface OutcomeGroup extends OutcomeFigures {
  key: string;
}

export interface OutcomeCounts {
  totals: OutcomeFigures;
  by_team: OutcomeGroup[];
  by_repo: OutcomeGroup[];
  by_harness: OutcomeGroup[];
}

type State = "merged" | "closed" | "open";

interface PullRequestOutcome {
  repo: string;
  state: State;
  hours_to_merge: number | null;
  sessions: Set<string>;
  teams: Set<string>;
  harnesses: Set<string>;
  findings: number | null;
}

const HOUR_MS = 3_600_000;

/**
 * The outcome figures of the pull requests first linked in `[fromMs, toMs)`. `links` must hold every link of
 * those pull requests up to `toMs`, including ones before `fromMs`, so "first linked" is decided here.
 */
export function outcomesOf(links: OutcomeLink[], sessions: Map<string, OutcomeSession>, fromMs: number, toMs: number): OutcomeCounts {
  const byPr = new Map<string, OutcomeLink[]>();
  for (const link of links) {
    const at = Date.parse(link.at);
    if (!Number.isFinite(at) || at >= toMs) continue;
    const key = `${link.repo.toLowerCase()}#${link.number}`;
    const held = byPr.get(key);
    if (held) held.push(link);
    else byPr.set(key, [link]);
  }
  const prs: PullRequestOutcome[] = [];
  for (const group of byPr.values()) {
    const sorted = group.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const [first] = sorted;
    if (first === undefined || Date.parse(first.at) < fromMs) continue;
    prs.push(outcomeOf(first, sorted, sessions));
  }
  const totals = figuresOf(prs, sessions);
  return {
    totals,
    by_team: groupsOf(prs, sessions, (pr) => pr.teams),
    by_repo: groupsOf(prs, sessions, (pr) => [pr.repo]),
    by_harness: groupsOf(prs, sessions, (pr) => pr.harnesses),
  };
}

/** One pull request from its links, oldest (`first`) first. */
function outcomeOf(first: OutcomeLink, links: OutcomeLink[], sessions: Map<string, OutcomeSession>): PullRequestOutcome {
  const states = new Set(links.map((link) => link.state));
  const state: State = states.has("merged") ? "merged" : states.has("closed") ? "closed" : "open";
  const linked = new Set<string>();
  const teams = new Set<string>();
  const harnesses = new Set<string>();
  let findings: number | null = null;
  for (const link of links) {
    if (link.session !== null) linked.add(link.session);
    for (const team of link.team_ids) teams.add(team);
    if (link.harness !== null) harnesses.add(link.harness);
    // Sorted by time, so the last count seen is the latest review's.
    if (link.findings !== null) findings = link.findings;
  }
  let hours: number | null = null;
  const merged = links.find((link) => link.state === "merged");
  if (merged) {
    const starts = [...linked]
      .map((key) => sessions.get(key)?.started_at)
      .map((at) => (at ? Date.parse(at) : Number.NaN))
      .filter((at) => Number.isFinite(at));
    const start = starts.length > 0 ? Math.min(...starts) : Date.parse(first.at);
    hours = Math.max(0, Date.parse(merged.at) - start) / HOUR_MS;
  }
  return { repo: first.repo.toLowerCase(), state, hours_to_merge: hours, sessions: linked, teams, harnesses, findings };
}

function figuresOf(prs: PullRequestOutcome[], sessions: Map<string, OutcomeSession>): OutcomeFigures {
  const merged = prs.filter((pr) => pr.state === "merged");
  const closed = prs.filter((pr) => pr.state === "closed").length;
  // Each session once, however many merged pull requests it is linked to.
  const spent = new Set<string>();
  for (const pr of merged) for (const key of pr.sessions) spent.add(key);
  let billed: number | null = null;
  let apiEquivalent: number | null = null;
  for (const key of spent) {
    const session = sessions.get(key);
    if (!session) continue;
    if (session.billed_microusd !== null) billed = (billed ?? 0) + session.billed_microusd;
    if (session.api_equivalent_microusd !== null) apiEquivalent = (apiEquivalent ?? 0) + session.api_equivalent_microusd;
  }
  const reviewed = prs.filter((pr) => pr.findings !== null);
  const findings = reviewed.reduce((sum, pr) => sum + (pr.findings ?? 0), 0);
  return {
    prs: prs.length,
    merged: merged.length,
    closed,
    open: prs.length - merged.length - closed,
    merge_rate: prs.length === 0 ? null : round(merged.length / prs.length, 3),
    median_hours_to_merge: median(merged.map((pr) => pr.hours_to_merge ?? 0)),
    billed_per_merged_microusd: merged.length === 0 || billed === null ? null : Math.round(billed / merged.length),
    api_equivalent_per_merged_microusd: merged.length === 0 || apiEquivalent === null ? null : Math.round(apiEquivalent / merged.length),
    reviewed: reviewed.length,
    findings_per_reviewed: reviewed.length === 0 ? null : round(findings / reviewed.length, 1),
  };
}

function groupsOf(
  prs: PullRequestOutcome[],
  sessions: Map<string, OutcomeSession>,
  keysOf: (pr: PullRequestOutcome) => Iterable<string>,
): OutcomeGroup[] {
  const groups = new Map<string, PullRequestOutcome[]>();
  for (const pr of prs) {
    for (const key of keysOf(pr)) {
      const held = groups.get(key);
      if (held) held.push(pr);
      else groups.set(key, [pr]);
    }
  }
  return [...groups]
    .map(([key, members]) => ({ key, ...figuresOf(members, sessions) }))
    .toSorted((a, b) => b.prs - a.prs || a.key.localeCompare(b.key));
}

/** The median, to one decimal, or null for none. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const at = (index: number) => sorted[index] ?? 0;
  const value = sorted.length % 2 === 1 ? at(middle) : (at(middle - 1) + at(middle)) / 2;
  return round(value, 1);
}

function round(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}
