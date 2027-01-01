// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Policy } from "../api";
import type { OrgView } from "../Console";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, MEMBER, noReload, ORG, render, type } from "../test/harness";
import { TELEMETRY_LEVELS } from "../telemetry";
import { changeSentences, pageRetentionShorter, PolicyScreen, policyChanges } from "./PolicyScreen";
import { EXPORT_MAX_DAYS, exportRangeProblem, exportTooLarge } from "./TelemetryData";

const OPEN: Policy = {
  version: 1,
  collections_allowed: null,
  about_me_memory: "allowed",
  personal_sync: "allowed",
  share_needs_team_admin: false,
  telemetry_level: 0,
  telemetry_scope: { repositories: null },
  telemetry_member_visibility: "own",
  telemetry_content_readers: "org_admins",
  telemetry_retention_days: 180,
  telemetry_self_delete: false,
  artifacts: "on",
  artifact_audiences: ["people", "team", "organization"],
  artifact_people_outside_org: false,
  artifact_agent_publish: "ask",
  artifact_agent_comments: "off",
  artifact_retention_days_private: null,
  artifact_retention_days_shared: null,
};

function cloudWith(policy: Policy) {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/policy", { policy })
    .on("PATCH /v1/organizations/org_1/policy", (sent) => ({ policy: { ...policy, ...(sent.body as object) } }));
}

const radio = (name: string) => document.querySelector<HTMLElement>(`[role="radio"][aria-label="${name}"]`)!;
const saveButton = () => inDialog("Save policy");
const audience = (label: string) =>
  [...document.querySelectorAll('[aria-label="Who pages may be shared with"] label')]
    .find((el) => el.textContent === label)
    ?.querySelector<HTMLElement>('[role="checkbox"], button, input') as HTMLElement;

async function typeArea(area: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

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

describe("agent telemetry", () => {
  it("lists every level with exactly what it adds, starting at Off", async () => {
    await render(<PolicyScreen api={apiFor(cloudWith(OPEN))} org={ORG} selfId="p_self" reload={noReload} />);
    const group = document.querySelector('[aria-labelledby="telemetry-level-title"]')!;
    for (const item of TELEMETRY_LEVELS) {
      expect(group.textContent).toContain(item.name);
      expect(group.textContent).toContain(item.adds);
    }
    expect(TELEMETRY_LEVELS.map((item) => item.adds)).toEqual([
      "Nothing leaves members' Macs.",
      "Sessions, turns, tokens, cost, models, harness, plan limit readings, active minutes, repository name.",
      "Tool, MCP server, skill and subagent names with outcome and duration, approvals, linked PRs, why a turn failed.",
      "The text of the person's own prompts, secrets stripped on the Mac.",
      "Agent replies and tool input and output, secrets stripped, size capped.",
    ]);
    expect(radio("Off").getAttribute("aria-checked")).toBe("true");
  });

  it("marks every level the chosen one includes, and follows the draft", async () => {
    await render(<PolicyScreen api={apiFor(cloudWith({ ...OPEN, telemetry_level: 3 }))} org={ORG} selfId="p_self" reload={noReload} />);
    const marks = () =>
      TELEMETRY_LEVELS.filter((item) => {
        const radioEl = radio(item.name);
        const id = radioEl.getAttribute("aria-describedby");
        return id !== null && document.getElementById(id)?.textContent?.includes("Included with");
      }).map((item) => [item.name, document.getElementById(radio(item.name).getAttribute("aria-describedby") ?? "")?.textContent]);
    expect(marks()).toEqual([
      ["Usage", "Included with Prompts"],
      ["Activity", "Included with Prompts"],
    ]);
    await click(radio("Transcripts"));
    expect(marks()).toEqual([
      ["Usage", "Included with Transcripts"],
      ["Activity", "Included with Transcripts"],
      ["Prompts", "Included with Transcripts"],
    ]);
    await click(radio("Usage"));
    expect(marks()).toEqual([]);
    await click(radio("Off"));
    expect(marks()).toEqual([]);
    expect(document.body.textContent).not.toContain("Included with");
  });

  it("raises to Usage with no typing, and sends only the level", async () => {
    const fake = cloudWith(OPEN);
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(radio("Usage"));
    await click(byText("Review changes"));
    expect(document.querySelector("#telemetry-confirm")).toBeNull();
    expect(saveButton().disabled).toBe(false);
    await click(saveButton());
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ telemetry_level: 1 }]);
  });

  it("asks for the level's name before raising to Prompts or Transcripts", async () => {
    for (const [name, word] of [
      ["Prompts", "prompts"],
      ["Transcripts", "transcripts"],
    ] as const) {
      const fake = cloudWith({ ...OPEN, telemetry_level: 1 });
      await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
      await click(radio(name));
      await click(byText("Review changes"));
      const input = document.querySelector<HTMLInputElement>("#telemetry-confirm")!;
      expect(document.querySelector('label[for="telemetry-confirm"]')?.textContent).toContain(`Type ${word} to confirm.`);
      expect(saveButton().disabled).toBe(true);
      await type(input, word.slice(0, -1));
      expect(saveButton().disabled).toBe(true);
      await type(input, word.toUpperCase());
      expect(saveButton().disabled).toBe(false);
      await click(saveButton());
      expect(fake.writes().map((sent) => sent.body)).toEqual([{ telemetry_level: name === "Prompts" ? 3 : 4 }]);
      await cleanup();
    }
  });

  it("lowers from Prompts with no typing", async () => {
    const fake = cloudWith({ ...OPEN, telemetry_level: 3 });
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(radio("Usage"));
    await click(byText("Review changes"));
    expect(document.querySelector("#telemetry-confirm")).toBeNull();
    await click(saveButton());
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ telemetry_level: 1 }]);
  });

  it("sends the repository list lowercased, and null for every repository", async () => {
    const fake = cloudWith(OPEN);
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await choose("Repositories", "Only these repositories");
    await typeArea(document.querySelector<HTMLTextAreaElement>("#telemetry-repositories")!, "Acme/*\n\n  acme-labs/API \n");
    await click(byText("Review changes"));
    const items = [...document.querySelectorAll('[aria-label="What changes"] li')].map((li) => li.textContent);
    expect(items).toEqual([
      "Activity, Prompts and Transcripts are recorded only in acme/*, acme-labs/api. Usage is still recorded everywhere.",
    ]);
    await click(saveButton());
    await choose("Repositories", "Every repository");
    await click(byText("Review changes"));
    await click(saveButton());
    expect(fake.writes().map((sent) => sent.body)).toEqual([
      { telemetry_scope: { repositories: ["acme/*", "acme-labs/api"] } },
      { telemetry_scope: { repositories: null } },
    ]);
  });

  it("holds Review changes while the retention is out of range", async () => {
    await render(<PolicyScreen api={apiFor(cloudWith(OPEN))} org={ORG} selfId="p_self" reload={noReload} />);
    const days = document.querySelector<HTMLInputElement>('[aria-label="Days to keep recorded data"]')!;
    await type(days, "20");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(document.querySelector("#telemetry-retention-hint")?.textContent).toBe("Keep recorded data between 30 and 730 days.");
    await type(days, "365");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(false);
  });

  it("leaves shortening retention and the self-delete toggle to org owners", async () => {
    await render(<PolicyScreen api={apiFor(cloudWith(OPEN))} org={{ ...ORG, role: "org_admin" }} selfId="p_self" reload={noReload} />);
    const toggle = document.querySelector<HTMLButtonElement>('[aria-label="People can delete their own agent data"]')!;
    expect(toggle.disabled).toBe(true);
    expect(document.body.textContent).toContain("Only org owners can change this.");
    const days = document.querySelector<HTMLInputElement>('[aria-label="Days to keep recorded data"]')!;
    const kept = Number(days.value);
    await type(days, String(kept - 1));
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(document.querySelector("#telemetry-retention-hint")?.textContent).toBe("Only org owners can keep recorded data for fewer days. You can keep it longer.");
    await type(days, String(kept + 1));
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(false);
    expect(document.querySelector("#telemetry-retention-hint")).toBeNull();
  });

  it("says what each published-pages change means", () => {
    expect(
      changeSentences({
        artifacts: "off",
        artifact_audiences: ["people", "public_link"],
        artifact_people_outside_org: true,
        artifact_agent_publish: "always_ask",
        artifact_agent_comments: "owner_approve",
      }),
    ).toEqual([
      "Members stop publishing and sharing pages. Pages already shared stay readable until their owners unshare them.",
      "Pages may be shared with people and anyone with a public link.",
      "Members may invite people outside the organization to a single page by email.",
      "Agents publishing a page: ask every time.",
      "Agents answering comments: after the owner approves.",
    ]);
    expect(changeSentences({ artifacts: "on", artifact_audiences: [] })).toEqual([
      "Members may publish and share pages again.",
      "Pages may be shared with no one.",
      "No page may have a public link.",
    ]);
  });

  it("saves page retention as a number, and null when the field is emptied", async () => {
    const fake = cloudWith({ ...OPEN, artifact_retention_days_shared: 90 });
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const privateDays = document.querySelector<HTMLInputElement>('[aria-label="Days to keep private pages"]')!;
    const sharedDays = document.querySelector<HTMLInputElement>('[aria-label="Days to keep shared pages"]')!;
    expect(privateDays.value).toBe("");
    expect(sharedDays.value).toBe("90");
    await type(privateDays, "6");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(document.querySelector("#page-retention-hint")?.textContent).toBe("Keep pages between 7 and 3650 days, or leave the field empty to keep them.");
    await type(privateDays, "1 year");
    expect(privateDays.value).toBe("1 year");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    await type(privateDays, "30");
    await type(sharedDays, "");
    await click(byText("Review changes"));
    const items = [...document.querySelectorAll('[aria-label="What changes"] li')].map((li) => li.textContent);
    expect(items).toEqual([
      "Private pages are deleted 30 days after their last change, then erased for good 30 days later.",
      "Shared pages are kept until their owners delete them.",
    ]);
    await click(saveButton());
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ artifact_retention_days_private: 30, artifact_retention_days_shared: null }]);
  });

  it("leaves deleting pages sooner to org owners", async () => {
    await render(
      <PolicyScreen api={apiFor(cloudWith({ ...OPEN, artifact_retention_days_shared: 90 }))} org={{ ...ORG, role: "org_admin" }} selfId="p_self" reload={noReload} />,
    );
    const sharedDays = document.querySelector<HTMLInputElement>('[aria-label="Days to keep shared pages"]')!;
    await type(sharedDays, "30");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(document.querySelector("#page-retention-hint")?.textContent).toBe("Only org owners can delete pages sooner. You can keep them longer.");
    // Only the field that shortens is marked.
    expect(sharedDays.getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector('[aria-label="Days to keep private pages"]')?.getAttribute("aria-invalid")).toBeNull();
    await type(sharedDays, "");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(false);
    const privateDays = document.querySelector<HTMLInputElement>('[aria-label="Days to keep private pages"]')!;
    await type(privateDays, "365");
    expect(byText<HTMLButtonElement>("Review changes").disabled).toBe(true);
    expect(pageRetentionShorter(null, Number.NaN)).toBe(false);
    await type(privateDays, "not a number");
    expect(privateDays.value).toBe("not a number");
    await click(byText("Discard"));
    expect(privateDays.value).toBe("");
    expect(sharedDays.value).toBe("90");
  });

  it("sends the published-pages audiences in a fixed order", async () => {
    const fake = cloudWith(OPEN);
    await render(<PolicyScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(audience("Anyone with a public link"));
    await click(audience("Teams"));
    await click(byText("Review changes"));
    await click(saveButton());
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ artifact_audiences: ["people", "organization", "public_link"] }]);
  });

  it("says what each telemetry change means", () => {
    expect(changeSentences({ telemetry_level: 0 })).toEqual([
      "Bridge stops recording the agent work of the people the organization manages.",
    ]);
    expect(changeSentences({ telemetry_level: 3 })).toEqual([
      "Bridge records Usage, Activity and Prompts of the agent work of the people the organization manages. Each of them sees this in Bridge and is told when it rises.",
    ]);
    expect(
      changeSentences({
        telemetry_scope: { repositories: [] },
        telemetry_member_visibility: "team_totals",
        telemetry_content_readers: "org_and_team_admins",
        telemetry_retention_days: 90,
      }),
    ).toEqual([
      "Activity, Prompts and Transcripts are recorded in no repository. Usage is still recorded everywhere.",
      "Members can see: their own usage and their team's totals.",
      "Team admins can also read prompts and transcripts in their own teams.",
      "Recorded agent telemetry is kept for 90 days.",
    ]);
    expect(changeSentences({ telemetry_scope: { repositories: null }, telemetry_content_readers: "org_admins" })).toEqual([
      "Activity, Prompts and Transcripts are recorded in every repository.",
      "Only org owners and admins can read prompts and transcripts.",
    ]);
  });
});

describe("agent data", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  const show = (fake: FakeCloud, org: OrgView = ORG) => render(<PolicyScreen api={apiFor(fake)} org={org} selfId="p_self" reload={noReload} />);

  it("saves the self-delete toggle with its line in the confirm dialog", async () => {
    expect(changeSentences({ telemetry_self_delete: true })).toEqual([
      "Each person can delete their own recorded events, prompts and transcripts from My usage. Their daily spend totals, seats and plan decisions stay.",
    ]);
    expect(changeSentences({ telemetry_self_delete: false })).toEqual(["Only org owners can delete a person's recorded agent work."]);
    const fake = cloudWith(OPEN);
    await show(fake);
    await click(document.querySelector<HTMLElement>('[aria-label="People can delete their own agent data"]')!);
    await click(byText("Review changes"));
    expect([...document.querySelectorAll('[aria-label="What changes"] li')].map((li) => li.textContent)).toEqual([
      "Each person can delete their own recorded events, prompts and transcripts from My usage. Their daily spend totals, seats and plan decisions stay.",
    ]);
    await click(saveButton());
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ telemetry_self_delete: true }]);
  });

  it("shows the Data card to org owners only", async () => {
    let host = await show(cloudWith(OPEN));
    expect(host.querySelector("#telemetry-data-title")?.textContent).toBe("Data");
    await cleanup();
    host = await show(cloudWith(OPEN), { ...ORG, role: "org_admin" });
    expect(host.querySelector("#telemetry-data-title")).toBeNull();
    expect(host.textContent).not.toContain("Erase all agent data");
  });

  it("refuses a range it cannot export", () => {
    expect(exportRangeProblem("2026-12-01", "2026-12-13")).toBeNull();
    expect(exportRangeProblem("2026-12-13", "2026-12-01")).toBe("The first day comes after the last.");
    expect(exportRangeProblem("", "2026-12-01")).toBe("Choose both days.");
    expect(exportRangeProblem("2026-01-01", "2027-02-04")).toBeNull();
    expect(exportRangeProblem("2026-01-01", "2027-02-05")).toBe(`Export at most ${EXPORT_MAX_DAYS} days at a time.`);
  });

  it("exports events, with text when asked, and the daily totals, as files named by the API", async () => {
    const fake = cloudWith(OPEN).on(
      "GET /v1/organizations/org_1/telemetry/export",
      (sent) =>
        new Response("x\n", {
          headers: { "content-disposition": `attachment; filename="bridge-telemetry-${new URL(sent.url).searchParams.get("data")}-a-b.x"` },
        }),
    );
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:telemetry"), revokeObjectURL: vi.fn() });
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    const host = await show(fake);
    await type(field("telemetry-export-from"), "2026-12-01");
    await type(field("telemetry-export-to"), "2026-12-13");
    await click(byText("Export"));
    await click(document.querySelector<HTMLElement>('[aria-label="Include prompts, replies and tool output"]')!);
    await click(byText("Export"));
    await choose("What to export", "Daily totals (CSV)");
    expect(host.textContent).not.toContain("Include prompts, replies and tool output");
    await click(byText("Export"));
    const asked = fake.sent.filter((sent) => sent.path.endsWith("/telemetry/export")).map((sent) => Object.fromEntries(new URL(sent.url).searchParams));
    expect(asked).toEqual([
      { data: "events", from: "2026-12-01", to: "2026-12-13" },
      { data: "events", from: "2026-12-01", to: "2026-12-13", text: "true" },
      { data: "rollups", from: "2026-12-01", to: "2026-12-13" },
    ]);
    expect(saved).toEqual(["bridge-telemetry-events-a-b.x", "bridge-telemetry-events-a-b.x", "bridge-telemetry-rollups-a-b.x"]);
    expect(host.textContent).toContain("The export is in the audit log.");

    await type(field("telemetry-export-from"), "2026-12-20");
    expect(byText<HTMLButtonElement>("Export").disabled).toBe(true);
    expect(host.querySelector("#telemetry-export-hint")?.textContent).toBe("The first day comes after the last.");
  });

  it("writes the export straight to the file picked where the browser can, and does nothing when the pick is cancelled", async () => {
    const fake = cloudWith(OPEN).on(
      "GET /v1/organizations/org_1/telemetry/export",
      () => new Response("line 1\nline 2\n", { headers: { "content-disposition": 'attachment; filename="bridge-telemetry-events-a-b.jsonl"' } }),
    );
    const written: string[] = [];
    const picked: string[] = [];
    let cancel = false;
    const picker = vi.fn((options: { suggestedName: string }) => {
      picked.push(options.suggestedName);
      if (cancel) return Promise.reject(new DOMException("The user aborted a request.", "AbortError"));
      return Promise.resolve({
        name: "mine.jsonl",
        createWritable: () =>
          Promise.resolve(
            new WritableStream<Uint8Array>({
              write: (chunk) => {
                written.push(new TextDecoder().decode(chunk));
              },
            }),
          ),
      });
    });
    Object.assign(window, { showSaveFilePicker: picker });
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click");
    try {
      const host = await show(fake);
      await type(field("telemetry-export-from"), "2026-12-01");
      await type(field("telemetry-export-to"), "2026-12-13");
      await click(byText("Export"));
      expect(picked).toEqual(["bridge-telemetry-events-2026-12-01-2026-12-13.jsonl"]);
      expect(written.join("")).toBe("line 1\nline 2\n");
      expect(anchor).not.toHaveBeenCalled();
      expect(host.textContent).toContain("Exported mine.jsonl. The export is in the audit log.");
      cancel = true;
      await click(byText("Export"));
      expect(fake.sent.filter((sent) => sent.path.endsWith("/telemetry/export"))).toHaveLength(1);
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      Reflect.deleteProperty(window, "showSaveFilePicker");
    }
  });

  it("cancels the response stream if opening the picked file for writing fails", async () => {
    const cancelled = vi.fn();
    const fake = cloudWith(OPEN).on(
      "GET /v1/organizations/org_1/telemetry/export",
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("line 1\n"));
            },
            cancel() {
              cancelled();
            },
          }),
          { headers: { "content-disposition": 'attachment; filename="bridge-telemetry-events-a-b.jsonl"' } },
        ),
    );
    Object.assign(window, {
      showSaveFilePicker: vi.fn(() =>
        Promise.resolve({
          name: "mine.jsonl",
          createWritable: () => Promise.reject(new Error("disk full")),
        }),
      ),
    });
    try {
      const host = await show(fake);
      await click(byText("Export"));
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(window, "showSaveFilePicker");
    }
  });

  it("says when a range holds too much to export", async () => {
    expect(exportTooLarge(new ApiError(400, "bad_request", "query.from: this range holds more than 200000 events; export a shorter one"))).toBe(
      "This range holds more than 200,000 events. Choose fewer days or turn off text.",
    );
    expect(exportTooLarge(new ApiError(400, "bad_request", "query.from: this range holds more than 400000 rows; export a shorter one"))).toBe(
      "This range holds more than 400,000 rows. Choose fewer days.",
    );
    expect(exportTooLarge(new ApiError(400, "bad_request", "query.data: events or rollups"))).toBeNull();
    expect(exportTooLarge(new Error("x"))).toBeNull();
    const fake = cloudWith(OPEN).on(
      "GET /v1/organizations/org_1/telemetry/export",
      () => Response.json({ error: "bad_request", detail: "query.from: this range holds more than 200000 events; export a shorter one" }, { status: 400 }),
    );
    const host = await show(fake);
    await click(byText("Export"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This range holds more than 200,000 events. Choose fewer days or turn off text.");
  });

  it("erases only once the organization's name is typed exactly", async () => {
    const fake = cloudWith(OPEN).on("POST /v1/organizations/org_1/telemetry:erase", { erased: { events: 1234, bodies: 9 } });
    const host = await show(fake);
    await click(byText("Erase all agent data"));
    const erase = () => inDialog("Erase agent data");
    expect(erase().disabled).toBe(true);
    await type(field("telemetry-erase-confirm"), "acme");
    expect(erase().disabled).toBe(true);
    await type(field("telemetry-erase-confirm"), "Acme");
    expect(erase().disabled).toBe(false);
    await click(erase());
    expect(fake.writes().map((sent) => ({ method: sent.method, path: sent.path, body: sent.body }))).toEqual([
      { method: "POST", path: "/v1/organizations/org_1/telemetry:erase", body: { confirm: "Acme" } },
    ]);
    expect(host.textContent).toContain("Erased 1,234 recorded events and every total built from them.");
  });

  it("tells a member what is recorded, who can read it and what may sync, with nothing to change", async () => {
    const policy: Policy = { ...OPEN, telemetry_level: 2, telemetry_member_visibility: "org_totals", telemetry_scope: { repositories: ["acme/*"] }, collections_allowed: ["taste_rule"], artifacts: "off" };
    const host = await render(<PolicyScreen api={apiFor(cloudWith(policy))} org={MEMBER} selfId="p_self" reload={noReload} />);
    const fact = (title: string) => [...host.querySelectorAll("dt")].find((term) => term.textContent === title)?.parentElement?.lastElementChild?.textContent;
    expect(fact("What is recorded")).toBe("Usage and Activity");
    expect(fact("Repositories")).toBe("acme/*");
    expect(fact("Members can see")).toBe("Their own usage and the organization's totals");
    expect(fact("Who can read prompts and transcripts")).toBe("Org owners and admins");
    expect(fact("What may sync")).toBe("Taste rules");
    expect(fact("Publishing")).toBe("Off");
    expect(host.querySelectorAll('button, input, [role="switch"], [role="checkbox"]')).toHaveLength(0);
  });
});
