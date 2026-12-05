// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIT_ACTIONS, dayBound } from "../audit";
import { apiFor, byText, choose, cleanup, click, FakeCloud, ORG, render, type } from "../test/harness";
import { AuditScreen, filtersFor } from "./AuditScreen";

const event = (id: string, action = "policy.update", target_kind = "organization", target_id = "org_1") => ({
  id,
  at: "2026-12-05T10:00:00.000Z",
  action,
  actor_person_id: "p_ada",
  actor_device_id: "web_1",
  target_kind,
  target_id,
  detail: {},
});

const team = (id: string, name: string) => ({
  id,
  name,
  org_id: "org_1",
  parent_owner_id: "own_org1",
  share_requires_approval: false,
  directory_managed: false,
  created_at: "2026-12-01T00:00:00.000Z",
});

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
});

describe("audit log", () => {
  it("offers every action the API writes", () => {
    const source = readFileSync(path.resolve(__dirname, "../../../src/audit.ts"), "utf8");
    const block = /export const AUDIT_ACTIONS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? "";
    expect(AUDIT_ACTIONS).toEqual([...block.matchAll(/"([a-z_.]+)"/g)].map((match) => match[1]));
  });

  it("turns chosen days into UTC bounds, the end day included", () => {
    expect(dayBound("2026-12-05", false)).toBe("2026-12-05T00:00:00.000Z");
    expect(dayBound("2026-12-05", true)).toBe("2026-12-06T00:00:00.000Z");
    expect(dayBound("", true)).toBeUndefined();
    expect(filtersFor({ actor: "p_ada", action: "", from: "2026-12-01", to: "" })).toEqual({
      actor: "p_ada",
      from: "2026-12-01T00:00:00.000Z",
    });
  });

  it("names what each event acted on where the console knows it", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/people", { people: [{ person_id: "p_cy", name: "Cy", email: "cy@acme.test", teams: [] }] })
      .on("GET /v1/organizations/org_1/teams", { teams: [team("own_t1", "Region East")] })
      .on("GET /v1/organizations/org_1/audit", {
        events: [
          event("aud_1"),
          event("aud_2", "policy.update", "owner", "own_org1"),
          event("aud_3", "team.create", "owner", "own_t1"),
          event("aud_4", "member.update", "person", "p_cy"),
          event("aud_5", "team.delete", "owner", "own_gone"),
        ],
        next_after: null,
      });
    const host = await render(<AuditScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    const on = [...host.querySelectorAll("tbody tr")].map((row) => row.querySelector("td:last-child")?.textContent);
    expect(on).toEqual(["Acme", "Acme", "Region East", "Cy", "owner own_gone"]);
  });

  it("filters, loads more, and exports the same filter as a file named by the API, then reloads", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/people", { people: [{ person_id: "p_ada", name: "Ada", email: "ada@acme.test", teams: [] }] })
      .on("GET /v1/organizations/org_1/audit", (sent) =>
        sent.url.includes("after=")
          ? { events: [event("aud_3")], next_after: null }
          : { events: [event("aud_1"), event("aud_2", "audit.export")], next_after: "cursor_1" },
      )
      .on(
        "GET /v1/organizations/org_1/audit/export",
        () =>
          new Response("{}\n", {
            headers: { "content-disposition": 'attachment; filename="bridge-audit-2026-12-05.csv"' },
          }),
      );
    const created = vi.fn(() => "blob:audit");
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() });
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
    const host = await render(<AuditScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    expect(host.querySelector("tbody tr")?.textContent).toContain("Ada");
    expect(host.querySelector("tbody tr")?.textContent).toContain("Changed the policy");
    await choose("Action", "Changed the policy");
    await choose("Person", "Ada");
    await type(host.querySelector<HTMLInputElement>("#audit-from")!, "2026-12-01");
    await click(byText("Load more"));
    expect(host.querySelectorAll("tbody tr")).toHaveLength(3);
    const reads = fake.sent.filter((sent) => sent.path.endsWith("/audit")).map((sent) => new URL(sent.url).searchParams);
    const last = reads.at(-1)!;
    expect(Object.fromEntries(last)).toEqual({
      limit: "50",
      after: "cursor_1",
      actor: "p_ada",
      action: "policy.update",
      from: "2026-12-01T00:00:00.000Z",
    });
    const before = reads.length;
    await click(byText("Export CSV"));
    const exported = fake.sent.find((sent) => sent.path.endsWith("/audit/export"))!;
    expect(Object.fromEntries(new URL(exported.url).searchParams)).toEqual({
      format: "csv",
      actor: "p_ada",
      action: "policy.update",
      from: "2026-12-01T00:00:00.000Z",
    });
    expect(clicked).toEqual(["bridge-audit-2026-12-05.csv"]);
    expect(fake.sent.filter((sent) => sent.path.endsWith("/audit")).length).toBe(before + 1);
  });
});
