// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { CloudRecord } from "../api";
import { apiFor, cleanup, click, FakeCloud, MEMBER, noReload, ORG, refusal, render } from "../test/harness";
import { RulesScreen } from "./RulesScreen";

const rule = (id: string, extra: Partial<CloudRecord> = {}, payload: object = {}): CloudRecord => ({
  collection: "taste_rule",
  id,
  rev: 1,
  seq: 1,
  deleted: false,
  locked: false,
  payload: { kind: "prefer", body: `Rule ${id}`, status: "active", ...payload },
  ...extra,
});

afterEach(cleanup);

describe("rules", () => {
  it("lists the organization's live rules from every page, and locks and unlocks with one request each", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/owners/own_org1/records", (sent) =>
        sent.url.includes("after=0")
          ? { records: [rule("r1"), rule("r_gone", { deleted: true, payload: null })], next_after: 2, has_more: true }
          : {
              records: [
                rule("r2", { locked: true }),
                rule("r_deleted", {}, { status: "deleted" }),
                { ...rule("s1"), collection: "settings" },
              ],
              next_after: 5,
              has_more: false,
            },
      )
      .on("POST /v1/owners/own_org1/records/taste_rule/r1/lock", { record: rule("r1", { locked: true, rev: 2 }) })
      .on("POST /v1/owners/own_org1/records/taste_rule/r2/unlock", refusal(403, "role_required"));
    const host = await render(<RulesScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const rows = [...host.querySelectorAll("li")];
    expect(rows.map((li) => li.querySelector("p")?.textContent)).toEqual(["Rule r1", "Rule r2"]);
    expect(fake.sent.map((sent) => sent.url)).toEqual([
      "https://api.test/v1/owners/own_org1/records?after=0&limit=500",
      "https://api.test/v1/owners/own_org1/records?after=2&limit=500",
    ]);
    await click(rows[0]!.querySelector("button")!);
    expect(rows[0]!.textContent).toContain("Locked");
    expect(rows[0]!.querySelector("button")?.textContent).toBe("Unlock");
    await click(rows[1]!.querySelector("button")!);
    expect(rows[1]!.querySelector('[role="alert"]')?.textContent).toBe("Your role in this organization does not allow that.");
    expect(fake.writes().map((sent) => sent.path)).toEqual([
      "/v1/owners/own_org1/records/taste_rule/r1/lock",
      "/v1/owners/own_org1/records/taste_rule/r2/unlock",
    ]);
  });

  it("shows a member the rules and which are locked, with no lock to press", async () => {
    const fake = new FakeCloud().on("GET /v1/owners/own_org1/records", { records: [rule("r1", { locked: true })], next_after: 1, has_more: false });
    const host = await render(<RulesScreen api={apiFor(fake)} org={MEMBER} selfId="p_self" reload={noReload} />);
    expect(host.querySelector("li")?.textContent).toBe("PreferLockedRule r1");
    expect(host.querySelector("button")).toBeNull();
  });
});
