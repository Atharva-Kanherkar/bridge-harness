import { describe, expect, it } from "vitest";
import { BILLING_SOURCES, OTHER_PLAN as CLOUD_OTHER, PLANS, SEAT_HARNESSES as CLOUD_HARNESSES } from "../../src/plans";
import { SEAT_CSV_COLUMNS } from "../../src/seat-csv";
import { BILLING_SOURCE_LABELS, dollarsToMicro, microToDollars, OTHER_PLAN, planName, planOptions, SEAT_CSV_HEADER, SEAT_HARNESSES } from "./seatPlans";

describe("seat plans in the console", () => {
  it("names every plan, harness and billing source the Worker takes, and nothing else", () => {
    expect(SEAT_HARNESSES).toEqual(CLOUD_HARNESSES);
    expect(OTHER_PLAN).toBe(CLOUD_OTHER);
    expect(Object.keys(BILLING_SOURCE_LABELS)).toEqual([...BILLING_SOURCES]);
    for (const harness of SEAT_HARNESSES) {
      const cloudPlans = [...(PLANS[harness as keyof typeof PLANS] ?? []), CLOUD_OTHER];
      expect(planOptions(harness).map((option) => option.value), harness).toEqual(cloudPlans);
    }
    expect(SEAT_CSV_HEADER).toBe(SEAT_CSV_COLUMNS.join(","));
  });

  it("names an other plan by its label", () => {
    expect(planName({ harness: "claude", plan: "max20x", plan_label: null })).toBe("Max 20x");
    expect(planName({ harness: "cursor", plan: "other", plan_label: "Cursor Business" })).toBe("Cursor Business");
  });

  it("reads a dollar price to micro-dollars and back", () => {
    expect(dollarsToMicro("200")).toBe(200_000_000);
    expect(dollarsToMicro("$19.99")).toBe(19_990_000);
    expect(dollarsToMicro(" 0 ")).toBe(0);
    expect(dollarsToMicro("10000")).toBe(10_000_000_000);
    for (const bad of ["", "-1", "19.999", "10000.01", "1e3", "abc", "$"]) expect(dollarsToMicro(bad), bad).toBeNull();
    expect(microToDollars(200_000_000)).toBe("200");
    expect(microToDollars(19_990_000)).toBe("19.99");
    expect(microToDollars(19_900_000)).toBe("19.90");
  });
});
