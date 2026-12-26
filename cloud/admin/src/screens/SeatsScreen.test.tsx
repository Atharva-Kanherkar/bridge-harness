// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DetectedSeat, PersonRow, SeatImportPreview, SeatRoi, SeatRoiRow, SeatRow } from "../api";
import { SEAT_CSV_TEMPLATE } from "../seatPlans";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, noReload, ORG, refusal, render, settle, type Sent, type } from "../test/harness";
import { formatImpact, formatMultiple } from "./SeatRoi";
import { SeatsScreen } from "./SeatsScreen";

const SEATS = "/v1/organizations/org_1/seats";
const today = () => new Date().toISOString().slice(0, 10);

const seat = (id: string, name: string, extra: Partial<SeatRow> = {}): SeatRow => ({
  seat_id: id,
  person_id: `p_${name.toLowerCase()}`,
  harness: "claude",
  plan: "max20x",
  plan_label: null,
  monthly_microusd: 200_000_000,
  billing_source: "company_card",
  payment_ref: null,
  started_on: "2026-11-01",
  ended_on: null,
  approved_by: null,
  note: null,
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-01T00:00:00.000Z",
  last_seen: "2026-12-10",
  flag: null,
  name,
  email: `${name.toLowerCase()}@acme.test`,
  ...extra,
});

const person = (id: string, name: string): PersonRow => ({
  person_id: id,
  email: `${name.toLowerCase()}@acme.test`,
  name,
  role: "member",
  source: "manual",
  managed: false,
  directory_managed: false,
  created_at: "2026-12-01T00:00:00.000Z",
  teams: [],
});

const OPEN = [
  seat("seat_hana", "Hana"),
  seat("seat_lee", "Lee", { harness: "codex", plan: "chatgpt_pro", monthly_microusd: 200_000_000, last_seen: "2026-11-02", flag: "stale" }),
  seat("seat_bea", "Bea", { harness: "cursor", plan: "other", plan_label: "Cursor Business", monthly_microusd: 40_000_000, last_seen: null, flag: "unconfirmed" }),
];
const ENDED = [seat("seat_old", "Hana", { plan: "pro", monthly_microusd: 20_000_000, started_on: "2026-09-01", ended_on: "2026-11-01" })];
const DETECTED: DetectedSeat[] = [
  {
    person_id: "p_cy",
    harness: "claude",
    reading_plan: "Max (5x)",
    read_at: "2026-12-09T08:00:00.000Z",
    plan: "max5x",
    plan_label: null,
    monthly_microusd: 100_000_000,
    name: "Cy",
    email: "cy@acme.test",
  },
];
const SUMMARY = { open: 3, monthly_microusd: 440_000_000, stale: 1, unconfirmed: 1 };
const PEOPLE = [person("p_hana", "Hana"), person("p_lee", "Lee"), person("p_bea", "Bea"), person("p_cy", "Cy")];

/** A ledger the test can change between reads, as the Worker's would after a write. */
function cloud(ledger = { open: OPEN, ended: ENDED, detected: DETECTED, summary: SUMMARY }) {
  const fake = new FakeCloud()
    .on(`GET ${SEATS}`, (sent: Sent) => {
      const status = new URL(sent.url).searchParams.get("status");
      return { seats: status === "ended" ? ledger.ended : ledger.open, summary: ledger.summary, next_cursor: null };
    })
    .on(`GET ${SEATS}/detected`, () => ({ detected: ledger.detected }))
    .on("GET /v1/organizations/org_1/people", { people: PEOPLE });
  return { fake, ledger };
}

const screen = (fake: FakeCloud) => render(<SeatsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
const table = (label: string) => document.querySelector<HTMLTableElement>(`table[aria-label="${label}"]`);
const rowOf = (label: string, name: string) => [...(table(label)?.querySelectorAll("tbody tr") ?? [])].find((tr) => tr.textContent?.startsWith(name)) as HTMLElement;
const tab = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((item) => item.textContent?.startsWith(name))!;
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const figure = (label: string) => [...document.querySelectorAll("dl[aria-label='Seat figures'] dt")].find((dt) => dt.textContent === label)?.nextElementSibling?.textContent;

async function pickFile(text: string) {
  const input = field("seat-csv");
  const file = new File([text], "seats.csv", { type: "text/csv" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  // FileReader answers on its own task, then the preview request resolves.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await settle();
}

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

describe("seats", () => {
  it("shows the key figures and the open seats with their flags", async () => {
    await screen(cloud().fake);
    expect(figure("Open seats")).toBe("3");
    expect(figure("Monthly total")).toBe("$440.00");
    expect(figure("Stale")).toBe("1");
    expect(figure("Unconfirmed")).toBe("1");
    expect(rowOf("Open seats", "Hana").textContent).toContain("Max 20x");
    expect(rowOf("Open seats", "Hana").textContent).not.toMatch(/Stale|Unconfirmed/);
    expect(rowOf("Open seats", "Lee").textContent).toContain("ChatGPT Pro");
    expect(rowOf("Open seats", "Lee").textContent).toContain("Stale");
    expect(rowOf("Open seats", "Bea").textContent).toContain("Cursor Business");
    expect(rowOf("Open seats", "Bea").textContent).toContain("Unconfirmed");
    expect(rowOf("Open seats", "Bea").textContent).toContain("Never seen");
  });

  it("names a person whose agent data was deleted as Deleted person, keeping the seat open", async () => {
    const gone = seat("seat_gone", "Zed", { person_id: "deleted_0123456789abcdef", name: null, email: null });
    await screen(cloud({ open: [gone], ended: [], detected: [], summary: { ...SUMMARY, open: 1 } }).fake);
    const tr = rowOf("Open seats", "Deleted person");
    expect(tr.textContent).toContain("Max 20x");
    expect(tr.textContent).not.toContain("deleted_");
  });

  it("keeps ended seats in History and detected plans in Detected", async () => {
    await screen(cloud().fake);
    expect(tab("History").textContent).toBe("History (1)");
    await click(tab("History"));
    expect(tab("History").getAttribute("aria-selected")).toBe("true");
    expect(rowOf("Ended seats", "Hana").textContent).toContain("2026-09-01");
    expect(rowOf("Ended seats", "Hana").textContent).toContain("2026-11-01");
    await click(tab("Detected"));
    const cy = rowOf("Detected seats", "Cy");
    expect(cy.textContent).toContain("Max (5x)");
    expect(cy.textContent).toContain("Max 5x");
    expect(cy.textContent).toContain("$100.00");
  });

  it("adds a seat with one request, then reads the ledger again", async () => {
    const { fake, ledger } = cloud();
    fake.on(`POST ${SEATS}`, (sent: Sent) => {
      ledger.open = [...ledger.open, seat("seat_new", "Cy", { harness: "codex", plan: "chatgpt_plus", monthly_microusd: 20_000_000, last_seen: null, flag: "unconfirmed" })];
      ledger.summary = { ...SUMMARY, open: 4, monthly_microusd: 460_000_000, unconfirmed: 2 };
      return { seat: sent.body };
    });
    await screen(fake);
    await click(byText("Add seat"));
    await choose("Person", "Cy");
    await choose("Harness", "Codex");
    await choose("Plan", "ChatGPT Plus");
    await type(field("seat-price"), "$20");
    await choose("Paid by", "Reimbursed");
    await type(field("seat-payment-ref"), "PO-7");
    await click(inDialog("Add seat"));
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      [
        "POST",
        SEATS,
        {
          plan: "chatgpt_plus",
          plan_label: null,
          monthly_microusd: 20_000_000,
          billing_source: "reimbursed",
          payment_ref: "PO-7",
          approved_by: null,
          note: null,
          person_id: "p_cy",
          harness: "codex",
          started_on: today(),
        },
      ],
    ]);
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
    expect(document.body.textContent).toContain("Added a ChatGPT Plus seat for Cy.");
    expect(figure("Open seats")).toBe("4");
    expect(rowOf("Open seats", "Cy").textContent).toContain("Unconfirmed");
    expect(fake.count(`GET ${SEATS}`)).toBe(4);
  });

  it("asks for a plan name and a real price before it sends anything", async () => {
    const { fake } = cloud();
    await screen(fake);
    await click(byText("Add seat"));
    await choose("Person", "Cy");
    await choose("Harness", "Cursor");
    await type(field("seat-price"), "40");
    await click(inDialog("Add seat"));
    expect(document.body.textContent).toContain("Name the plan, such as Cursor Business.");
    await type(field("seat-plan-label"), "Cursor Business");
    await type(field("seat-price"), "19.999");
    await click(inDialog("Add seat"));
    expect(document.body.textContent).toContain("Enter a monthly price in dollars");
    expect(fake.writes()).toEqual([]);
  });

  it("says why when the person already has an open seat for that harness", async () => {
    const { fake } = cloud();
    fake.on(`POST ${SEATS}`, refusal(409, "seat_open"));
    await screen(fake);
    await click(byText("Add seat"));
    await choose("Person", "Hana");
    await type(field("seat-price"), "200");
    await click(inDialog("Add seat"));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("This person already has an open seat for that harness.");
  });

  it("changes a seat from a day and ends another", async () => {
    const { fake } = cloud();
    fake
      .on(`POST ${SEATS}/seat_hana:change`, { ended: OPEN[0], seat: OPEN[0] })
      .on(`POST ${SEATS}/seat_lee:end`, { seat: OPEN[1] });
    await screen(fake);
    await click(byText("Change", `[aria-label="Change Hana's Claude seat"]`));
    expect(field("seat-price").value).toBe("200");
    await choose("Plan", "Max 5x");
    await type(field("seat-price"), "100");
    await type(field("seat-day"), "2026-12-15");
    await click(inDialog("Save change"));
    await click(byText("End", `[aria-label="End Lee's Codex seat"]`));
    await type(field("seat-end-day"), "2026-12-20");
    await click(inDialog("End seat"));
    expect(fake.writes().map((sent) => [sent.path, sent.body])).toEqual([
      [
        `${SEATS}/seat_hana:change`,
        { plan: "max5x", plan_label: null, monthly_microusd: 100_000_000, billing_source: "company_card", payment_ref: null, approved_by: null, note: null, on: "2026-12-15" },
      ],
      [`${SEATS}/seat_lee:end`, { ended_on: "2026-12-20" }],
    ]);
    expect(document.body.textContent).toContain("Ended Lee's Codex seat on 2026-12-20. It stays in History.");
  });

  it("adds a detected seat with its price prefilled and editable, and it leaves Detected", async () => {
    const { fake, ledger } = cloud();
    fake.on(`POST ${SEATS}`, (sent: Sent) => {
      ledger.detected = [];
      return { seat: sent.body };
    });
    await screen(fake);
    await click(tab("Detected"));
    await click(byText("Add", `[aria-label="Add Cy's Claude seat"]`));
    expect(field("seat-price").value).toBe("100");
    await type(field("seat-price"), "120");
    await click(inDialog("Add seat"));
    expect(fake.writes()[0]?.body).toMatchObject({ person_id: "p_cy", harness: "claude", plan: "max5x", monthly_microusd: 120_000_000 });
    expect(tab("Detected").textContent).toBe("Detected (0)");
    expect(table("Detected seats")).toBeNull();
  });

  it("previews an import, refuses it while a row is bad, then imports the fixed file", async () => {
    const { fake } = cloud();
    const bad: SeatImportPreview = {
      valid: false,
      rows: [
        { row: 2, email: "cy@acme.test", person_id: "p_cy", name: "Cy", seat: { plan: "max5x", plan_label: null, monthly_microusd: 100_000_000, billing_source: "company_card", harness: "claude", started_on: "2026-12-01" }, errors: [] },
        { row: 3, email: "zed@else.test", person_id: null, name: null, seat: null, errors: ["email: not a member of this organization"] },
        {
          row: 4,
          email: "lee@acme.test",
          person_id: "p_lee",
          name: "Lee",
          seat: { plan: "pro", plan_label: null, monthly_microusd: 0, billing_source: "company_card", harness: "claude", started_on: "2026-12-01" },
          errors: ["monthly_usd: dollars with at most two decimals, such as 200 or 19.99"],
        },
      ],
    };
    const good: SeatImportPreview = { valid: true, rows: [bad.rows[0]!] };
    let file = "bad";
    fake.on(`POST ${SEATS}:import`, (sent: Sent) => {
      if (new URL(sent.url).searchParams.get("dry_run") === "1") return file === "bad" ? bad : good;
      return Response.json({ imported: 1, seats: [] }, { status: 201 });
    });
    await screen(fake);
    await click(byText("Import CSV"));
    expect(document.body.textContent).toContain("No file chosen");
    await pickFile("email,harness\nbad");
    expect(document.body.textContent).toContain("seats.csv");
    expect(rowOf("Import preview", "3").textContent).toContain("email: not a member of this organization");
    expect(document.body.textContent).toContain("2 of 3 rows cannot be imported.");
    // An unreadable price is left blank, not shown as the $0.00 the Worker carries.
    expect(rowOf("Import preview", "4").textContent).toContain("monthly_usd: dollars with at most two decimals");
    expect(rowOf("Import preview", "4").textContent).not.toContain("$0.00");
    expect(inDialog("Import").disabled).toBe(true);
    file = "good";
    await pickFile("email,harness\ngood");
    expect(document.body.textContent).toContain("All 1 rows are ready to import.");
    await click(inDialog("Import 1 seat"));
    expect(fake.writes().map((sent) => [sent.url.replace("https://api.test", ""), sent.headers["content-type"], sent.body])).toEqual([
      [`${SEATS}:import?dry_run=1`, "text/csv", "email,harness\nbad"],
      [`${SEATS}:import?dry_run=1`, "text/csv", "email,harness\ngood"],
      [`${SEATS}:import`, "text/csv", "email,harness\ngood"],
    ]);
    expect(document.body.textContent).toContain("Imported 1 seat.");
  });

  it("says what is wrong with a file that is not a seat CSV", async () => {
    const { fake } = cloud();
    fake.on(`POST ${SEATS}:import`, Response.json({ error: "invalid_file", detail: "The first line must be the header: email,harness" }, { status: 400 }));
    await screen(fake);
    await click(byText("Import CSV"));
    await pickFile("name,price\n");
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("The first line must be the header: email,harness");
  });

  it("downloads a template with the header and one example row", async () => {
    const blobs: Blob[] = [];
    Object.assign(URL, { createObjectURL: (blob: Blob) => (blobs.push(blob), "blob:template"), revokeObjectURL: () => {} });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await screen(cloud().fake);
    await click(byText("Import CSV"));
    await click(inDialog("Download template"));
    expect(blobs).toHaveLength(1);
    // jsdom's Blob has no text(); FileReader reads it.
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result)));
      reader.readAsText(blobs[0]!);
    });
    expect(text).toBe(SEAT_CSV_TEMPLATE);
    expect(SEAT_CSV_TEMPLATE.split("\r\n")[0]).toBe("email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note");
  });

  it("rejects oversized or non-UTF-8 CSV files before calling the API", async () => {
    const { fake } = cloud();
    await screen(fake);
    await click(byText("Import CSV"));
    const input = field("seat-csv");
    const chooseRaw = async (file: File) => {
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await settle();
    };
    await chooseRaw(new File([new Uint8Array(1024 * 1024 + 1)], "huge.csv", { type: "text/csv" }));
    expect(document.body.textContent).toContain("too large");
    await chooseRaw(new File([new Uint8Array([0xff, 0xfe])], "latin.csv", { type: "text/csv" }));
    expect(document.body.textContent).toContain("Choose a UTF-8 CSV file.");
    expect(fake.writes()).toEqual([]);
  });

  it("defaults change and end dates to a future start date and blocks empty or earlier dates", async () => {
    const future = seat("seat_future", "Hana", { started_on: "2099-01-15" });
    const { fake } = cloud({ open: [future], ended: [], detected: [], summary: { open: 1, monthly_microusd: 200_000_000, stale: 0, unconfirmed: 0 } });
    await screen(fake);
    await click(byText("Change", `[aria-label="Change Hana's Claude seat"]`));
    expect(field("seat-day").value).toBe("2099-01-15");
    await type(field("seat-day"), "2099-01-10");
    await click(inDialog("Save change"));
    expect(document.body.textContent).toContain("The date must be on or after 2099-01-15.");
    await click(inDialog("Cancel"));
    await click(byText("End", `[aria-label="End Hana's Claude seat"]`));
    expect(field("seat-end-day").value).toBe("2099-01-15");
    await type(field("seat-end-day"), "");
    await click(inDialog("End seat"));
    expect(document.body.textContent).toContain("Pick a valid date.");
    expect(fake.writes()).toEqual([]);
  });

  it("ignores stale load results when switching organizations", async () => {
    let resolveFirst!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/seats", () => first)
      .on("GET /v1/organizations/org_1/seats/detected", () => ({ detected: [] }))
      .on("GET /v1/organizations/org_1/people", { people: PEOPLE })
      .on("GET /v1/organizations/org_2/seats", (sent: Sent) => ({
        seats: new URL(sent.url).searchParams.get("status") === "open" ? [seat("seat_two", "Zoe")] : [],
        summary: { open: 1, monthly_microusd: 200_000_000, stale: 0, unconfirmed: 0 },
        next_cursor: null,
      }))
      .on("GET /v1/organizations/org_2/seats/detected", () => ({ detected: [] }))
      .on("GET /v1/organizations/org_2/people", { people: [] });
    const api = apiFor(fake);
    let switchOrg!: (id: string) => void;
    function Host() {
      const [id, setId] = useState("org_1");
      switchOrg = setId;
      return <SeatsScreen api={api} org={{ ...ORG, id, name: id === "org_1" ? ORG.name : "Beta" }} selfId="p_self" reload={noReload} />;
    }
    await render(<Host />);
    await act(async () => {
      switchOrg("org_2");
    });
    await settle();
    expect(rowOf("Open seats", "Zoe")).toBeTruthy();
    await act(async () => {
      resolveFirst(Response.json({ seats: OPEN, summary: SUMMARY, next_cursor: null }));
    });
    await settle();
    expect(rowOf("Open seats", "Zoe")).toBeTruthy();
    expect(rowOf("Open seats", "Hana")).toBeUndefined();
  });
});

describe("the ROI tab", () => {
  const roiRow = (id: string, name: string, extra: Partial<SeatRoiRow> = {}): SeatRoiRow => ({
    seat_id: id,
    person_id: `p_${name.toLowerCase()}`,
    name,
    email: `${name.toLowerCase()}@acme.test`,
    harness: "claude",
    plan: "pro",
    plan_label: null,
    monthly_microusd: 20_000_000,
    started_on: "2026-06-01",
    verdict: "right_sized",
    reason: "Used Claude on 18 days of the last 30, within the plan's limits.",
    best_guess: "right_sized",
    suggested_plan: null,
    monthly_impact_microusd: null,
    api_equivalent_microusd: 128_000_000,
    seat_cost_microusd: 20_000_000,
    value_multiple: 6.4,
    ...extra,
  });
  const ROI: SeatRoi = {
    today: "2026-12-17",
    window_days: 30,
    seats: [
      roiRow("seat_ada", "Ada", { verdict: "needs_more", best_guess: "needs_more", suggested_plan: "max5x", monthly_impact_microusd: 80_000_000, reason: "Hit the 5-hour limit 8 times in the last 30 days, on 20 days of the last 30. Max 5x is the next plan up." }),
      roiRow("seat_cy", "Cy", { verdict: "barely_used", best_guess: "barely_used", monthly_impact_microusd: -20_000_000, value_multiple: null, api_equivalent_microusd: null, reason: "Used Claude on 1 day in the last 30 and 1 day in the 30 before." }),
      roiRow("seat_bo", "Bo", { verdict: "thin_data", best_guess: "needs_more", reason: "Only 7 days of Claude data on this seat; verdicts need 30." }),
      roiRow("seat_dee", "Dee", { plan: "max5x", monthly_microusd: 100_000_000 }),
    ],
    totals: { seats: 4, monthly_microusd: 160_000_000, monthly_impact_microusd: 60_000_000 },
  };
  const cells = (name: string) => [...(rowOf("Seat ROI", name)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);

  it("shows each seat's verdict, reason, monthly impact and value multiple, read only when opened", async () => {
    const { fake } = cloud();
    fake.on(`GET ${SEATS}/roi`, ROI);
    await screen(fake);
    expect(fake.count(`GET ${SEATS}/roi`)).toBe(0);
    await click(tab("ROI"));
    await settle();
    expect(fake.count(`GET ${SEATS}/roi`)).toBe(1);
    expect(cells("Ada")).toEqual(["Ada", "Claude Pro$20.00 a month", "Needs more", ROI.seats[0]?.reason, "+$80.00", "6.4x"]);
    expect(cells("Cy")).toEqual(["Cy", "Claude Pro$20.00 a month", "Barely used", ROI.seats[1]?.reason, "\u2212$20.00", "None"]);
    expect(cells("Dee").slice(2)).toEqual(["Right sized", "Used Claude on 18 days of the last 30, within the plan's limits.", "None", "6.4x"]);
    expect(table("Seat ROI")?.querySelector("thead")?.textContent).toContain("list API prices");
    expect(document.body.textContent).toContain("Value multiple is at list API prices, not a saving");
  });

  it("says a thin-data seat has not enough data and shows its best guess", async () => {
    const { fake } = cloud();
    fake.on(`GET ${SEATS}/roi`, ROI);
    await screen(fake);
    await click(tab("ROI"));
    await settle();
    expect(cells("Bo").slice(2, 4)).toEqual(["Not enough dataBest guess: Needs more", "Only 7 days of Claude data on this seat; verdicts need 30."]);
  });

  it("writes impact with its sign and the multiple to one decimal", () => {
    expect(formatImpact(null)).toBe("None");
    expect(formatImpact(80_000_000)).toBe("+$80.00");
    expect(formatImpact(-20_000_000)).toBe("\u2212$20.00");
    expect(formatImpact(0)).toBe("$0.00");
    expect(formatMultiple(6.4)).toBe("6.4x");
    expect(formatMultiple(null)).toBe("None");
    expect(formatMultiple(0, 500_000)).toBe("<0.1x");
    expect(formatMultiple(0, 0)).toBe("0x");
  });
});
