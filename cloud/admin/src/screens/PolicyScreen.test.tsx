// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Policy } from "../api";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, noReload, ORG, render } from "../test/harness";
import { changeSentences, PolicyScreen, policyChanges } from "./PolicyScreen";

const OPEN: Policy = {
  version: 1,
  collections_allowed: null,
  about_me_memory: "allowed",
  personal_sync: "allowed",
  share_needs_team_admin: false,
};

afterEach(cleanup);

describe("policy", () => {
  it("names only the keys that changed, each in words", () => {
    expect(policyChanges(OPEN, OPEN)).toEqual({});
    const patch = policyChanges(OPEN, { ...OPEN, collections_allowed: ["settings", "taste_rule"], personal_sync: "off" });
    expect(patch).toEqual({ collections_allowed: ["settings", "taste_rule"], personal_sync: "off" });
    expect(changeSentences(patch)).toEqual([
      "Only Settings and Taste rules may sync into the organization, its teams and the people it manages. Anything else is refused from now on.",
      "People the organization manages stop syncing their own data. Team and organization rules still reach them.",
    ]);
    expect(changeSentences({ collections_allowed: null, share_needs_team_admin: true })).toEqual([
      "Every kind of data may sync into the organization again.",
      "Sharing into a team needs its team admin, for teams without their own setting.",
    ]);
  });

  it("confirms what changes for members, then sends one PATCH with only those keys", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/policy", { policy: OPEN })
      .on("PATCH /v1/organizations/org_1/policy", (sent) => ({ policy: { ...OPEN, ...(sent.body as object) } }));
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(byText<HTMLButtonElement>("Remove records the policy forbids").disabled).toBe(false);
    await click(document.querySelector<HTMLElement>('[aria-label="People the organization manages may sync their own data"]')!);
    // Removal acts on the saved policy, so it waits until the edit is saved or discarded.
    expect(byText<HTMLButtonElement>("Remove records the policy forbids").disabled).toBe(true);
    expect(document.querySelector("#policy-unsaved")?.textContent).toBe("Save or discard your changes before removing records.");
    await click(byText("Review changes"));
    const items = [...document.querySelectorAll('[aria-label="What changes"] li')].map((li) => li.textContent);
    expect(items).toEqual([
      "People the organization manages stop syncing their own data. Team and organization rules still reach them.",
    ]);
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Save policy"));
    expect(fake.writes().map((sent) => [sent.method, sent.body])).toEqual([["PATCH", { personal_sync: "off" }]]);
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(byText<HTMLButtonElement>("Remove records the policy forbids").disabled).toBe(false);
  });

  it("removes what the policy forbids after a confirm, and says what went", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/policy", { policy: { ...OPEN, collections_allowed: ["settings"] } })
      .on("POST /v1/organizations/org_1/policy/remove_records", { removed: { taste_rule: 2, memory: 0 } });
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(byText("Remove records the policy forbids"));
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Remove records"));
    expect(fake.count("POST /v1/organizations/org_1/policy/remove_records")).toBe(1);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Removed 2 taste rules.");
  });
});
