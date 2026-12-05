// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { EverywhereWorkSession } from "../protocol/generated/protocol";
import { MemorySessions } from "./MemorySessions";

let container: HTMLDivElement;
let root: Root;

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const SESSIONS: EverywhereWorkSession[] = [
  { id: "s1", name: "Acme October invoice", summary: "Confirmed the total to Tom.", namedBy: "model", startedAt: hoursAgo(0.5), endedAt: hoursAgo(0.2), minutes: 18, apps: ["Numbers", "Mail"], open: false },
  { id: "s2", name: "Refund flow for annual plans", summary: "Read PAY-19.", namedBy: "model", startedAt: hoursAgo(26), endedAt: hoursAgo(25), minutes: 61, apps: ["Safari"], open: false },
  { id: "s3", name: "Q2 planning notes", summary: "", namedBy: "heuristic", startedAt: hoursAgo(80), endedAt: hoursAgo(78), minutes: 120, apps: ["Notes"], open: false },
];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(bridgeApi, "listEverywhereSessions").mockImplementation(async query => ({
    sessions: SESSIONS.filter(session => !query || `${session.name} ${session.summary}`.toLowerCase().includes(query.toLowerCase())),
  }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function settle(ms = 0) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Memory → Sessions", () => {
  it("groups sessions by day with their apps and duration", async () => {
    await act(async () => { root.render(<MemorySessions onError={() => {}} />); });
    await settle();
    const days = [...container.querySelectorAll("section")].map(section => section.getAttribute("aria-label"));
    expect(days.length).toBeGreaterThanOrEqual(2);
    expect(days[0]).toMatch(/Today|Yesterday/);
    expect(container.textContent).toContain("Acme October invoice");
    expect(container.textContent).toContain("Numbers, Mail");
    expect(container.textContent).toContain("2 h");
  });

  it("searches and deletes one session", async () => {
    const remove = vi.spyOn(bridgeApi, "deleteEverywhereHistory").mockResolvedValue({ sessions: 1, activity: 4, assists: 0, samples: 0 });
    await act(async () => { root.render(<MemorySessions onError={() => {}} />); });
    await settle();
    await act(async () => { type(container.querySelector<HTMLInputElement>('input[aria-label="Search work sessions"]')!, "refund"); });
    await settle(260);
    expect(bridgeApi.listEverywhereSessions).toHaveBeenLastCalledWith("refund", 200);
    expect(container.textContent).toContain("Refund flow for annual plans");
    expect(container.textContent).not.toContain("Acme October invoice");
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Delete Refund flow for annual plans"]')!;
    await act(async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(remove).toHaveBeenCalledWith({ kind: "session", id: "s2" });
    expect(container.textContent).not.toContain("Refund flow for annual plans");
  });
});
