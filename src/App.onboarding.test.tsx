// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { reportDaemonCallFailure, reportDaemonCallSuccess, resetDaemonConnection } from "./daemonConnection";

describe("fresh-install agent onboarding", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, String(value)),
      },
    });
    vi.spyOn(bridgeApi, "state").mockResolvedValue({ projects: [], workspaces: [], sessions: [], events: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetDaemonConnection();
    vi.restoreAllMocks();
  });

  it("opens agent discovery before the normal empty workspace", async () => {
    await act(async () => {
      root.render(<App />);
      await new Promise(resolve => setTimeout(resolve, 30));
    });

    expect(container.textContent).toContain("Which coding agents do you want to use?");
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).not.toContain("Your workspace, ready");
  });

  it("shows the connection banner on the setup screen, and clears it when the service answers", async () => {
    await act(async () => {
      root.render(<App />);
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    const sentence = "Reconnecting to Bridge's background service. A message you send now can fail until the connection is back.";
    const region = container.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.closest(".fixed")?.className).toContain("pointer-events-none");
    // Order matters: the setup screen's <main> and the banner wrapper are both z-50, and the later sibling paints on top.
    const main = container.querySelector("main")!;
    expect(main.compareDocumentPosition(region!.closest(".fixed")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.textContent).not.toContain(sentence);

    await act(async () => reportDaemonCallFailure("The Bridge daemon is not reachable; still reconnecting"));
    expect(container.textContent).toContain(sentence);
    expect(container.textContent).toContain("Which coding agents do you want to use?");
    expect(container.querySelector('[data-slot="alert"]')?.className).toContain("pointer-events-auto");

    await act(async () => reportDaemonCallSuccess());
    expect(container.textContent).not.toContain(sentence);
  });
});
