// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FactoryTaskLogLine, RunCockpitResult, VerificationGetResult } from "../../protocol/generated/protocol";
import { cockpitFixture, spend, verificationFixture } from "./cockpitFixture";
import { RunCockpit, type CockpitApi } from "./RunCockpit";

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

type Fake = CockpitApi & { calls: string[]; cockpit: RunCockpitResult; log: FactoryTaskLogLine[]; verification: (taskId: string) => VerificationGetResult };

function fakeApi(cockpit = cockpitFixture()): Fake {
  const fake = {
    calls: [] as string[],
    cockpit,
    log: [] as FactoryTaskLogLine[],
    verification: verificationFixture,
    factoryVerification: vi.fn(async (taskId: string) => { fake.calls.push(`verification:${taskId}`); return structuredClone(fake.verification(taskId)); }),
    factoryAttestationVerify: vi.fn(async (attestationId: string) => {
      fake.calls.push(`attestation:${attestationId}`);
      return { valid: true, stale: false, commitSha: "4f1c2a9be07d5e8813c6f0a2d9b47e15c3a8f60d", payloadSha256: "e".repeat(64), keyId: "7c3f9a12d4e8b6a05f1e2d3c4b5a6978" };
    }),
    factoryRunCockpit: vi.fn(async (runId: string) => { fake.calls.push(`cockpit:${runId}`); return structuredClone(fake.cockpit); }),
    factoryTaskLog: vi.fn(async (taskId: string, afterSeq?: number) => {
      fake.calls.push(`log:${taskId}:${afterSeq ?? "start"}`);
      return { lines: fake.log.filter(line => line.seq > (afterSeq ?? 0)) };
    }),
    factoryRunPause: vi.fn(async (runId: string) => { fake.calls.push(`pause:${runId}`); fake.cockpit.run.overlay = "paused"; return { run: fake.cockpit.run }; }),
    factoryRunResume: vi.fn(async (runId: string) => { fake.calls.push(`resume:${runId}`); fake.cockpit.run.overlay = "running"; return { run: fake.cockpit.run }; }),
    factoryRunStop: vi.fn(async (runId: string) => { fake.calls.push(`stop:${runId}`); fake.cockpit.run.overlay = "stopped"; return { run: fake.cockpit.run }; }),
  };
  return fake;
}

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

async function render(api: Fake) {
  act(() => root.render(<RunCockpit runId="run-1" api={api} pollMs={10_000} logPollMs={1_000} />));
  await settle();
}

const group = (label: string) => container.querySelector(`[role="group"][aria-label="${label}"]`) as HTMLElement;
const button = (name: string) => [...container.querySelectorAll("button")].find(element => element.textContent === name || element.getAttribute("aria-label") === name) as HTMLButtonElement | undefined;
const click = async (element: HTMLElement | undefined) => {
  expect(element).toBeTruthy();
  act(() => element!.click());
  await settle();
};

describe("RunCockpit", () => {
  it("shows each lane with its task, free lanes, open pull requests, the queue and what finished", async () => {
    await render(fakeApi());
    expect(group("Lane 1").textContent).toContain("Serve the accounts API");
    expect(group("Lane 2").textContent).toContain("Build the sign-up screen");
    expect(group("Lane 3").textContent).toContain("Free");
    expect(group("Pull requests").textContent).toContain("Add the accounts schema");
    expect(group("Queued").textContent).toContain("Document the flow");
    expect(group("Finished").textContent).toContain("Set up the workspace");
    const stages = container.querySelector('[aria-label="Stages"] [aria-current="step"]');
    expect(stages?.textContent).toBe("Build");
  });

  it("marks a stacked task, its repository, its attempts and its integration", async () => {
    await render(fakeApi());
    const api = group("Lane 1");
    expect(api.textContent).toContain("on schema");
    expect(api.textContent).toContain("acme/app");
    expect(api.querySelector('[aria-label="Attempt 2 of 3"]')?.textContent).toBe("2/3");
    expect(group("Lane 2").textContent).toContain("Rebase conflict");
    expect(group("Pull requests").textContent).toContain("Rebase pending");
    expect(group("Pull requests").textContent).toContain("acme/app");
  });

  it("meters spend: normal, warning from 80% and exhausted at the limit", async () => {
    const api = fakeApi();
    await render(api);
    const levels = () => [...container.querySelectorAll("[data-level]")].map(meter => meter.getAttribute("data-level"));
    expect(levels()).toEqual(["normal", "normal"]);
    expect(container.querySelector('[aria-label="Spend"]')?.textContent).toContain("$4.20 of $20.00 (Run)");

    api.cockpit.budgets = [spend("run", { limitUsdCents: 1_000, spentMicrousd: 8_500_000 }), spend("team", { monthly: true, limitTokens: 100, spentTokens: 100 })];
    act(() => { vi.advanceTimersByTime(10_000); });
    await settle();
    expect(levels()).toEqual(["warning", "exhausted"]);
    expect(container.textContent).toContain("Limit reached: 100 of 100 (Team this month)");
    const bar = container.querySelector('[data-level="exhausted"] [role="meter"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("100");
  });

  it("pauses, resumes, and stops only after a confirmation", async () => {
    const api = fakeApi();
    await render(api);
    await click(button("Pause"));
    expect(api.calls).toContain("pause:run-1");
    expect(button("Pause")).toBeUndefined();
    await click(button("Resume"));
    expect(api.calls).toContain("resume:run-1");

    await click(button("Stop"));
    expect(api.calls.some(call => call.startsWith("stop"))).toBe(false);
    expect(container.textContent).toContain("Stop this run?");
    await click(button("Keep running"));
    expect(container.textContent).not.toContain("Stop this run?");
    await click(button("Stop"));
    await click(button("Stop run"));
    expect(api.calls).toContain("stop:run-1");
    expect(button("Stop")).toBeUndefined();
    expect(button("Pause")).toBeUndefined();
  });

  it("opens a task's log and follows new lines until closed", async () => {
    const api = fakeApi();
    api.log = [
      { seq: 1, stream: "system", text: "Building api on factory/run-1/api.", createdAt: "t" },
      { seq: 2, stream: "builder", text: "Wrote api.rs", createdAt: "t" },
    ];
    await render(api);
    await click(container.querySelector('[aria-label="api: Serve the accounts API"]') as HTMLElement);
    const lines = () => [...container.querySelectorAll('[aria-label="Log lines"] li')].map(line => line.textContent);
    expect(lines()).toEqual(["Building api on factory/run-1/api.", "Wrote api.rs"]);

    api.log.push({ seq: 3, stream: "integrator", text: "Pushed abc on main.", createdAt: "t" });
    act(() => { vi.advanceTimersByTime(1_000); });
    await settle();
    expect(lines()).toEqual(["Building api on factory/run-1/api.", "Wrote api.rs", "Pushed abc on main."]);
    expect(api.calls).toContain("log:t-api:2");

    await click(button("Close task"));
    expect(container.querySelector('[aria-label="Log lines"]')).toBeNull();
    const asked = api.calls.length;
    act(() => { vi.advanceTimersByTime(3_000); });
    await settle();
    expect(api.calls.slice(asked).some(call => call.startsWith("log:"))).toBe(false);
  });

  it("shows an opened task's checks per dimension, its attestation, and checks the signature", async () => {
    const api = fakeApi();
    await render(api);
    await click(container.querySelector('[aria-label="schema: Add the accounts schema"]') as HTMLElement);
    const panel = container.querySelector('[aria-label="Verification"]') as HTMLElement;
    expect(panel.querySelector('[aria-label="Attestation: Attested"]')).toBeTruthy();
    expect(panel.textContent).toContain("4f1c2a9be07d");
    const rows = [...panel.querySelectorAll('[aria-label="Checks"] > li')].map(row => [row.querySelector("button")?.getAttribute("aria-label"), row.getAttribute("data-tone")]);
    expect(rows).toHaveLength(9);
    expect(rows[0]).toEqual(["Gates and CI: Passed", "passed"]);
    expect(rows[5]).toEqual(["Performance: Skipped", "skipped"]);
    expect(rows[8]).toEqual(["Holdout scenarios: Passed", "passed"]);

    await click(button("Access control: Passed"));
    const detail = panel.querySelector('[aria-label="Access control checks"]')?.textContent ?? "";
    expect(detail).toContain("Every query is scoped by owner.");
    expect(detail).toContain("openai");

    await click(button("Check signature"));
    expect(api.calls).toContain("attestation:att-1");
    expect(panel.querySelector('[role="status"]')?.textContent).toContain("Signature valid: signed by this Bridge (key 7c3f9a12d4e8) for 4f1c2a9be07d.");
  });

  it("holds a task whose tests changed for a person and names a failed holdout by its symptom", async () => {
    await render(fakeApi());
    await click(container.querySelector('[aria-label="web: Build the sign-up screen"]') as HTMLElement);
    const panel = container.querySelector('[aria-label="Verification"]') as HTMLElement;
    expect(panel.querySelector('[aria-label="Attestation: Waiting on you"]')).toBeTruthy();
    expect(panel.textContent).toContain("changes existing tests");
    expect(button("Check signature")).toBeUndefined();
    expect(button("Correctness: Needs you")).toBeTruthy();
    expect(button("Access control: Not run")?.disabled).toBe(true);
    await click(button("Holdout scenarios: Failed"));
    expect(panel.querySelector('[aria-label="Holdout scenarios checks"]')?.textContent).toContain("Signing up with a plus address shows a blank screen.");
    await click(button("Correctness: Needs you"));
    expect(panel.querySelector('[aria-label="Correctness checks"]')?.textContent).toContain("web/signup.test.tsx:42 An assertion was removed");
  });

  it("marks a stale attestation and offers no signature check for it", async () => {
    const api = fakeApi();
    api.verification = taskId => {
      const result = verificationFixture(taskId);
      if (result.attestation) result.attestation.stale = true;
      return result;
    };
    await render(api);
    await click(container.querySelector('[aria-label="schema: Add the accounts schema"]') as HTMLElement);
    expect(container.querySelector('[aria-label="Attestation: Attestation stale"]')).toBeTruthy();
    expect(button("Check signature")).toBeUndefined();
  });

  it("names the models each stage routes to and says when one has none", async () => {
    await render(fakeApi());
    const models = container.querySelector('[aria-label="Models"]')?.textContent ?? "";
    expect(models).toContain("Build: claude-sonnet-5-5");
    expect(models).toContain("Verify: no model set up");
  });

  it("explains a run it cannot read", async () => {
    const api = fakeApi();
    api.factoryRunCockpit = vi.fn(async () => { throw new Error("That run does not exist."); });
    await render(api);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Run unavailable");
  });
});
