// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DaemonConnectionBanner, REFUSED_COPY, RECONNECTING_COPY } from "./DaemonConnectionBanner";
import { reportDaemonCallFailure, reportDaemonCallSuccess, reportWebDaemonStatus, resetDaemonConnection } from "../daemonConnection";

async function mount() {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<DaemonConnectionBanner />));
  return { container, unmount: () => act(async () => root.unmount()) };
}

beforeEach(() => resetDaemonConnection());
afterEach(() => { document.body.innerHTML = ""; });

describe("DaemonConnectionBanner", () => {
  it("is absent while connected", async () => {
    const view = await mount();
    expect(view.container.textContent).toBe("");
    await view.unmount();
  });

  it("says it is reconnecting, as a status, and clears after a success", async () => {
    const view = await mount();
    await act(async () => reportDaemonCallFailure("The Bridge daemon is not reachable; still reconnecting"));
    const banner = view.container.querySelector('[role="status"]');
    expect(banner?.textContent).toBe(RECONNECTING_COPY);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => reportDaemonCallSuccess());
    expect(view.container.textContent).toBe("");
    await view.unmount();
  });

  it("says the link was refused", async () => {
    const view = await mount();
    await act(async () => reportWebDaemonStatus({ state: "refused", message: "unauthorized" }));
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe(REFUSED_COPY);
    await view.unmount();
  });
});
