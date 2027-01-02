import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIONS, can, isBlocked, LEVEL_KEYS, LEVELS, OPEN_POLICY, type Action, type Answer, type CloudRules, type Level, type Membership, type Standing } from "../../../shared/cloud-projects/rights";
import { forgetMemberships, KEEP_MS } from "../src/access";
import type { Env } from "../src/env";
import { World } from "./world";

const SOURCES = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const TEAM = "own_team";
const person = (role: Standing["role"], ...teams: Standing["teams"]): Standing => ({ person: "ben", role, teams });
const inTeam = (admin: boolean, id = TEAM, parent: string | null = null) => ({ id, parent, admin });
const open = (more: Partial<CloudRules> = {}): CloudRules => ({ ...OPEN_POLICY, teams: {}, ...more });
const every = (level: Level) => Object.fromEntries(LEVEL_KEYS.map(key => [key, level]));

type ByLevel = Record<Level, Answer>;
const always = (answer: Answer): ByLevel => ({ everyone: answer, ask: answer, admins: answer });
const AS_CHOSEN: ByLevel = { everyone: "yes", ask: "ask", admins: "no" };

/** What someone who is no admin gets by the strictest choice that applies, and what they get for what they made themselves. */
const MEMBER: Record<Action, { others: ByLevel; own: ByLevel }> = {
  use: { others: always("yes"), own: always("yes") },
  setup: { others: AS_CHOSEN, own: AS_CHOSEN },
  add_key: { others: AS_CHOSEN, own: AS_CHOSEN },
  replace_key: { others: { everyone: "ask", ask: "ask", admins: "no" }, own: AS_CHOSEN },
  remove_key: { others: { everyone: "ask", ask: "ask", admins: "no" }, own: always("yes") },
  allow_site: { others: AS_CHOSEN, own: AS_CHOSEN },
  make_group: { others: AS_CHOSEN, own: AS_CHOSEN },
  larger_computer: { others: AS_CHOSEN, own: AS_CHOSEN },
  personal_key: { others: always("yes"), own: always("yes") },
  lock: { others: always("no"), own: always("no") },
  remove: { others: always("ask"), own: always("yes") },
};

describe("who may do what", () => {
  it("has a row for every action", () => {
    expect(Object.keys(MEMBER).toSorted()).toEqual([...ACTIONS].toSorted());
  });

  it("answers every combination of role, action, choice, team and maker", () => {
    let asked = 0;
    for (const action of ACTIONS) for (const company of LEVELS) for (const own of [undefined, ...LEVELS]) for (const team of [null, TEAM]) for (const madeBy of ["ana", "ben"]) {
      const rules = open({ ...every(company), teams: own ? { [TEAM]: every(own) } : {} });
      const stricter = team && own && LEVELS.indexOf(own) > LEVELS.indexOf(company) ? own : company;
      const member = MEMBER[action][madeBy === "ben" ? "own" : "others"][stricter];
      const outside = madeBy === "ben" && (action === "remove" || action === "remove_key") ? "yes" : "no";
      const people: [string, Standing | null, Answer][] = [
        ["organization owner", person("org_owner"), "yes"],
        ["organization admin", person("org_admin"), "yes"],
        ["the team's admin", person("member", inTeam(true)), team ? "yes" : member],
        ["a member of the team", person("member", inTeam(false)), member],
        ["an admin of another team", person("member", inTeam(true, "own_other")), team ? outside : member],
        ["a member in no team", person("member"), team ? outside : member],
        ["nobody of this organization", null, "no"],
      ];
      for (const [who, standing, expected] of people) {
        expect(can(standing, action, { team, madeBy }, rules), `${who}: ${action}, company ${company}, team ${own}, in a team ${team !== null}, made by ${madeBy}`).toBe(expected);
        asked += 1;
      }
    }
    expect(asked).toBe(ACTIONS.length * 3 * 4 * 2 * 2 * 7);
  });

  it("lets a plain member do everything but an admin's work while nobody chose anything", () => {
    const answers = Object.fromEntries(ACTIONS.map(action => [action, can(person("member"), action, {}, open())]));
    expect(answers).toEqual({ use: "yes", setup: "yes", add_key: "yes", replace_key: "ask", remove_key: "ask", allow_site: "yes", make_group: "yes", larger_computer: "yes", personal_key: "yes", lock: "no", remove: "ask" });
  });

  it("keeps cloud to the chosen teams, the teams inside them and admins", () => {
    const rules = open({ cloud_use: "teams", cloud_use_teams: [TEAM] });
    for (const action of ["use", "setup", "add_key", "replace_key", "allow_site", "make_group", "larger_computer", "personal_key"] as const) {
      const own = { madeBy: "ben" };
      expect(can(person("member"), action, own, rules), action).toBe("no");
      expect(can(person("member", inTeam(false)), action, own, rules), action).toBe("yes");
      expect(can(person("member", inTeam(false, "own_inside", TEAM)), action, own, rules), action).toBe("yes");
      expect(can(person("org_admin"), action, {}, rules), action).toBe("yes");
      expect(can(person("org_owner", inTeam(true)), action, {}, open({ cloud_use: "nobody" })), action).toBe("no");
    }
    expect(can(person("org_admin"), "remove", {}, open({ cloud_use: "nobody" }))).toBe("yes");
  });

  it("holds a team's stricter choice for the teams inside it", () => {
    const inside = person("member", inTeam(false, "own_inside", TEAM));
    const rules = open({ teams: { [TEAM]: { cloud_setup: "admins" }, own_inside: { cloud_setup: "ask" } } });
    expect(can(inside, "setup", { team: "own_inside" }, rules)).toBe("no");
    expect(can(inside, "setup", {}, rules)).toBe("yes");
  });

  it("treats a level it does not know as the strictest", () => {
    const unknown = "two_admins" as Level;
    expect(can(person("member"), "setup", {}, open({ cloud_setup: unknown }))).toBe("no");
    expect(can(person("member", inTeam(false)), "setup", { team: TEAM }, open({ teams: { [TEAM]: { cloud_setup: unknown } } }))).toBe("no");
  });

  it("leaves a locked setup to admins, and personal keys and blocked websites to nobody", () => {
    expect(can(person("member"), "setup", { locked: true, madeBy: "ben" }, open())).toBe("no");
    expect(can(person("org_admin"), "setup", { locked: true }, open())).toBe("yes");
    expect(can(person("org_owner"), "personal_key", {}, open({ cloud_personal_keys: "off" }))).toBe("no");
    const rules = open({ cloud_blocked_sites: ["example.com"] });
    expect(can(person("org_owner"), "allow_site", { site: "api.example.com" }, rules)).toBe("no");
    expect(can(person("member"), "allow_site", { site: "api.example.org" }, rules)).toBe("yes");
  });

  it("blocks a website with everything below it, and a wildcard that would open it", () => {
    for (const site of ["example.com", "a.b.example.com", "*.example.com", "*.a.example.com"]) expect(isBlocked(["example.com"], site), site).toBe(true);
    expect(isBlocked(["files.example.com"], "*.example.com")).toBe(true);
    for (const site of ["files.example.com.org", "badexample.com", "example.org"]) expect(isBlocked(["example.com"], site), site).toBe(false);
    expect(isBlocked(["files.example.com"], "example.com")).toBe(false);
    expect(isBlocked(["*"], "anything.dev")).toBe(true);
  });

  it("is decided in one place: no role is named in this Worker", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(15);
    for (const [file, text] of Object.entries(SOURCES)) expect(text, file).not.toMatch(/\b(org_owner|org_admin|team_admin)\b/);
  });
});

describe("asking who a person is", () => {
  const ORG = `org_${"a".repeat(32)}`;
  const target = env as unknown as Env;
  const member: Membership = { standing: { person: "user_owner", role: "member", teams: [] }, rules: open({ cloud_sites: "ask" }) };
  let world: World;
  let asked: string[][];
  let answer: () => Promise<Membership | null>;
  const rights = (org = ORG, who = "user_owner") => world.call("GET", `/v1/rights/${org}`, undefined, who);

  beforeEach(async () => {
    forgetMemberships();
    world = await new World().install();
    asked = [];
    answer = async () => member;
    target.CLOUD = {
      membership: (...who) => {
        asked.push(who);
        return answer();
      },
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete target.CLOUD;
  });

  it("tells a member what they may do, and asks once a minute", async () => {
    for (let time = 0; time < 3; time += 1) {
      expect(await rights()).toMatchObject({ status: 200, body: { rights: { use: "yes", setup: "yes", allow_site: "ask", lock: "no" } } });
    }
    expect(asked).toEqual([["user_owner", ORG]]);
    await rights(ORG, "user_other");
    expect(asked).toHaveLength(2);
  });

  it("gives someone who was removed nothing after a minute", async () => {
    expect((await rights()).status).toBe(200);
    answer = async () => null;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + KEEP_MS);
    expect((await rights()).status).toBe(404);
  });

  it("lets nobody in on an old or missing answer when the directory does not reply", async () => {
    expect((await rights()).status).toBe(200);
    answer = () => Promise.reject(new Error("down"));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + KEEP_MS);
    expect(await rights()).toMatchObject({ status: 503, body: { error: "try_again" } });
    delete target.CLOUD;
    expect(await rights()).toMatchObject({ status: 503, body: { error: "try_again" } });
    target.CLOUD = { membership: async () => member };
    expect((await rights()).status).toBe(200);
  });

  it("asks nothing for something that is no organization", async () => {
    expect((await rights("org_nope")).status).toBe(404);
    expect(asked).toEqual([]);
  });
});
