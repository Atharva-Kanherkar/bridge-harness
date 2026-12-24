// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVoiceConfig } from "./useVoiceConfig";

const mocks = vi.hoisted(() => ({ voiceConfigGet: vi.fn() }));
vi.mock("./api", () => ({ bridgeApi: mocks }));

let root: Root;
let current: ReturnType<typeof useVoiceConfig>;
function Harness() {
  const value = useVoiceConfig();
  useLayoutEffect(() => { current = value; });
  return null;
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  mocks.voiceConfigGet.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  root = createRoot(document.createElement("div"));
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); vi.restoreAllMocks(); });

it("reads the settings again when the first read fails at launch", async () => {
  mocks.voiceConfigGet.mockRejectedValueOnce(new Error("daemon not reachable")).mockResolvedValue({ provider: "cloud" });
  await act(async () => root.render(<Harness />));
  expect(current[0]).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(current[0]).toEqual({ provider: "cloud" });
  expect(vi.getTimerCount()).toBe(0);
});

it("stops after its retries, and an explicit refresh starts over", async () => {
  mocks.voiceConfigGet.mockRejectedValue(new Error("daemon not reachable"));
  await act(async () => root.render(<Harness />));
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(mocks.voiceConfigGet).toHaveBeenCalledTimes(6);
  mocks.voiceConfigGet.mockResolvedValue({ provider: "local" });
  await act(async () => { current[1](); await Promise.resolve(); });
  expect(current[0]).toEqual({ provider: "local" });
});

it("ignores an older answer that arrives after a newer one", async () => {
  let resolveOld!: (value: unknown) => void;
  mocks.voiceConfigGet.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; })).mockResolvedValue({ provider: "cloud" });
  await act(async () => root.render(<Harness />));
  await act(async () => { current[1](); await Promise.resolve(); });
  await act(async () => { resolveOld({ provider: "local" }); await Promise.resolve(); });
  expect(current[0]).toEqual({ provider: "cloud" });
});

it("leaves no retry behind after unmounting", async () => {
  mocks.voiceConfigGet.mockRejectedValue(new Error("daemon not reachable"));
  await act(async () => root.render(<Harness />));
  await act(async () => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
});
