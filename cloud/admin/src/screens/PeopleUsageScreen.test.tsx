// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeopleHarnessCell, PeopleList, PeopleRow } from "../api";
import { peopleList } from "../test/boards";
import { apiFor, byText, cleanup, click, FakeCloud, noReload, ORG, render } from "../test/harness";
import { PeopleUsageScreen } from "./PeopleUsageScreen";

const cell = (harness: string, overrides: Partial<PeopleHarnessCell> = {}): PeopleHarnessCell => ({
  harness,
  sessions: 2,
  turns: 6,
  tokens: 1200,
  billed_microusd: null,
  api_equivalent_microusd: null,
  api_key_turns: 0,
  subscription_turns: 0,
  peak_7d: null,
  five_hour_hits: null,
  ...overrides,
});

const row = (id: string, name: string, overrides: Partial<PeopleRow> = {}): PeopleRow => ({
  person_id: id,
  name,
  email: `${name.toLowerCase()}@acme.test`,
  teams: [],
  signed_in: true,
  managed: true,
  status: "active",
  active_days: 0,
  sessions: 0,
  turns: 0,
  top_model: null,
  by_harness: [],
  ...overrides,
});

/** Ada on Claude (subscription, measured), Bo on Codex only (API key, no readings), Cy quiet, Di gone, Eve never. */
const PEOPLE: PeopleRow[] = [
  row("p_ada", "Ada", {
    active_days: 9,
    sessions: 14,
    top_model: "opus",
    teams: [{ team_id: "t_p", name: "Platform" }],
    by_harness: [cell("claude", { subscription_turns: 6, api_equivalent_microusd: 2_400_000, peak_7d: 93.4, five_hour_hits: 3 })],
  }),
  row("p_bo", "Bo", {
    active_days: 4,
    sessions: 5,
    top_model: "gpt-5.5",
    by_harness: [cell("codex", { tokens: 1_325_713_818, api_key_turns: 6, billed_microusd: 1_250_000 })],
  }),
  row("p_cy", "Cy", { status: "quiet", by_harness: [cell("claude", { turns: 0, sessions: 0, tokens: null })] }),
  row("p_di", "Di", { status: "not_reporting", signed_in: false }),
  row("p_eve", "Eve", { status: "never_reported" }),
];

const HARNESSES: PeopleList["harnesses"] = [
  { harness: "claude", api_key: false, subscription: true },
  { harness: "codex", api_key: true, subscription: false },
];

function cloud(pages: PeopleRow[][] = [PEOPLE]) {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/telemetry/people", (sent) => {
      const params = new URL(sent.url).searchParams;
      const index = Number(params.get("cursor")?.slice(1) ?? 0);
      const people = pages[index] ?? [];
      return peopleList(people, {
        harnesses: HARNESSES,
        total: pages.flat().length,
        sort: params.get("sort") ?? "active_days",
        next_cursor: index + 1 < pages.length ? `c${index + 1}` : null,
      });
    })
    .on("GET /v1/organizations/org_1/telemetry/teams", { teams: [{ team_id: "t_p", name: "Platform" }], next_cursor: null });
}

const headers = (host: HTMLElement) => [...host.querySelectorAll("thead tr:last-child th")].map((th) => th.textContent);
const cells = (host: HTMLElement, id: string) =>
  [...(host.querySelector(`tr[data-person="${id}"]`)?.querySelectorAll("td") ?? [])].map((td) => td.textContent);
const sortButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("thead th button")].find((button) => button.textContent?.startsWith(label))!;

afterEach(() => {
  vi.restoreAllMocks();
  return cleanup();
});

describe("people list", () => {
  it("shows a column group per harness, with billed and API-equivalent only where that billing exists", async () => {
    const host = await render(<PeopleUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.querySelector("h1")?.textContent).toBe("People");
    expect([...host.querySelectorAll("thead tr:first-child th")].map((th) => th.textContent)).toEqual(["", "Claude", "Codex"]);
    expect(headers(host)).toEqual([
      "Person",
      "Teams",
      "Status",
      "Active days↓",
      "Sessions",
      "Top model",
      "Tokens",
      "API-equivalentNot billed",
      "7-day peak",
      "5-hour hits",
      "Tokens",
      "BilledAPI keys",
      "7-day peak",
      "5-hour hits",
    ]);
    expect(host.querySelector('th[aria-sort="descending"]')?.textContent).toBe("Active days↓");
  });

  it("gives everyone a status, a Codex-only person their Codex columns, and Not measured where no reading came", async () => {
    const host = await render(<PeopleUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} />);
    expect(cells(host, "p_ada")).toEqual(["Adaada@acme.test", "Platform", "Active", "9", "14", "opus", "1,200", "$2.40", "93%", "3", "Not used", "Not used", "Not used", "Not used"]);
    expect(cells(host, "p_bo")).toEqual([
      "Bobo@acme.test",
      "No team",
      "Active",
      "4",
      "5",
      "gpt-5.5",
      "Not used",
      "Not used",
      "Not used",
      "Not used",
      "1.33B",
      "$1.25",
      "Not measured",
      "Not measured",
    ]);
    expect(cells(host, "p_cy").slice(2, 10)).toEqual(["Quiet", "0", "0", "None", "None", "None", "Not measured", "Not measured"]);
    expect(cells(host, "p_di")[2]).toBe("Not reportingNot signed in");
    expect(cells(host, "p_eve")[2]).toBe("Never reported");
    expect(host.textContent).not.toMatch(/\b0%/);
    expect(host.querySelector('tr[data-person="p_ada"] a')?.getAttribute("href")).toBe("/org_1/people/p_ada");
  });

  it("tags an ingest key's service row as a service", async () => {
    const service = row("svc:ik_web", "ci:acme/web", { email: null, managed: false, service: true });
    const host = await render(<PeopleUsageScreen api={apiFor(cloud([[...PEOPLE, service]]))} org={ORG} selfId="p_self" reload={noReload} />);
    expect(cells(host, "svc:ik_web")[0]).toBe("ci:acme/webService");
    expect(cells(host, "p_ada")[0]).toBe("Adaada@acme.test");
  });

  it("sorts on the server by the column clicked, and reverses on a second click", async () => {
    const fake = cloud();
    await render(<PeopleUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(sortButton("Sessions"));
    await click(sortButton("Sessions"));
    await click(sortButton("Person"));
    const groupTokens = [...document.querySelectorAll<HTMLButtonElement>("thead th button")].filter((button) =>
      button.textContent?.startsWith("Tokens"),
    )[1]!;
    await click(groupTokens);
    const reads = fake.sent
      .filter((sent) => sent.path.endsWith("/telemetry/people"))
      .map((sent) => new URL(sent.url).searchParams)
      .map((params) => `${params.get("sort")} ${params.get("dir")}`);
    expect(reads).toEqual(["active_days desc", "sessions desc", "sessions asc", "name asc", "tokens:codex desc"]);
    expect(document.querySelector('th[aria-sort="descending"]')?.textContent).toContain("Tokens");
  });

  it("loads more, and exports every row with the columns on screen and whole token counts", async () => {
    const fake = cloud([PEOPLE.slice(0, 2), PEOPLE.slice(2)]);
    const host = await render(<PeopleUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(host.textContent).toContain("Showing 2 of 5.");
    await click(byText("Load more"));
    expect(host.querySelectorAll("tbody tr")).toHaveLength(5);

    const blobs: Blob[] = [];
    Object.assign(URL, { createObjectURL: (blob: Blob) => (blobs.push(blob), "blob:people"), revokeObjectURL: () => {} });
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    await click(byText("Export CSV"));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^bridge-people-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
    const exportReads = fake.sent.filter((sent) => sent.path.endsWith("/telemetry/people") && sent.url.includes("limit=200"));
    expect(exportReads).toHaveLength(2);
    // jsdom's Blob has no arrayBuffer(); FileReader reads the raw bytes, BOM included.
    const bytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(blobs[0]!);
    });
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = new TextDecoder().decode(bytes.slice(3)).trimEnd().split("\r\n");
    expect(lines[0]).toBe(
      "Person,Email,Teams,Status,Active days,Sessions,Top model,Claude Tokens,Claude API-equivalent (not billed),Claude 7-day peak,Claude 5-hour hits,Codex Tokens,Codex Billed (API keys),Codex 7-day peak,Codex 5-hour hits",
    );
    expect(lines).toHaveLength(6);
    expect(lines[1]).toBe('Ada,ada@acme.test,Platform,Active,9,14,opus,"1,200",$2.40,93%,3,Not used,Not used,Not used,Not used');
    // A big count is short on screen and whole in the file.
    expect(cells(host, "p_bo")).toContain("1.33B");
    expect(lines[2]).toContain('"1,325,713,818"');
    // One column more than on screen: the email under each name gets its own.
    expect(lines[0]!.split(",")).toHaveLength(headers(host).length + 1);
  });

  it("says capture is off, and still lists the people the organization manages", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/telemetry/people", peopleList([row("p_eve", "Eve", { status: "never_reported" })], { level: 0 }))
      .on("GET /v1/organizations/org_1/telemetry/teams", { teams: [], next_cursor: null });
    const host = await render(<PeopleUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("Agent telemetry is off, so nobody reports.");
    expect(cells(host, "p_eve")[2]).toBe("Never reported");
  });

  it("ignores a slow Load more response that resolves after re-sorting", async () => {
    let finishMore!: (value: PeopleList) => void;
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/telemetry/people", (sent) => {
        const params = new URL(sent.url).searchParams;
        if (params.get("cursor") === "c1") {
          return new Promise<PeopleList>((resolve) => {
            finishMore = resolve;
          });
        }
        if (params.get("sort") === "sessions") {
          return peopleList([PEOPLE[1]!], { harnesses: HARNESSES, total: 1, sort: "sessions", next_cursor: null });
        }
        return peopleList([PEOPLE[0]!], { harnesses: HARNESSES, total: 2, sort: "active_days", next_cursor: "c1" });
      })
      .on("GET /v1/organizations/org_1/telemetry/teams", { teams: [], next_cursor: null });
    const host = await render(<PeopleUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    byText("Load more").click();
    await Promise.resolve();
    await click(sortButton("Sessions"));
    finishMore(peopleList([PEOPLE[2]!], { harnesses: HARNESSES, total: 2, sort: "active_days", next_cursor: null }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([...host.querySelectorAll("tbody tr")].map((tr) => tr.getAttribute("data-person"))).toEqual(["p_bo"]);
  });

  it("builds CSV headers from the exported snapshot when harnesses changed since load", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/telemetry/people", (sent) => {
        if (sent.url.includes("limit=200")) {
          return peopleList([PEOPLE[0]!, PEOPLE[1]!], { harnesses: HARNESSES, total: 2, next_cursor: null });
        }
        return peopleList([PEOPLE[0]!], { harnesses: [HARNESSES[0]!], total: 1, next_cursor: null });
      })
      .on("GET /v1/organizations/org_1/telemetry/teams", { teams: [], next_cursor: null });
    await render(<PeopleUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const blobs: Blob[] = [];
    Object.assign(URL, { createObjectURL: (blob: Blob) => (blobs.push(blob), "blob:people"), revokeObjectURL: () => {} });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await click(byText("Export CSV"));
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new TextDecoder().decode(new Uint8Array(reader.result as ArrayBuffer).slice(3)));
      reader.readAsArrayBuffer(blobs[0]!);
    });
    expect(text.split("\r\n")[0]).toContain("Codex Billed (API keys)");
  });
});
