// The seat CSV reader and the seat field checks (#1431).

import { describe, expect, it } from "vitest";
import { checkSeatFields, isDay, parseCsv, readSeatCsv, usdToMicro } from "../src/seat-csv";

const HEADER = "email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note";

describe("parseCsv", () => {
  it("reads RFC 4180 quoting, CRLF and LF, a BOM, and skips blank lines", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\n\n"multi\nline",\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
      ["multi\nline", ""],
    ]);
    expect(parseCsv("a,b")).toEqual([["a", "b"]]);
    expect(parseCsv('""')).toEqual([[""]]);
  });

  it("refuses an open quote or text after a closing quote", () => {
    expect(parseCsv('a,"b\n')).toBeNull();
    expect(parseCsv('a,"b"c\n')).toBeNull();
    expect(parseCsv('a,b"c"\n')).toBeNull();
  });
});

describe("seat values", () => {
  it("reads dollars with at most two decimals", () => {
    expect(usdToMicro("200")).toBe(200_000_000);
    expect(usdToMicro("19.99")).toBe(19_990_000);
    expect(usdToMicro("0.5")).toBe(500_000);
    expect(usdToMicro("10000")).toBe(10_000_000_000);
    for (const bad of ["", "-1", "1.999", "1,000", "abc", "01", "100000", "1e3"]) expect(usdToMicro(bad), bad).toBeNull();
  });

  it("knows a real calendar day", () => {
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2026-13-01")).toBe(false);
    expect(isDay("2026-1-01")).toBe(false);
  });

  it("checks a seat's fields and names every rule broken", () => {
    const good = { harness: "claude", plan: "max20x", monthly_microusd: 200_000_000, billing_source: "company_card" };
    expect(checkSeatFields(good, "2026-12-11")).toEqual({
      fields: {
        ...good,
        plan_label: null,
        payment_ref: null,
        started_on: "2026-12-11",
        approved_by: null,
        note: null,
      },
    });
    const bad = checkSeatFields(
      { harness: "codex", plan: "max20x", monthly_microusd: 10_000_000_001, billing_source: "cash", started_on: "2026-02-30", note: "a\u0007b" },
      "2026-12-11",
    );
    expect("reasons" in bad && bad.reasons.map((reason) => reason.split(":")[0])).toEqual([
      "plan",
      "monthly price",
      "billing_source",
      "note",
      "started_on",
    ]);
    const other = checkSeatFields({ harness: "cursor", plan: "other", monthly_microusd: 0, billing_source: "personal" }, "2026-12-11");
    expect("reasons" in other && other.reasons).toEqual(["plan_label: needed for an other plan"]);
    const labeled = checkSeatFields({ ...good, plan: "pro", plan_label: "ignored" }, "2026-12-11");
    expect("fields" in labeled && labeled.fields.plan_label).toBeNull();
    expect("reasons" in checkSeatFields({ ...good, started_on: "2028-01-01" }, "2026-12-11")).toBe(true);
  });
});

describe("readSeatCsv", () => {
  it("reads each row with its line number, an other plan from other:Label, and undoes the formula guard", () => {
    const read = readSeatCsv(
      `${HEADER}\r\nAda@Acme.test,Claude,max20x,200.00,company_card,'-PO 7,2026-12-01,Grace,"Lead, platform"\r\nbo@acme.test,cursor,other:Cursor Business,40,reimbursed,,,,\r\n`,
    );
    if (!("rows" in read)) throw new Error(read.reason);
    expect(read.rows.map((row) => [row.row, row.email, row.fields.harness, row.fields.plan, row.fields.plan_label, row.fields.monthly_microusd])).toEqual([
      [2, "ada@acme.test", "claude", "max20x", null, 200_000_000],
      [3, "bo@acme.test", "cursor", "other", "Cursor Business", 40_000_000],
    ]);
    expect(read.rows[0]?.fields.payment_ref).toBe("-PO 7");
    expect(read.rows[0]?.fields.note).toBe("Lead, platform");
    expect(read.rows.every((row) => row.reasons.length === 0)).toBe(true);
  });

  it("names a row's shape and price problems", () => {
    const read = readSeatCsv(`${HEADER}\nada@acme.test,claude,pro,$20,company_card\nbo@acme.test,claude,pro,20.001,company_card,,,,\n`);
    if (!("rows" in read)) throw new Error(read.reason);
    expect(read.rows[0]?.reasons).toEqual(["9 columns, not 5"]);
    expect(read.rows[0]?.fields.monthly_microusd).toBe(20_000_000);
    expect(read.rows[1]?.reasons).toEqual(["monthly_usd: dollars with at most two decimals, such as 200 or 19.99"]);
  });

  it("refuses a file with the wrong header, no rows, too many rows, or broken quoting", () => {
    expect(readSeatCsv("email,harness\nada@acme.test,claude\n")).toEqual({ reason: `The first line must be the header: ${HEADER}` });
    expect(readSeatCsv(`${HEADER}\n`)).toEqual({ reason: "The file has no seats under its header." });
    const many = `${HEADER}\n${"a@acme.test,claude,pro,20,company_card,,,,\n".repeat(2001)}`;
    expect(readSeatCsv(many)).toEqual({ reason: "At most 2000 seats a file." });
    expect(readSeatCsv(`${HEADER}\n"open,claude\n`)).toEqual({ reason: "The file is not valid CSV: a quoted field is not closed." });
    expect("rows" in readSeatCsv(`﻿${HEADER.toUpperCase()}\r\na@acme.test,claude,pro,20,company_card,,,,\r\n`)).toBe(true);
  });
});
