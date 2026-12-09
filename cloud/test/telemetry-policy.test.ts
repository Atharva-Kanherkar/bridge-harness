/**
 * TD1: the capture policy for agent telemetry. The pure rules first (stored
 * values, PATCH validation, repository globs, the effective level), then the
 * routes against local D1.
 */
import { describe, expect, it } from "vitest";
import { HttpError } from "../src/http";
import { effectiveTelemetry, publicPolicy, repositoryMatches, telemetryPart } from "../src/policy";
import { parsePolicyPatch, parseUpdateTeamInput } from "../src/validate";

const DEFAULTS = {
  telemetry_level: 0,
  telemetry_scope: { repositories: null },
  telemetry_member_visibility: "own",
  telemetry_content_readers: "org_admins",
  telemetry_retention_days: 180,
};

function detailOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) return error.detail ?? "";
    throw error;
  }
  throw new Error("accepted");
}

const refused = (body: unknown) => detailOf(() => parsePolicyPatch(body));

describe("stored telemetry policy", () => {
  it("reads every default from an empty policy", () => {
    expect(telemetryPart(publicPolicy({}))).toEqual(DEFAULTS);
  });

  it("reads damaged values as the default, and a damaged scope as no repository", () => {
    const read = publicPolicy({
      telemetry_level: 7,
      telemetry_scope: { repositories: ["NOT A GLOB"] },
      telemetry_member_visibility: "everyone",
      telemetry_content_readers: "anyone",
      telemetry_retention_days: 5,
    });
    expect(telemetryPart(read)).toEqual({ ...DEFAULTS, telemetry_scope: { repositories: [] } });
    expect(publicPolicy({ telemetry_level: "3" }).telemetry_level).toBe(0);
    expect(publicPolicy({ telemetry_level: 2.5 }).telemetry_level).toBe(0);
    expect(publicPolicy({ telemetry_scope: "acme/*" }).telemetry_scope).toEqual({ repositories: [] });
    expect(publicPolicy({ telemetry_scope: { repositories: null } }).telemetry_scope).toEqual({ repositories: null });
    expect(publicPolicy({ telemetry_retention_days: 365 }).telemetry_retention_days).toBe(365);
  });
});

describe("PATCH validation", () => {
  it("takes every valid value of every telemetry key", () => {
    for (const level of [0, 1, 2, 3, 4]) expect(parsePolicyPatch({ telemetry_level: level })).toEqual({ telemetry_level: level });
    for (const value of ["own", "team_totals", "org_totals"]) {
      expect(parsePolicyPatch({ telemetry_member_visibility: value })).toEqual({ telemetry_member_visibility: value });
    }
    for (const value of ["org_admins", "org_and_team_admins"]) {
      expect(parsePolicyPatch({ telemetry_content_readers: value })).toEqual({ telemetry_content_readers: value });
    }
    for (const days of [30, 180, 730]) {
      expect(parsePolicyPatch({ telemetry_retention_days: days })).toEqual({ telemetry_retention_days: days });
    }
    expect(parsePolicyPatch({ telemetry_scope: { repositories: null } })).toEqual({ telemetry_scope: { repositories: null } });
    expect(parsePolicyPatch({ telemetry_scope: { repositories: [] } })).toEqual({ telemetry_scope: { repositories: [] } });
  });

  it("lowercases repository globs and drops duplicates, keeping order", () => {
    expect(
      parsePolicyPatch({ telemetry_scope: { repositories: ["Acme/*", " acme-labs/API ", "acme/*", "*/infra"] } }),
    ).toEqual({ telemetry_scope: { repositories: ["acme/*", "acme-labs/api", "*/infra"] } });
  });

  it("refuses a bad level, retention, visibility or reader", () => {
    for (const level of [5, -1, 1.5, "1", null, true]) {
      expect(refused({ telemetry_level: level })).toBe("body.telemetry_level: 0, 1, 2, 3 or 4");
    }
    for (const days of [29, 731, 100.5, "180", null]) {
      expect(refused({ telemetry_retention_days: days })).toBe(
        "body.telemetry_retention_days: a whole number of days from 30 to 730",
      );
    }
    expect(refused({ telemetry_member_visibility: "everyone" })).toBe(
      "body.telemetry_member_visibility: own, team_totals or org_totals",
    );
    expect(refused({ telemetry_content_readers: "team_admins" })).toBe(
      "body.telemetry_content_readers: org_admins or org_and_team_admins",
    );
  });

  it("refuses a malformed scope", () => {
    expect(refused({ telemetry_scope: "acme/*" })).toBe("body.telemetry_scope: expected an object");
    expect(refused({ telemetry_scope: {} })).toBe("body.telemetry_scope: missing repositories");
    expect(refused({ telemetry_scope: { repositories: null, extra: 1 } })).toMatch(/^body.telemetry_scope: unknown field/);
    expect(refused({ telemetry_scope: { repositories: "acme/*" } })).toBe(
      "body.telemetry_scope.repositories: expected a list or null",
    );
    const bad = "an owner/name pattern such as acme/* or acme/api";
    for (const glob of ["acme", "acme/api/x", "acme/**", "/api", "acme/", "acme/a b", "acme/a?b", `acme/${"a".repeat(101)}`]) {
      expect(refused({ telemetry_scope: { repositories: [glob] } })).toBe(`body.telemetry_scope.repositories[0]: ${bad}`);
    }
    expect(refused({ telemetry_scope: { repositories: [7] } })).toBe("body.telemetry_scope.repositories[0]: expected a string");
    const many = Array.from({ length: 51 }, (_, index) => `acme/repo-${index}`);
    expect(refused({ telemetry_scope: { repositories: many } })).toBe(
      "body.telemetry_scope.repositories: at most 50 repositories",
    );
    expect(parsePolicyPatch({ telemetry_scope: { repositories: many.slice(0, 50) } }).telemetry_scope?.repositories).toHaveLength(50);
  });

  it("takes a team ceiling of 0 to 4, or null to follow the organization", () => {
    expect(parseUpdateTeamInput({ telemetry_level: 1 })).toEqual({ telemetry_level: 1 });
    expect(parseUpdateTeamInput({ telemetry_level: null })).toEqual({ telemetry_level: null });
    expect(detailOf(() => parseUpdateTeamInput({ telemetry_level: 9 }))).toBe("body.telemetry_level: 0, 1, 2, 3 or 4");
  });
});

describe("repository globs", () => {
  it("match owner/name, one side at a time, ignoring case", () => {
    expect(repositoryMatches(["acme/*"], "Acme/API")).toBe(true);
    expect(repositoryMatches(["acme/*"], "acme-labs/api")).toBe(false);
    expect(repositoryMatches(["acme/*"], "acme/api/extra")).toBe(false);
    expect(repositoryMatches(["*/api"], "anyone/api")).toBe(true);
    expect(repositoryMatches(["*/api"], "anyone/api-v2")).toBe(false);
    expect(repositoryMatches(["acme/api-*"], "acme/api-v2")).toBe(true);
    expect(repositoryMatches(["acme/a.b"], "acme/aXb")).toBe(false);
    expect(repositoryMatches(["acme/a.b"], "acme/a.b")).toBe(true);
    expect(repositoryMatches(["other/*", "acme/web"], "acme/web")).toBe(true);
  });

  it("treat null as every repository, [] as none, and a missing repository as outside any list", () => {
    expect(repositoryMatches(null, "acme/api")).toBe(true);
    expect(repositoryMatches(null, undefined)).toBe(true);
    expect(repositoryMatches([], "acme/api")).toBe(false);
    expect(repositoryMatches(["*/*"], undefined)).toBe(false);
    expect(repositoryMatches(["*/*"], "no-slash")).toBe(false);
  });
});

describe("effective telemetry", () => {
  const org3 = { telemetry_level: 3, team_telemetry_level: { team_a: 1, team_p: 2, team_high: 4 } };

  it("is off by default and for anyone the organization does not manage", () => {
    expect(effectiveTelemetry({}, [], true)).toEqual({ level: 0, repositories: null });
    expect(effectiveTelemetry(org3, [], false).level).toBe(0);
  });

  it("is the lowest of the organization and every team ceiling", () => {
    // Only in a team capped at 1.
    expect(effectiveTelemetry(org3, ["team_a"], true).level).toBe(1);
    // In the capped team and a team that follows the organization.
    expect(effectiveTelemetry(org3, ["team_a", "team_b"], true).level).toBe(1);
    // A sub-team of a parent capped at 2: callers pass the parent too.
    expect(effectiveTelemetry(org3, ["team_s", "team_p"], true).level).toBe(2);
    // A ceiling above the organization raises nothing.
    expect(effectiveTelemetry(org3, ["team_high"], true).level).toBe(3);
    expect(effectiveTelemetry(org3, ["team_b"], true).level).toBe(3);
  });

  it("carries the organization's scope", () => {
    const scoped = { telemetry_level: 2, telemetry_scope: { repositories: ["acme/*"] } };
    expect(effectiveTelemetry(scoped, [], true)).toEqual({ level: 2, repositories: ["acme/*"] });
  });
});
