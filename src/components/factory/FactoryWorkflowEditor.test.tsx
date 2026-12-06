// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigValidateResult } from "../../protocol/generated/protocol";
import { effectiveRows, formatPolicyValue, problemMessage, problemPlace } from "../../factoryConfig";
import { FactoryWorkflowEditor, type FactoryConfigApi } from "./FactoryWorkflowEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const ORG_LOCKED: ConfigValidateResult = {
  valid: false,
  problems: [
    { path: "autonomy.default_tier", code: "tier_above_policy", message: "Your organization allows at most L2 here; the file asks for L4." },
  ],
  locked: [{ field: "maxAutonomyTier", value: "l2" }, { field: "ciRequired", value: true }],
};

const BAD_KEY: ConfigValidateResult = {
  valid: false,
  problems: [{ path: "autonomy.path_rules[0].surprise", line: 7, code: "unknown_field", message: "unknown field `surprise`, expected one of `glob`, `max_tier` (line 7)" }],
  locked: [],
};

const VALID: ConfigValidateResult = {
  valid: true,
  problems: [],
  locked: [{ field: "maxAutonomyTier", value: "l3" }],
  effective: {
    maxAutonomyTier: "l3",
    maxBudgetUsdCents: 500,
    maxBudgetTokens: 2000000,
    maxParallelTasks: 4,
    maxAutoMergeRisk: "high",
    requireHumanBlueprintApproval: false,
    ciRequired: true,
    provenance: { maxAutonomyTier: "lockedOrg", maxBudgetUsdCents: "repo", maxBudgetTokens: "repo", ciRequired: "repo" },
  },
};

const EMPTY: ConfigValidateResult = { valid: true, problems: [], locked: [], effective: { maxAutonomyTier: "l4", maxParallelTasks: 4, maxAutoMergeRisk: "high", provenance: {} } };

function fakeApi(answer: (text: string) => ConfigValidateResult | Promise<ConfigValidateResult>) {
  const calls: string[] = [];
  const api: FactoryConfigApi = { factoryConfigValidate: vi.fn(async (text: string) => { calls.push(text); return answer(text); }) };
  return { api, calls };
}

async function flush(ms = 300) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); });
}

async function render(api: FactoryConfigApi, initialText = "") {
  act(() => root.render(<FactoryWorkflowEditor api={api} initialText={initialText} />));
  await flush();
}

const field = () => container.querySelector<HTMLTextAreaElement>("textarea")!;

async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field()), "value")!.set!;
  await act(async () => { setter.call(field(), value); field().dispatchEvent(new Event("input", { bubbles: true })); });
}

const texts = (selector: string) => [...container.querySelectorAll(selector)].map(item => item.textContent);

describe("FactoryWorkflowEditor", () => {
  it("checks the file once typing pauses, not on every keystroke", async () => {
    const { api, calls } = fakeApi(() => VALID);
    await render(api, "schema_version = 1\n");
    expect(calls).toEqual(["schema_version = 1\n"]);
    await type("schema_version = 1\n[");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await type("schema_version = 1\n[autonomy]");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(calls).toHaveLength(1);
    expect(container.querySelector('[role="status"][aria-label="Checking the file"]')).not.toBeNull();
    await flush();
    expect(calls).toEqual(["schema_version = 1\n", "schema_version = 1\n[autonomy]"]);
  });

  it("shows a bad key at its path and line and marks the field invalid", async () => {
    const { api } = fakeApi(() => BAD_KEY);
    await render(api, "schema_version = 1\n");
    expect(texts('[aria-label="Problems"] li')).toEqual([
      "autonomy.path_rules[0].surprise, line 7unknown field `surprise`, expected one of `glob`, `max_tier`",
    ]);
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain("1 problem");
  });

  it("marks a tier the organization does not allow as locked, and lists its locked rules", async () => {
    const { api } = fakeApi(() => ORG_LOCKED);
    await render(api, 'schema_version = 1\n[autonomy]\ndefault_tier = "L4"\n');
    const problem = container.querySelector('[aria-label="Problems"] li')!;
    expect(problem.querySelector('[aria-label="Locked by your organization"]')).not.toBeNull();
    expect(problem.textContent).toContain("autonomy.default_tier");
    expect(texts('ul[aria-label="Locked by your organization"] li')).toEqual(["Autonomy ceilingL2", "CIRequired"]);
    expect(container.querySelector('[aria-label="Effective policy"]')).toBeNull();
  });

  it("shows the policy a run would start under, with who set each field", async () => {
    const { api } = fakeApi(() => VALID);
    await render(api, "schema_version = 1\n");
    expect(container.textContent).toContain("Valid");
    const rows = [...container.querySelectorAll('[aria-label="Effective policy"] dd')].map(dd => dd.previousElementSibling?.textContent + ": " + dd.textContent);
    expect(rows.slice(0, 5)).toEqual([
      "Autonomy ceiling: L3· your organization",
      "Highest risk merged without a person: High· Bridge default",
      "CI: Required· this file",
      "Cross-family verification: Not required· Bridge default",
      "Budget per run: $5.00· this file",
    ]);
    expect(container.querySelector('[aria-label="Effective policy"] [aria-label="Locked"]')).not.toBeNull();
  });

  it("reads empty text as no file", async () => {
    const { api, calls } = fakeApi(() => EMPTY);
    await render(api);
    expect(calls).toEqual([""]);
    expect(container.textContent).toContain("No file");
    expect(container.textContent).toContain("No factory file: runs use your organization's rules and Bridge's defaults.");
  });

  it("drops a slow answer to text that changed since", async () => {
    let release: (result: ConfigValidateResult) => void = () => {};
    const { api } = fakeApi(text => text === "slow" ? new Promise(resolve => { release = resolve; }) : VALID);
    await render(api, "slow");
    await type("fast");
    await flush();
    expect(container.textContent).toContain("Valid");
    await act(async () => { release(BAD_KEY); for (let i = 0; i < 4; i += 1) await Promise.resolve(); });
    expect(container.querySelector('[aria-label="Problems"]')).toBeNull();
  });

  it("says when the check itself failed", async () => {
    const api: FactoryConfigApi = { factoryConfigValidate: vi.fn(async () => { throw new Error("The daemon is not running."); }) };
    await render(api, "schema_version = 1\n");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("background service");
    expect(container.textContent).toContain("Not checked");
  });
});

describe("factoryConfig", () => {
  it("formats policy values the way people read them", () => {
    expect(formatPolicyValue("maxAutonomyTier", "l2")).toBe("L2");
    expect(formatPolicyValue("maxBudgetUsdCents", 1250)).toBe("$12.50");
    expect(formatPolicyValue("maxBudgetTokens", null)).toBe("No limit");
    expect(formatPolicyValue("allowedProviders", undefined)).toBe("Any");
    expect(formatPolicyValue("allowedProviders", ["anthropic", "openai"])).toBe("anthropic, openai");
    expect(formatPolicyValue("evidenceRetentionDays", 90)).toBe("90 days");
    expect(formatPolicyValue("crossFamilyVerification", undefined)).toBe("Not required");
    expect(formatPolicyValue("evidenceRetentionDays", undefined)).toBe("30 days");
  });

  it("reads problems and unknown effective shapes safely", () => {
    expect(problemPlace({ path: "", code: "unsupported_schema_version", message: "m" })).toBe("the file");
    expect(problemMessage({ path: "x", line: 3, code: "invalid", message: "expected a string (line 3)" })).toBe("expected a string");
    expect(effectiveRows(undefined, [])).toEqual([]);
    expect(effectiveRows("nonsense", [])).toEqual([]);
  });
});
