// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { NO_FACTORY_RULES, type Policy } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, ORG, render, settle, type } from "../test/harness";
import { factoryProblems, factorySentences } from "./FactoryPolicy";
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
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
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
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    await click(byText("Remove records the policy forbids"));
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Remove records"));
    expect(fake.count("POST /v1/organizations/org_1/policy/remove_records")).toBe(1);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Removed 2 taste rules.");
  });

  it("words every Factory rule change and refuses values Bridge Cloud would refuse", () => {
    expect(
      factorySentences({
        max_tier: "l2",
        ci_required: true,
        cross_family_verification: false,
        allow_consumer_subscriptions: false,
        max_budget_usd_cents: 50_000,
        max_parallel_tasks: 4,
        allowed_providers: ["anthropic", "openai"],
      }),
    ).toEqual([
      "Factory runs may not go above L2. A run asking for more is refused before it starts.",
      "Every Factory task needs passing CI.",
      "A verifier may come from the builder's own model family unless a team or repository asks for it.",
      "Factory runs may not use consumer subscriptions, and runners that declare one are refused.",
      "No Factory run may budget more than $500.",
      "At most 4 tasks of a Factory run work at once.",
      "Factory runs may only use models from Anthropic and OpenAI.",
    ]);
    expect(factorySentences({ max_tier: null, allowed_providers: null, allow_consumer_subscriptions: null })).toEqual([
      "Factory runs may use any autonomy tier their teams allow.",
      "No organization rule on consumer subscriptions for runs. Runners that declare one are still refused.",
      "Factory runs may use models from any provider.",
    ]);
    expect(factoryProblems(NO_FACTORY_RULES)).toEqual([]);
    expect(factoryProblems({ ...NO_FACTORY_RULES, max_parallel_tasks: 65, max_budget_usd_cents: Number.NaN, allowed_providers: [] })).toHaveLength(3);
  });

  it("sets locked Factory rules and sends only the rules that changed", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/policy", { policy: { ...OPEN, factory: NO_FACTORY_RULES } })
      .on("PATCH /v1/organizations/org_1/policy", (sent) => {
        const body = sent.body as { factory: object };
        return { policy: { ...OPEN, factory: { ...NO_FACTORY_RULES, ...body.factory } } };
      });
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    expect(document.querySelector("#factory-policy-title")?.textContent).toBe("Bridge Factory");
    await choose("Tier ceiling", "L2, a person approves merges");
    await click(document.querySelector<HTMLElement>('[aria-label="CI required"]')!);
    await choose("Model providers", "Only the providers chosen");
    const google = [...document.querySelectorAll('[aria-label="Providers runs may use"] label')].find((label) => label.textContent === "Google");
    await click(google!.querySelector<HTMLElement>("button, [role=checkbox]")!);
    const parallel = document.querySelector<HTMLInputElement>('[aria-label="Parallel tasks"]')!;
    await type(parallel, "99");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(document.querySelector('[aria-label="Fix before saving"]')?.textContent).toContain("Parallel tasks is a whole number from 1 to 64.");
    await type(parallel, "8");
    await settle();
    await click(byText("Review changes"));
    const items = [...document.querySelectorAll('[aria-label="What changes"] li')].map((li) => li.textContent);
    expect(items).toEqual([
      "Factory runs may not go above L2. A run asking for more is refused before it starts.",
      "Every Factory task needs passing CI.",
      "At most 8 tasks of a Factory run work at once.",
      "Factory runs may only use models from Anthropic, DeepSeek, Mistral, OpenAI and xAI.",
    ]);
    await click(inDialog("Save policy"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([
      { factory: { max_tier: "l2", ci_required: true, max_parallel_tasks: 8, allowed_providers: ["anthropic", "deepseek", "mistral", "openai", "xai"] } },
    ]);
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
  });

  it("leaves the Factory section out for a Bridge Cloud without Factory rules", async () => {
    const fake = new FakeCloud().on("GET /v1/organizations/org_1/policy", { policy: OPEN });
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    expect(document.querySelector("#factory-policy-title")).toBeNull();
  });
});
