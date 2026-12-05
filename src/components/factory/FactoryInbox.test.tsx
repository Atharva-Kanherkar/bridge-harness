// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxResult } from "../../protocol/generated/protocol";
import { FactoryInbox, type InboxApi } from "./FactoryInbox";
import { TEAM_NOW, inboxFixture } from "./teamFixture";

const openExternalUrl = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock("../../externalLinks", () => ({ openExternalUrl }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  openExternalUrl.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function fakeApi(inbox: InboxResult = inboxFixture()) {
  const calls: string[] = [];
  const decision = { id: "d", runId: "r", kind: "release", question: "?", options: [], requiredApprovers: [], createdAt: "" };
  const api: InboxApi = {
    factoryInbox: vi.fn(async (repoId?: string) => { calls.push(`inbox:${repoId ?? ""}`); return structuredClone(inbox); }),
    factoryDecisionResolve: vi.fn(async (id: string, answer: string) => { calls.push(`resolve:${id}:${answer}`); return { decision }; }),
    factoryDecisionSnooze: vi.fn(async (id: string, until: string) => { calls.push(`snooze:${id}:${until}`); return { decision }; }),
    factoryDecisionEscalate: vi.fn(async (id: string) => { calls.push(`escalate:${id}`); return { decision }; }),
    factoryBlueprintApprove: vi.fn(async (runId: string, revisionId: string, sha: string) => {
      calls.push(`approve:${runId}:${revisionId}:${sha.slice(0, 6)}`);
      return { run: {} as never, tasks: [] };
    }),
  };
  return { api, calls };
}

async function settle() {
  await act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); });
}

async function render(api: InboxApi, onOpenProof?: (taskId: string) => void) {
  act(() => root.render(<FactoryInbox api={api} onOpenProof={onOpenProof} now={() => TEAM_NOW} />));
  await settle();
}

const q = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const card = (label: string) => [...container.querySelectorAll<HTMLElement>("[aria-label]")].find(item => item.getAttribute("aria-label")?.includes(label));
const buttonIn = (scope: Element | undefined, text: string) =>
  [...(scope?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(item => item.textContent === text || item.getAttribute("aria-label") === text);

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  act(() => (element as HTMLElement).click());
  await settle();
}

describe("FactoryInbox", () => {
  it("groups cards with counts, escalated first, with badges and waiting times", async () => {
    const { api } = fakeApi();
    await render(api);
    const groups = [...container.querySelectorAll("section section")].map(section => section.getAttribute("aria-label"));
    expect(groups).toEqual(["Needs approval, 2", "Blocked, 1", "Ready to merge, 1", "Snoozed, 1"]);
    expect(container.textContent).toContain("5 waiting");
    const escalated = card("Merge the payments change");
    expect(escalated?.textContent).toContain("Escalated");
    expect(escalated?.textContent).toContain("Needs maintainer");
    expect(escalated?.textContent).toContain("@acme/payments");
    expect(escalated?.textContent).toContain("waiting 26h");
    expect(escalated?.textContent).toContain("Move card capture to the new API · acme/web");
    expect(card("Use the new welcome copy")?.textContent).toMatch(/Back at/);
  });

  it("disables answers the caller cannot give and says why", async () => {
    const { api, calls } = fakeApi();
    await render(api);
    const escalated = card("Merge the payments change");
    const merge = buttonIn(escalated, "merge");
    expect(merge?.disabled).toBe(true);
    expect(escalated?.textContent).toContain("Needs a member of @acme/payments.");
    expect(buttonIn(escalated, "Snooze for 1 hour")).toBeUndefined();
    expect(buttonIn(escalated, "Escalate")).toBeUndefined();
    await click(merge);
    expect(calls.filter(call => call.startsWith("resolve"))).toEqual([]);
  });

  it("answers, snoozes, escalates and approves, then reads the inbox again", async () => {
    const { api, calls } = fakeApi();
    await render(api);
    const held = card("The run spent its $40.00 budget");
    await click(buttonIn(held, "raise"));
    await click(buttonIn(card("The run spent its $40.00 budget"), "Snooze for 4 hours"));
    await click(buttonIn(card("The run spent its $40.00 budget"), "Escalate"));
    await click(buttonIn(card("Blueprint is waiting"), "Approve Blueprint"));
    expect(calls).toEqual([
      "inbox:",
      "resolve:d-budget:raise",
      "inbox:",
      "snooze:d-budget:2026-12-06T13:00:00.000Z",
      "inbox:",
      "escalate:d-budget",
      "inbox:",
      "approve:run-onboarding:rev-7:9f2c4e",
      "inbox:",
    ]);
  });

  it("opens the pull request and the proof of an attested task", async () => {
    const { api } = fakeApi();
    const opened: string[] = [];
    await render(api, taskId => opened.push(taskId));
    const ready = card("Pull request #412 is attested");
    await click(buttonIn(ready, "Open pull request"));
    expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/acme/web/pull/412");
    await click(buttonIn(ready, "Proof"));
    expect(opened).toEqual(["t-receipts"]);
  });

  it("keeps a failed action on its card", async () => {
    const { api } = fakeApi();
    api.factoryDecisionEscalate = vi.fn(async () => { throw new Error("Bridge is offline"); });
    await render(api);
    await click(buttonIn(card("The run spent its $40.00 budget"), "Escalate"));
    expect(card("The run spent its $40.00 budget")?.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  });

  it("has an empty state, and says when the inbox cannot be read", async () => {
    await render(fakeApi({ cards: [] }).api);
    expect(container.textContent).toContain("Nothing is waiting on you");
    expect(q("section section")).toBeNull();

    const { api } = fakeApi();
    api.factoryInbox = vi.fn(async () => { throw new Error("daemon gone"); });
    act(() => root.unmount());
    root = createRoot(container);
    await render(api);
    expect(q('[role="alert"]')?.textContent).toBeTruthy();
  });
});
