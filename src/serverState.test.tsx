// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBridgeServerState } from "./serverState";

const { readModelSetup, attachment } = vi.hoisted(() => ({
  readModelSetup: vi.fn(),
  attachment: { handler: undefined as undefined | (() => void) },
}));
vi.mock("./api", () => ({ bridgeApi: {
  health: async () => ({}), modelSetup: readModelSetup,
  onBackendAttached: (handler: () => void) => { attachment.handler = handler; return () => { attachment.handler = undefined; }; },
} }));
let client: QueryClient;
let root: Root;
let host: HTMLDivElement;
let state: ReturnType<typeof useBridgeServerState>;
function Observer() {
  const current = useBridgeServerState();
  // Hand the hook to the test once React commits, never from render itself.
  useLayoutEffect(() => { state = current; });
  return null;
}
async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: 30_000, refetchOnWindowFocus: false } } });
  readModelSetup.mockReset().mockImplementation(async () => ({}));
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}><Observer /></QueryClientProvider>));
});
afterEach(() => {
  act(() => root.unmount()); client.clear(); host.remove(); vi.useRealTimers();
});

it("reads model setup again when a daemon attaches after the first read failed", async () => {
  act(() => root.unmount());
  client.clear();
  readModelSetup.mockReset()
    .mockImplementationOnce(async () => { throw "The Bridge daemon is unreachable"; })
    .mockImplementation(async () => ({ complete: true }));
  root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}><Observer /></QueryClientProvider>));
  await tick(10);
  expect(state.modelSetupError).toBe("The Bridge daemon is unreachable");
  expect(state.modelSetup).toBeUndefined();
  await act(async () => { attachment.handler?.(); });
  await tick(10);
  expect(readModelSetup).toHaveBeenCalledTimes(2);
  expect(state.modelSetup).toEqual({ complete: true });
  expect(state.modelSetupError).toBeNull();
});
