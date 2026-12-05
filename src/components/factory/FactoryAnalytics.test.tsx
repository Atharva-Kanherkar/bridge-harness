// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsGetParams, AnalyticsGetResult } from "../../protocol/generated/protocol";
import { FactoryAnalytics, type AnalyticsApi } from "./FactoryAnalytics";
import { TEAM_NOW, analyticsFixture, emptyAnalytics } from "./teamFixture";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function fakeApi(result: AnalyticsGetResult = analyticsFixture()) {
  const calls: AnalyticsGetParams[] = [];
  const api: AnalyticsApi = { factoryAnalytics: vi.fn(async (params: AnalyticsGetParams) => { calls.push(params); return structuredClone(result); }) };
  return { api, calls };
}

async function settle() {
  await act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); });
}

async function render(api: AnalyticsApi) {
  act(() => root.render(<FactoryAnalytics api={api} now={() => TEAM_NOW} />));
  await settle();
}

const q = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === text);

describe("FactoryAnalytics", () => {
  it("shows the headline numbers for the last 30 days", async () => {
    const { api, calls } = fakeApi();
    await render(api);
    expect(calls).toEqual([{ since: "2026-11-06T09:00:00.000Z", repoId: undefined }]);
    const tiles = [...container.querySelectorAll('[aria-label="Headline numbers"] li')].map(tile => tile.textContent);
    expect(tiles).toEqual([
      "Cost per PR$14.40$86.40 over 6 pull requests",
      "First-pass rate63%Verified tasks attested on their first commit",
      "Holdout catch rate25%Commits a holdout failed while every gate passed",
      "Time to attested PR4h 15mMean, from Blueprint approval",
      "Attempts1.4Mean per started task",
    ]);
    expect(container.textContent).toContain("4 runs, 11 tasks, $86.40 and 4.2M tokens spent");
  });

  it("breaks spend down by stage and model and failures by dimension", async () => {
    const { api } = fakeApi();
    await render(api);
    const rows = (label: string) => [...container.querySelectorAll(`[aria-label="${label}"] tbody tr`)].map(row => [...row.querySelectorAll("td")].map(cell => cell.textContent));
    expect(rows("Spend by stage")[0]).toEqual(["Build", "$52.10", "2.9M", "38 turns"]);
    expect(rows("Spend by stage").map(row => row[0])).toEqual(["Build", "Verify", "Blueprint", "Shaping"]);
    expect(rows("Spend by model")[1]).toEqual(["openai/gpt-5.2-codex", "$26.20", "1.8M", "35 turns"]);
    const failures = rows("Failures by dimension");
    expect(failures).toHaveLength(9);
    expect(failures[0]).toEqual(["Gates and CI", "5"]);
    expect(failures[8]).toEqual(["Holdout scenarios", "2"]);
    const widest = q<HTMLElement>('[aria-label="Spend by stage"] tbody tr [aria-hidden] div');
    expect(widest?.style.width).toBe("100%");
  });

  it("refetches for another window and repository", async () => {
    const { api, calls } = fakeApi();
    await render(api);
    act(() => button("7 days")!.click());
    await settle();
    expect(calls.at(-1)).toEqual({ since: "2026-11-29T09:00:00.000Z", repoId: undefined });
    act(() => button("90 days")!.click());
    await settle();
    expect(calls.at(-1)?.since).toBe("2026-09-07T09:00:00.000Z");
  });

  it("has an empty state with dashes, and says when analytics cannot be read", async () => {
    await render(fakeApi(emptyAnalytics()).api);
    expect(container.textContent).toContain("No Factory runs in the last 30 days");
    expect(q('[aria-label="Headline numbers"]')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    const quiet = { ...analyticsFixture(), pullRequests: 0, costPerPrCents: null, firstPassRate: null, meanSecondsToAttested: null, failuresByDimension: [], spendByModel: [] };
    await render(fakeApi(quiet).api);
    expect(container.textContent).toContain("Cost per PR—");
    expect(container.textContent).toContain("No check failed.");
    expect(container.textContent).toContain("No metered turns.");

    act(() => root.unmount());
    root = createRoot(container);
    const { api } = fakeApi();
    api.factoryAnalytics = vi.fn(async () => { throw new Error("offline"); });
    await render(api);
    expect(q('[role="alert"]')?.textContent).toBeTruthy();
  });
});
