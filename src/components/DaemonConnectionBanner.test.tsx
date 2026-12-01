// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnectionBanner, INCOMPATIBLE_COPY, RECONNECTED_COPY, RECONNECTING_COPY, UNAUTHORIZED_COPY } from "./DaemonConnectionBanner";
import { reportDaemonCallFailure, reportDaemonCallSuccess, reportWebDaemonStatus, resetDaemonConnection } from "../daemonConnection";

async function mount() {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<DaemonConnectionBanner />));
  return { container, unmount: () => act(async () => root.unmount()) };
}
const region = (container: HTMLElement) => container.querySelector('[role="status"]')!;

beforeEach(() => resetDaemonConnection());
afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ""; });

describe("DaemonConnectionBanner", () => {
  it("keeps an empty status region while connected", async () => {
    const view = await mount();
    expect(region(view.container).textContent).toBe("");
    expect(view.container.querySelector('[data-slot="alert"]')).toBeNull();
    await view.unmount();
  });

  it("says it is reconnecting inside the one status region, and clears after a success", async () => {
    const view = await mount();
    await act(async () => reportDaemonCallFailure("The Bridge daemon is not reachable; still reconnecting"));
    expect(region(view.container).textContent).toBe(RECONNECTING_COPY);
    expect(view.container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => reportDaemonCallSuccess());
    expect(view.container.querySelector('[data-slot="alert"]')).toBeNull();
    await view.unmount();
  });

  it("announces the return for about four seconds, then empties", async () => {
    vi.useFakeTimers();
    const view = await mount();
    await act(async () => reportDaemonCallFailure("The Bridge daemon connection was lost; reconnecting"));
    await act(async () => reportDaemonCallSuccess());
    expect(region(view.container).textContent).toBe(RECONNECTED_COPY);
    expect(region(view.container).querySelector(".sr-only")).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(region(view.container).textContent).toBe("");
    await view.unmount();
  });

  it("does not announce a return that was never preceded by a banner, and clears its timer on unmount", async () => {
    vi.useFakeTimers();
    const view = await mount();
    await act(async () => reportDaemonCallSuccess());
    expect(region(view.container).textContent).toBe("");
    await act(async () => reportDaemonCallFailure("The Bridge daemon is not reachable; still reconnecting"));
    await act(async () => reportDaemonCallSuccess());
    await view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("explains an unauthorized link, with the command as code", async () => {
    const view = await mount();
    await act(async () => reportWebDaemonStatus({ state: "refused", message: "no", cause: "unauthorized" }));
    expect(region(view.container).textContent).toBe(UNAUTHORIZED_COPY);
    const code = region(view.container).querySelector("code")!;
    expect(code.textContent).toBe("bun run web:link");
    // The description stacks its children, so the sentence must be one child.
    expect(code.parentElement?.tagName).toBe("P");
    expect(code.parentElement?.textContent).toBe(UNAUTHORIZED_COPY);
    expect(code.parentElement?.parentElement?.children).toHaveLength(1);
    await view.unmount();
  });

  it("explains an incompatible protocol, and keeps it through a reconnecting status", async () => {
    const view = await mount();
    await act(async () => reportWebDaemonStatus({ state: "refused", message: "no", cause: "incompatible_protocol" }));
    await act(async () => reportWebDaemonStatus({ state: "reconnecting", reason: "closed" }));
    expect(region(view.container).textContent).toBe(INCOMPATIBLE_COPY);
    await view.unmount();
  });
});
