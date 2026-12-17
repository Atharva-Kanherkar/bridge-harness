// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import * as codexUpdateModule from "./codexUpdate";
import type { Health } from "./types";
import { type CodexUpdate, useCodexUpdate } from "./useCodexUpdate";

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

function healthWithCodex(version: string): Health {
  return { adapters: [{ id: "codex", version }] } as unknown as Health;
}

describe("useCodexUpdate", () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: CodexUpdate;
  let setError: ReturnType<typeof vi.fn<(message: string | undefined) => void>>;
  let invalidateHealth: ReturnType<typeof vi.fn<() => void>>;

  function Probe({ installed }: { installed: string | undefined }) {
    current = useCodexUpdate({ installed, setError, invalidateHealth });
    return null;
  }

  async function mount(installed: string | undefined) {
    await act(async () => { root.render(<Probe installed={installed} />); });
    await settle();
  }

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setError = vi.fn<(message: string | undefined) => void>();
    invalidateHealth = vi.fn<() => void>();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("shows the notice when a newer stable Codex exists", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue("0.60.0");
    await mount("codex-cli 0.58.0");
    expect(current.latest).toBe("0.60.0");
    expect(current.notice).toBe(true);
  });

  it("stays quiet when Codex is current", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue("0.58.0");
    await mount("codex-cli 0.58.0");
    expect(current.notice).toBe(false);
  });

  it("does not ask the release feed without a usable installed version", async () => {
    const feed = vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue("0.60.0");
    await mount(undefined);
    await mount("unknown");
    expect(feed).not.toHaveBeenCalled();
    expect(current.notice).toBe(false);
  });

  it("start clears the error and the notice, and opens the dialog", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue("0.60.0");
    await mount("0.58.0");
    await act(async () => current.start());
    expect(setError).toHaveBeenCalledWith(undefined);
    expect(current.notice).toBe(false);
    expect(current.prompt).toBe(true);
  });

  it("reports success when the refreshed runtime runs a new Codex", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue(undefined);
    vi.spyOn(bridgeApi, "installCodexUpdate").mockResolvedValue();
    vi.spyOn(bridgeApi, "refreshModelCatalogs").mockResolvedValue(healthWithCodex("0.60.0"));
    await mount("0.58.0");
    await act(async () => current.start());
    await act(async () => { await current.confirm(); });
    expect(invalidateHealth).toHaveBeenCalledOnce();
    expect(current.success).toBe(true);
    expect(current.prompt).toBe(false);
    expect(current.phase).toBeNull();
    await act(async () => current.dismissSuccess());
    expect(current.success).toBe(false);
  });

  it("explains when the installer finished but the old Codex still runs", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue(undefined);
    vi.spyOn(bridgeApi, "installCodexUpdate").mockResolvedValue();
    vi.spyOn(bridgeApi, "refreshModelCatalogs").mockResolvedValue(healthWithCodex("0.58.0"));
    await mount("0.58.0");
    await act(async () => { await current.confirm(); });
    expect(setError).toHaveBeenLastCalledWith(expect.stringContaining("still uses 0.58.0"));
    expect(current.success).toBe(false);
  });

  it("prefixes an install failure and closes the dialog", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue(undefined);
    vi.spyOn(bridgeApi, "installCodexUpdate").mockRejectedValue(new Error("network down"));
    const refresh = vi.spyOn(bridgeApi, "refreshModelCatalogs");
    await mount("0.58.0");
    await act(async () => current.start());
    await act(async () => { await current.confirm(); });
    expect(setError).toHaveBeenLastCalledWith("Codex update failed: network down");
    expect(refresh).not.toHaveBeenCalled();
    expect(current.prompt).toBe(false);
    expect(current.phase).toBeNull();
  });

  it("reports a refresh failure after a finished install", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue(undefined);
    vi.spyOn(bridgeApi, "installCodexUpdate").mockResolvedValue();
    vi.spyOn(bridgeApi, "refreshModelCatalogs").mockRejectedValue(new Error("probe stuck"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mount("0.58.0");
    await act(async () => { await current.confirm(); });
    expect(setError).toHaveBeenLastCalledWith(expect.stringContaining("could not refresh its runtime"));
    expect(current.phase).toBeNull();
  });

  it("ignores a second confirm while an update runs", async () => {
    vi.spyOn(codexUpdateModule, "latestCodexVersion").mockResolvedValue(undefined);
    let finishInstall: () => void = () => {};
    const install = vi.spyOn(bridgeApi, "installCodexUpdate").mockImplementation(() => new Promise<void>(resolve => { finishInstall = resolve; }));
    vi.spyOn(bridgeApi, "refreshModelCatalogs").mockResolvedValue(healthWithCodex("0.60.0"));
    await mount("0.58.0");
    let first: Promise<void> = Promise.resolve();
    await act(async () => { first = current.confirm(); });
    expect(current.phase).toBe("installing");
    await act(async () => { await current.confirm(); });
    expect(install).toHaveBeenCalledOnce();
    await act(async () => { finishInstall(); await first; });
    expect(current.success).toBe(true);
  });
});
