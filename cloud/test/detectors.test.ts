import { describe, expect, it } from "vitest";
import { workingDaysBetween } from "../src/detectors/days";
import { ago, describeFinding } from "../src/detectors/describe";
import {
  DEFAULT_FINDING_SETTINGS,
  detect,
  DETECTORS,
  detectorsAt,
  mergeFindingSettings,
  type BlockFact,
  type Facts,
  type FindingSettings,
  type SpendDay,
} from "../src/detectors";
import { addDays } from "../src/seat-cost";

// Every rule of the "Needs attention" list (#1439), firing and quiet, on facts
// built by hand. Wednesday 16 December 2026, 12:00 UTC.
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const TODAY = "2026-12-16";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const facts = (part: Partial<Facts>): Facts => ({ nowMs: NOW, blocks: [], limits: [], spend: [], tools: [], harnesses: [], people: [], ...part });
const found = (part: Partial<Facts>, settings: Partial<FindingSettings> = {}, level: 0 | 1 | 2 | 3 | 4 = 2) =>
  detect(facts(part), { ...DEFAULT_FINDING_SETTINGS, ...settings }, level);

const block = (agoMs: number, part: Partial<BlockFact> = {}): BlockFact => ({
  person_id: "ada",
  harness: "claude",
  reason: "auth",
  at: new Date(NOW - agoMs).toISOString(),
  first_at: new Date(NOW - agoMs).toISOString(),
  times: 1,
  session_id: "s_1",
  worked_since: false,
  ...part,
});

const down = (agoMs: number, person: string, part: Partial<BlockFact> = {}) => block(agoMs, { person_id: person, reason: "server_error", ...part });
const usd = (dollars: number) => dollars * 1_000_000;
const day = (back: number, dollars: number, part: Partial<SpendDay> = {}): SpendDay => ({
  person_id: "ada",
  day: addDays(TODAY, -back),
  microusd: usd(dollars),
  api_key_microusd: 0,
  ...part,
});
/** `count` active days before yesterday, at `dollars` each. */
const usual = (count: number, dollars: number) => Array.from({ length: count }, (_, at) => day(at + 2, dollars));
const server = (person: string, outcomes: number, failures: number, name = "linear") => ({ server: name, person_id: person, outcomes, failures });
const harnessSeen = (people: number, lastDay: string) => ({ harnesses: [{ harness: "codex", last_day: lastDay, people }] });
const personSeen = (active: number, lastDay: string) => ({ people: [{ person_id: "ada", last_day: lastDay, active_days: active }] });
const change = (patch: Record<string, unknown>) => mergeFindingSettings(DEFAULT_FINDING_SETTINGS, patch);

describe("login_expired", () => {
  it("finds a sign-in that failed and that nothing has worked after", () => {
    expect(found({ blocks: [block(5 * HOUR, { times: 4 })] })).toEqual([
      {
        detector: "login_expired",
        severity: "high",
        scope_kind: "person",
        scope_id: "ada",
        person_id: "ada",
        harness: "claude",
        evidence: { failed_at: "2026-12-16T07:00:00.000Z", times: 4, session_id: "s_1" },
      },
    ]);
  });

  it("is quiet in the first half hour, once a turn worked, and for any other failure", () => {
    expect(found({ blocks: [block(29 * MINUTE)] })).toEqual([]);
    expect(found({ blocks: [block(30 * MINUTE)] })).toHaveLength(1);
    // Trying again does not start the half hour over.
    expect(found({ blocks: [block(MINUTE, { first_at: new Date(NOW - HOUR).toISOString(), times: 3 })] })).toHaveLength(1);
    expect(found({ blocks: [block(5 * HOUR, { worked_since: true })] })).toEqual([]);
    for (const reason of ["usage_limit", "context_full", "safety_block", "model_unavailable", "unknown"]) {
      expect(found({ blocks: [block(5 * HOUR, { reason })] }), reason).toEqual([]);
    }
  });
});

describe("provider_down", () => {
  it("finds a provider failing for two people at once, as a count", () => {
    const got = found({ blocks: [down(90 * MINUTE, "ada"), down(10 * MINUTE, "bo", { reason: "connection" }), down(5 * MINUTE, "bo", { reason: "capacity" })] });
    expect(got).toEqual([
      {
        detector: "provider_down",
        severity: "high",
        scope_kind: "harness",
        scope_id: "claude",
        person_id: null,
        harness: "claude",
        evidence: { people: 2, since: "2026-12-16T10:30:00.000Z" },
      },
    ]);
    expect(JSON.stringify(got)).not.toMatch(/ada|"bo"/);
  });

  it("is quiet for one person, for failures two harnesses share, for old ones and once someone got through", () => {
    expect(found({ blocks: [down(5 * MINUTE, "ada"), down(5 * MINUTE, "ada", { reason: "capacity" })] })).toEqual([]);
    expect(found({ blocks: [down(5 * MINUTE, "ada"), down(5 * MINUTE, "bo", { harness: "codex" })] })).toEqual([]);
    expect(found({ blocks: [down(5 * MINUTE, "ada"), down(121 * MINUTE, "bo")] })).toEqual([]);
    expect(found({ blocks: [down(5 * MINUTE, "ada"), down(5 * MINUTE, "bo", { worked_since: true })] })).toEqual([]);
    expect(found({ blocks: [down(5 * MINUTE, "ada"), down(5 * MINUTE, "bo")] }, { outage_people: 3 })).toEqual([]);
  });
});

describe("limit_days", () => {
  it("finds a person who hit a limit on three days of the week, counting a day once", () => {
    const days = ["2026-12-15", "2026-12-11", "2026-12-15", "2026-12-14"];
    expect(found({ limits: [{ person_id: "ada", harness: "codex", days }] }, {}, 1)).toEqual([
      expect.objectContaining({ detector: "limit_days", severity: "medium", person_id: "ada", harness: "codex", evidence: { days: 3, last_day: "2026-12-15" } }),
    ]);
  });

  it("is quiet under the threshold", () => {
    const limits = [{ person_id: "ada", harness: "codex", days: ["2026-12-15", "2026-12-15", "2026-12-14"] }];
    expect(found({ limits })).toEqual([]);
    expect(found({ limits }, { limit_days: 2 })).toHaveLength(1);
  });
});

describe("spend_jump", () => {
  it("finds a day over three times the person's usual day, with what makes it up", () => {
    expect(found({ spend: [...usual(7, 10), day(0, 52, { api_key_microusd: usd(12) })] }, {}, 1)).toEqual([
      {
        detector: "spend_jump",
        severity: "medium",
        scope_kind: "person",
        scope_id: "ada",
        person_id: "ada",
        harness: "",
        evidence: { day: TODAY, microusd: usd(52), usual_microusd: usd(10), times: 5.2, api_key_microusd: usd(12), sessions: [] },
      },
    ]);
  });

  it("still finds yesterday's, and takes today's first", () => {
    const yesterday = found({ spend: [...usual(7, 10), day(1, 60), day(0, 5)] });
    expect(yesterday[0]?.evidence).toMatchObject({ day: "2026-12-15", times: 6 });
    const today = found({ spend: [...usual(8, 10), day(1, 60), day(0, 45)] });
    expect(today[0]?.evidence).toMatchObject({ day: TODAY, times: 4.5 });
  });

  it("is quiet at exactly three times, under the floor, with too few days, and for a spike older than yesterday", () => {
    expect(found({ spend: [...usual(7, 10), day(0, 30)] })).toEqual([]);
    expect(found({ spend: [...usual(7, 2), day(0, 19.99)] })).toEqual([]);
    expect(found({ spend: [...usual(6, 10), day(0, 90)] })).toEqual([]);
    expect(found({ spend: [...usual(6, 10), day(4, 0, { microusd: 0 }), day(0, 90)] })).toEqual([]);
    expect(found({ spend: [day(2, 90), ...usual(8, 10).slice(1)] })).toEqual([]);
  });

  it("reads only the 28 days before, and never another person's", () => {
    const old = Array.from({ length: 7 }, (_, at) => day(29 + at, 10));
    expect(found({ spend: [...old, day(0, 90)] })).toEqual([]);
    const other = usual(7, 10).map((row) => ({ ...row, person_id: "bo" }));
    expect(found({ spend: [...other, day(0, 90)] })).toEqual([]);
  });
});

describe("tool_failing", () => {
  it("finds a server half of whose calls fail, for more than one person", () => {
    expect(found({ tools: [server("ada", 6, 4), server("bo", 4, 1)] })).toEqual([
      {
        detector: "tool_failing",
        severity: "medium",
        scope_kind: "tool",
        scope_id: "linear",
        person_id: null,
        harness: "",
        evidence: { calls: 10, failures: 5, people: 2 },
      },
    ]);
  });

  it("is quiet for too few calls, too few failures and one person's trouble", () => {
    expect(found({ tools: [server("ada", 5, 5), server("bo", 4, 4)] })).toEqual([]);
    expect(found({ tools: [server("ada", 10, 5), server("bo", 10, 4)] })).toEqual([]);
    expect(found({ tools: [server("ada", 20, 20), server("bo", 1, 0)] })).toEqual([]);
    expect(found({ tools: [server("ada", 6, 6), server("bo", 6, 6, "github")] })).toEqual([]);
  });
});

describe("silence", () => {
  it("counts full working days only, across a weekend", () => {
    expect(workingDaysBetween("2026-12-15", TODAY)).toBe(0);
    expect(workingDaysBetween("2026-12-14", TODAY)).toBe(1);
    expect(workingDaysBetween("2026-12-11", TODAY)).toBe(2);
    expect(workingDaysBetween("2026-12-11", "2026-12-14")).toBe(0);
    expect(workingDaysBetween("2026-12-09", TODAY)).toBe(4);
  });

  it("finds a harness three people used that went quiet for two working days", () => {
    expect(found(harnessSeen(3, "2026-12-11"), {}, 1)).toEqual([
      expect.objectContaining({ detector: "harness_silent", scope_id: "codex", person_id: null, evidence: { people: 3, last_day: "2026-12-11", days: 2 } }),
    ]);
    expect(found(harnessSeen(3, "2026-12-14"))).toEqual([]);
    expect(found(harnessSeen(2, "2026-12-11"))).toEqual([]);
  });

  it("finds a person active most days who went quiet for five working days", () => {
    expect(found(personSeen(5, "2026-12-08"), {}, 1)).toEqual([
      expect.objectContaining({ detector: "person_silent", severity: "low", person_id: "ada", evidence: { active_days: 5, last_day: "2026-12-08", days: 5 } }),
    ]);
    expect(found(personSeen(5, "2026-12-09"))).toEqual([]);
    expect(found(personSeen(4, "2026-12-01"))).toEqual([]);
  });
});

describe("which rules run", () => {
  const everything: Partial<Facts> = {
    blocks: [block(5 * HOUR), block(5 * MINUTE, { person_id: "bo", reason: "capacity" }), block(5 * MINUTE, { person_id: "cy", reason: "capacity" })],
    limits: [{ person_id: "ada", harness: "codex", days: ["2026-12-15", "2026-12-14", "2026-12-11"] }],
    spend: [...Array.from({ length: 7 }, (_, at) => ({ person_id: "ada", day: addDays(TODAY, -at - 2), microusd: 1_000_000, api_key_microusd: 0 })), { person_id: "ada", day: TODAY, microusd: 90_000_000, api_key_microusd: 0 }],
    tools: [{ server: "linear", person_id: "ada", outcomes: 10, failures: 10 }, { server: "linear", person_id: "bo", outcomes: 10, failures: 10 }],
    harnesses: [{ harness: "codex", last_day: "2026-12-01", people: 9 }],
    people: [{ person_id: "bo", last_day: "2026-12-01", active_days: 9 }],
  };
  const names = (level: 0 | 1 | 2 | 3 | 4, settings: Partial<FindingSettings> = {}) => found(everything, settings, level).map((item) => item.detector);

  it("is none while telemetry is Off, those that need no activity at Usage, and all from Activity", () => {
    expect(names(0)).toEqual([]);
    expect(names(1)).toEqual(["limit_days", "spend_jump", "harness_silent", "person_silent"]);
    for (const level of [2, 3, 4] as const) expect(names(level)).toEqual([...DETECTORS]);
    expect(detectorsAt(0)).toEqual([]);
  });

  it("leaves out a rule turned off", () => {
    expect(names(2, { off: ["spend_jump", "person_silent"] })).toEqual(["login_expired", "provider_down", "limit_days", "tool_failing", "harness_silent"]);
  });
});

describe("settings", () => {
  it("take whole numbers in range and known rules, and name the first bad field", () => {
    expect(change({ spend_times: 5, off: ["person_silent", "login_expired", "person_silent"], alerts: ["provider_down"] })).toEqual({
      settings: { ...DEFAULT_FINDING_SETTINGS, spend_times: 5, off: ["login_expired", "person_silent"], alerts: ["provider_down"] },
    });
    expect(change({})).toEqual({ settings: DEFAULT_FINDING_SETTINGS });
    const bad: [Record<string, unknown>, string][] = [
      [{ limit_days: 8 }, "limit_days"],
      [{ limit_days: 0 }, "limit_days"],
      [{ spend_times: 2.5 }, "spend_times"],
      [{ spend_times: "3" }, "spend_times"],
      [{ tool_fail_percent: 101 }, "tool_fail_percent"],
      [{ person_silent_days: 21 }, "person_silent_days"],
      [{ off: "login_expired" }, "off"],
      [{ alerts: ["stuck_loop"] }, "alerts"],
      [{ alerts: null }, "alerts"],
    ];
    for (const [patch, field] of bad) expect(change(patch), JSON.stringify(patch)).toMatchObject({ field });
  });
});

describe("the words", () => {
  const spend = found({ spend: [...Array.from({ length: 7 }, (_, at) => ({ person_id: "ada", day: addDays(TODAY, -at - 2), microusd: 10_000_000, api_key_microusd: 0 })), { person_id: "ada", day: TODAY, microusd: 52_000_000, api_key_microusd: 12_000_000 }] })[0];
  const login = found({ blocks: [block(5 * HOUR, { times: 4 })] })[0];

  it("name the person to an admin and say you to the person", () => {
    if (!login || !spend) throw new Error("nothing found");
    expect(describeFinding(login, { name: "Ada" }, NOW)).toEqual({
      title: "Ada's Claude sign-in stopped working",
      detail: "4 turns failed on sign-in, the last 5 hours ago, and nothing has worked since.",
      fix: "Ask them to sign in to Claude again in Bridge, under Settings, Coding agents.",
    });
    expect(describeFinding(login, "self", NOW).title).toBe("Your Claude sign-in stopped working");
    expect(describeFinding(spend, { name: "Ada" }, NOW)).toEqual({
      title: "Ada used 5.2 times their usual day",
      detail: "$52.00 at list price on 16 Dec, against a usual $10.00. $12.00 of it was charged to API keys.",
      fix: "Open the sessions that used the most and check the work was worth it.",
    });
    expect(describeFinding(spend, "self", NOW).title).toBe("You used 5.2 times your usual day");
  });

  it("leave out a multiple past a hundred and a charge under a cent, and name a status page only where there is one", () => {
    if (spend?.detector !== "spend_jump") throw new Error("nothing found");
    expect(describeFinding({ ...spend, evidence: { ...spend.evidence, times: 12_118.9 } }, { name: "Ada" }, NOW).title).toBe("Ada used over 100 times their usual day");
    const charged = (microusd: number) => describeFinding({ ...spend, evidence: { ...spend.evidence, api_key_microusd: microusd } }, { name: "Ada" }, NOW).detail.split(". ").at(-1);
    expect([0, 900, 5_000].map(charged)).toEqual(["None of it was charged to an API key.", "Almost none of it was charged to an API key.", "$0.01 of it was charged to API keys."]);
    const outage = (harness: string) =>
      describeFinding({ detector: "provider_down", harness, scope_id: harness, evidence: { people: 2, since: new Date(NOW - HOUR).toISOString() } }, { name: "" }, NOW).fix;
    expect(outage("codex")).toBe("Check Codex's status page. Work can move to another agent until it is back.");
    expect(outage("opencode")).toBe("Check that the provider behind OpenCode is up. Work can move to another agent until it is back.");
  });

  it("never call list price billed, and every rule has words for both readers", () => {
    const all = [
      ...found({
        blocks: [block(5 * HOUR), block(5 * MINUTE, { person_id: "bo", reason: "capacity" }), block(5 * MINUTE, { person_id: "cy", reason: "capacity" })],
        limits: [{ person_id: "ada", harness: "codex", days: ["2026-12-15", "2026-12-14", "2026-12-11"] }],
        tools: [{ server: "linear", person_id: "ada", outcomes: 10, failures: 10 }, { server: "linear", person_id: "bo", outcomes: 10, failures: 10 }],
        harnesses: [{ harness: "codex", last_day: "2026-12-01", people: 9 }],
        people: [{ person_id: "bo", last_day: "2026-12-01", active_days: 9 }],
      }),
      ...(spend ? [spend] : []),
    ];
    expect(new Set(all.map((item) => item.detector)).size).toBe(DETECTORS.length);
    for (const item of all) {
      for (const reader of [{ name: "Ada" }, "self"] as const) {
        const text = describeFinding(item, reader, NOW);
        for (const part of Object.values(text)) {
          expect(part, item.detector).not.toMatch(/billed|undefined|NaN|null|—/);
          expect(part.length, item.detector).toBeGreaterThan(10);
        }
        if (reader === "self" && item.person_id !== null) expect(`${text.title} ${text.detail} ${text.fix}`, item.detector).not.toMatch(/\b(they|their|them)\b/i);
      }
    }
  });

  it("say how long ago in the largest whole unit", () => {
    expect([30_000, 59 * MINUTE, HOUR, 47 * HOUR, 48 * HOUR].map((ms) => ago(NOW - ms, NOW))).toEqual(["1 minute", "59 minutes", "1 hour", "47 hours", "2 days"]);
  });
});
