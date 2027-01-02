// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SetupProgress } from "../../../../shared/cloud-projects/setup-progress";
import { SetupCard } from "./SetupCard";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const step = (ms: number, words = "") => ({ ms, words });
const progress = (more: Partial<SetupProgress>): SetupProgress => ({
  repo: "acme/storefront", began: 0, state: "ready", at: Date.now(), now: "clean", needs: [], signIn: null,
  steps: { computer: step(16_000), read: step(30_000), install: step(190_000, "System packages"), test: step(60_000), clean: step(164_000) },
  ...more,
});
const show = (given: SetupProgress, left = false) => act(() => root.render(<SetupCard run={{ progress: given, calls: {}, left }} />));
const button = (start: string) => container.querySelector<HTMLButtonElement>(`button[aria-label^="${start}"]`);

describe("SetupCard", () => {
  it("is one line in a chat that was set up before, and opens again", () => {
    show(progress({}));
    expect(container.textContent).toContain("Ready");
    expect(button("Install")?.closest("[inert]")).not.toBeNull();
    act(() => button("Show the steps, 7 min in all")!.click());
    expect(button("Install")?.closest("[inert]")).toBeNull();
    act(() => button("Show less")!.click());
    expect(button("Show the steps")).not.toBeNull();
  });

  it("keeps the steps open for a moment when the setup ends in front of the person", () => {
    show(progress({ state: "working" }));
    show(progress({}));
    expect(button("Show the steps")).toBeNull();
    act(() => vi.advanceTimersByTime(3_000));
    expect(button("Show the steps")).not.toBeNull();
  });

  it("asks for nothing once the chat has gone on with something else", () => {
    const unsaved = progress({ state: "waiting", now: "test" });
    show(unsaved);
    expect(container.textContent).toContain("Needs you");
    show(unsaved, true);
    expect(container.textContent).not.toContain("Needs you");
    expect(container.textContent).not.toContain("Setting up");
  });

  it("does not call a key skipped that nobody was asked about before the end", () => {
    show(progress({ needs: [{ kind: "key", name: "MAIL_API_KEY", optional: false, state: "open" }] }));
    expect(button("Keys and websites")?.getAttribute("aria-label")).toBe("Keys and websites, done, Not given");
  });

  it("counts while it works, and stands still once it was stopped", () => {
    const { computer, read } = progress({}).steps;
    const begun = { now: "install" as const, steps: { computer, read, install: step(0, "System packages") } };
    show(progress({ state: "working", ...begun }));
    act(() => vi.advanceTimersByTime(5_000));
    expect(button("Install")?.getAttribute("aria-label")).toBe("Install, running, 5 sec");
    show(progress({ state: "stopped", ...begun, steps: { ...begun.steps, install: step(5_000, "System packages") } }));
    act(() => vi.advanceTimersByTime(5_000));
    expect(button("Install")?.getAttribute("aria-label")).toBe("Install, stopped, 5 sec");
    expect(container.textContent).toContain("Stopped");
    expect(button("Start and test")?.disabled).toBe(true);
  });
});
