// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, noReload, ORG, refusal, render, settle, type, type Sent } from "../test/harness";
import { ArtifactsScreen, SEARCH_PAUSE_MS } from "./ArtifactsScreen";

const artifact = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  page_id: `page_${id}`,
  owner_id: "own_t1",
  owner_kind: "team",
  owner_display_name: "Launch",
  published_title: `Title ${id}`,
  is_published: true,
  visibility: "shared",
  has_public_link: false,
  grant_count: 0,
  takedown_at: null,
  takedown_by: null,
  takedown_reason: null,
  last_published_at: "2026-12-18T09:30:00.000Z",
  updated_at: "2026-12-18T09:30:00.000Z",
  ...extra,
});

const report = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  artifact_id: "art_1",
  reason: "phishing",
  detail: "asks for a bank login",
  status: "open",
  created_at: "2026-12-18T10:00:00.000Z",
  resolved_by: null,
  resolved_at: null,
  title: "Win a prize",
  owner_id: "own_t1",
  takedown_at: null,
  open_on_artifact: 2,
  ...extra,
});

const LIST = "GET /v1/organizations/org_1/artifacts";
const REPORTS = "GET /v1/organizations/org_1/artifact-reports";
const query = (sent: Sent) => Object.fromEntries(new URL(sent.url).searchParams);
const reads = (cloud: FakeCloud, route: string) => cloud.sent.filter((sent) => `${sent.method} ${sent.path}` === route).map(query);
const rowIds = () => [...document.querySelectorAll<HTMLElement>("tbody tr")].map((row) => row.dataset.artifactId ?? row.dataset.reportId);
const screen = (cloud: FakeCloud) => render(<ArtifactsScreen api={apiFor(cloud)} org={ORG} selfId="p_self" reload={noReload} />);

afterEach(async () => {
  await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("artifacts: pages", () => {
  it("lists title, owner, who can open and a takedown reason, with actions that fit each row", async () => {
    const cloud = new FakeCloud().on(LIST, {
      artifacts: [
        artifact("art_1", { visibility: "public", has_public_link: true, grant_count: 2 }),
        artifact("art_2", { takedown_at: "2026-12-18T11:00:00.000Z", takedown_reason: "Phishing" }),
        artifact("art_3", { is_published: false, last_published_at: null, published_title: null }),
        artifact("art_4", { is_published: false, last_published_at: "2026-12-18T08:00:00.000Z" }),
      ],
      next_after: null,
    });
    const host = await screen(cloud);
    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows[0]?.textContent).toContain("Title art_1");
    expect(rows[0]?.textContent).toContain("Launch");
    expect(rows[0]?.textContent).toContain("Public link · 2 grants");
    expect(rows[0]?.textContent).toContain("2026-12-18 09:30 UTC");
    const buttons = (row: Element | undefined) => [...(row?.querySelectorAll("button") ?? [])].map((button) => button.textContent);
    expect(buttons(rows[0])).toEqual(["Unpublish", "Take down", "Delete"]);
    expect(rows[1]?.querySelector("[data-takedown-reason]")?.textContent).toBe("Phishing");
    expect(buttons(rows[1])).toEqual(["Clear takedown", "Delete"]);
    expect(rows[2]?.textContent).toContain("Untitled");
    expect(buttons(rows[2])).toEqual(["Take down", "Delete"]);
    expect(rows[3]?.textContent).toContain("Unpublished");
    expect(buttons(rows[3])).toEqual(["Take down", "Delete"]);
    expect(reads(cloud, LIST)).toEqual([{ limit: "50" }]);
  });

  it("hides the table when the first load fails", async () => {
    const cloud = new FakeCloud().on(LIST, refusal(500, "internal"));
    const host = await screen(cloud);
    expect(host.querySelector("table")).toBeNull();
    expect(host.textContent).toContain("Bridge Cloud had a problem.");
  });

  it("sends each filter, and search once after the pause", async () => {
    const cloud = new FakeCloud().on(LIST, { artifacts: [], next_after: null });
    const host = await screen(cloud);
    expect(host.textContent).toContain("No pages match these filters.");
    await choose("Who can open", "Organization");
    await choose("Public link", "On");
    await choose("Takedown", "Taken down");
    vi.useFakeTimers();
    const search = host.querySelector<HTMLInputElement>("#artifacts-search")!;
    await type(search, "q");
    await type(search, "q3");
    await type(search, "q3 plan");
    await act(async () => vi.advanceTimersByTime(SEARCH_PAUSE_MS - 1));
    const before = reads(cloud, LIST).length;
    await act(async () => vi.advanceTimersByTime(1));
    vi.useRealTimers();
    await settle();
    const all = reads(cloud, LIST);
    expect(all.slice(1, before)).toEqual([
      { limit: "50", visibility: "organization" },
      { limit: "50", visibility: "organization", has_public_link: "true" },
      { limit: "50", visibility: "organization", has_public_link: "true", takedown: "active" },
    ]);
    expect(all.slice(before)).toEqual([{ limit: "50", visibility: "organization", has_public_link: "true", takedown: "active", q: "q3 plan" }]);
  });

  it("loads more with the cursor and drops an answer for older filters", async () => {
    let hold: (value: unknown) => void = () => {};
    const cloud = new FakeCloud().on(LIST, (sent: Sent) => {
      const params = query(sent);
      if (params.after === "cur_1") return { artifacts: [artifact("art_2")], next_after: null };
      if (params.visibility === "private") return { artifacts: [artifact("art_9")], next_after: null };
      if (cloud.count(LIST) === 1) return { artifacts: [artifact("art_1")], next_after: "cur_1" };
      return new Promise((resolve) => (hold = resolve));
    });
    await screen(cloud);
    await click(byText("Load more"));
    expect(rowIds()).toEqual(["art_1", "art_2"]);
    expect(document.body.textContent).not.toContain("Load more");

    await choose("Public link", "Off");
    await choose("Who can open", "Private");
    hold({ artifacts: [artifact("art_late")], next_after: null });
    await settle();
    expect(rowIds()).toEqual(["art_9"]);
  });

  it("takes down only with a reason, sends it trimmed, then reads the list again", async () => {
    const cloud = new FakeCloud()
      .on(LIST, { artifacts: [artifact("art_1")], next_after: null })
      .on("POST /v1/organizations/org_1/artifacts/art_1/takedown", { ok: true });
    await screen(cloud);
    await click(byText("Take down"));
    const confirm = inDialog("Take down");
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("Title art_1.");
    expect(confirm.disabled).toBe(true);
    const reason = document.querySelector<HTMLInputElement>("#takedown-reason")!;
    expect(reason.maxLength).toBe(500);
    await type(reason, "   ");
    expect(inDialog("Take down").disabled).toBe(true);
    await type(reason, "  Phishing page  ");
    await click(inDialog("Take down"));
    expect(cloud.writes().map((sent) => [sent.path, sent.body])).toEqual([["/v1/organizations/org_1/artifacts/art_1/takedown", { reason: "Phishing page" }]]);
    expect(cloud.count(LIST)).toBe(2);
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
  });

  it("says so when the page was already taken down", async () => {
    const cloud = new FakeCloud()
      .on(LIST, { artifacts: [artifact("art_1")], next_after: null })
      .on("POST /v1/organizations/org_1/artifacts/art_1/takedown", refusal(409, "already_taken_down"));
    await screen(cloud);
    await click(byText("Take down"));
    await type(document.querySelector<HTMLInputElement>("#takedown-reason")!, "Spam");
    await click(inDialog("Take down"));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("This page is already taken down.");
  });

  it("unpublishes, clears and deletes after their dialogs, and Cancel sends nothing", async () => {
    const cloud = new FakeCloud()
      .on(LIST, {
        artifacts: [artifact("art_1"), artifact("art_2", { takedown_at: "2026-12-18T11:00:00.000Z", takedown_reason: "Spam" }), artifact("art_3")],
        next_after: null,
      })
      .on("POST /v1/organizations/org_1/artifacts/art_1/unpublish", { ok: true })
      .on("POST /v1/organizations/org_1/artifacts/art_2/takedown:clear", { ok: true })
      .on("DELETE /v1/organizations/org_1/artifacts/art_3", { ok: true });
    const host = await screen(cloud);
    const inRow = (id: string, text: string) =>
      [...host.querySelectorAll<HTMLButtonElement>(`tr[data-artifact-id="${id}"] button`)].find((button) => button.textContent === text)!;
    await click(inRow("art_3", "Delete"));
    await click(inDialog("Cancel"));
    expect(cloud.writes()).toEqual([]);
    await click(inRow("art_1", "Unpublish"));
    await click(inDialog("Unpublish"));
    await click(inRow("art_2", "Clear takedown"));
    await click(inDialog("Clear takedown"));
    await click(inRow("art_3", "Delete"));
    await click(inDialog("Delete"));
    expect(cloud.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", "/v1/organizations/org_1/artifacts/art_1/unpublish", {}],
      ["POST", "/v1/organizations/org_1/artifacts/art_2/takedown:clear", {}],
      ["DELETE", "/v1/organizations/org_1/artifacts/art_3", undefined],
    ]);
  });
});

describe("artifacts: reports", () => {
  const reportsCloud = () =>
    new FakeCloud()
      .on(LIST, { artifacts: [], next_after: null })
      .on("GET /v1/organizations/org_1/people", { people: [{ person_id: "p_eve", name: "Eve", email: "eve@acme.test", teams: [] }] });

  it("lists open reports, dismisses one and takes another's page down with a reason", async () => {
    const cloud = reportsCloud()
      .on(REPORTS, { reports: [report("arep_1"), report("arep_2", { artifact_id: "art_2", title: "Other", reason: "pii", detail: "" })], next_after: null })
      .on("POST /v1/organizations/org_1/artifact-reports/arep_1/resolve", { status: "dismissed" })
      .on("POST /v1/organizations/org_1/artifact-reports/arep_2/resolve", { status: "actioned", taken_down: true });
    await screen(cloud);
    await click(byText("Reports"));
    expect(reads(cloud, REPORTS)).toEqual([{ status: "open", limit: "50" }]);
    const first = document.querySelector('tr[data-report-id="arep_1"]')?.textContent;
    expect(first).toContain("Win a prize");
    expect(first).toContain("Phishing");
    expect(first).toContain("asks for a bank login");
    expect(document.querySelector('tr[data-report-id="arep_2"]')?.textContent).toContain("Personal information");
    const inRow = (id: string, text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(`tr[data-report-id="${id}"] button`)].find((button) => button.textContent === text)!;
    await click(inRow("arep_1", "Dismiss"));
    await click(inRow("arep_2", "Take down"));
    expect(inDialog("Take down").disabled).toBe(true);
    await type(document.querySelector<HTMLInputElement>("#takedown-reason")!, "Leaks a phone number");
    await click(inDialog("Take down"));
    expect(cloud.writes().map((sent) => [sent.path, sent.body])).toEqual([
      ["/v1/organizations/org_1/artifact-reports/arep_1/resolve", { action: "dismiss" }],
      ["/v1/organizations/org_1/artifact-reports/arep_2/resolve", { action: "takedown", reason: "Leaks a phone number" }],
    ]);
    expect(reads(cloud, REPORTS)).toHaveLength(3);
  });

  it("filters by status and shows who resolved a closed report, with no actions", async () => {
    const cloud = reportsCloud().on(REPORTS, (sent: Sent) =>
      query(sent).status === "dismissed"
        ? {
            reports: [
              report("arep_3", { status: "dismissed", resolved_by: "p_eve", resolved_at: "2026-12-18T12:00:00.000Z" }),
              report("arep_4", { status: "dismissed", resolved_by: "ops", resolved_at: "2026-12-18T12:30:00.000Z" }),
              report("arep_5", { status: "dismissed", resolved_by: null, resolved_at: "2026-12-18T13:00:00.000Z" }),
            ],
            next_after: null,
          }
        : { reports: [], next_after: null },
    );
    const host = await screen(cloud);
    await click(byText("Reports"));
    expect(host.textContent).toContain("No open reports.");
    await choose("Status", "Dismissed");
    expect(reads(cloud, REPORTS).map((params) => params.status)).toEqual(["open", "dismissed"]);
    const row = host.querySelector('tr[data-report-id="arep_3"]');
    expect(row?.textContent).toContain("Eve · 2026-12-18 12:00 UTC");
    expect(row?.querySelectorAll("button")).toHaveLength(0);
    expect(host.querySelector('tr[data-report-id="arep_4"]')?.textContent).toContain("Bridge · 2026-12-18 12:30 UTC");
    expect(host.querySelector('tr[data-report-id="arep_5"]')?.querySelectorAll("td")[3]?.textContent).toBe("2026-12-18 13:00 UTC");
  });

  it("shows a clear message when a report was already resolved and hides the table on load error", async () => {
    const failCloud = reportsCloud().on(REPORTS, refusal(500, "internal"));
    const failHost = await screen(failCloud);
    await click(byText("Reports"));
    expect(failHost.querySelector("table")).toBeNull();
    expect(failHost.textContent).toContain("Bridge Cloud had a problem.");
    await cleanup();

    const cloud = reportsCloud()
      .on(REPORTS, { reports: [report("arep_9")], next_after: null })
      .on("POST /v1/organizations/org_1/artifact-reports/arep_9/resolve", refusal(409, "report_resolved"));
    const host = await screen(cloud);
    await click(byText("Reports"));
    await click(byText("Dismiss"));
    expect(host.textContent).toContain("This report was already resolved.");
  });
});
