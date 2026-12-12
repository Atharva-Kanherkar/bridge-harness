// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFY_EVENT, PERMISSION_EVENT, PERMISSION_REQUEST_EVENT, TEST_BANNER } from "./nativeNotify";
import { useBannerPermission } from "./useBannerPermission";

type Listener = (event: { payload: unknown }) => void;
const listeners = vi.hoisted(() => new Map<string, Listener>());
const emit = vi.hoisted(() => vi.fn(async (_event: string, _payload?: unknown) => undefined));
const unlisten = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  emit,
  listen: vi.fn(async (event: string, handler: Listener) => {
    listeners.set(event, handler);
    return unlisten;
  }),
}));

let root: Root | undefined;
let host: HTMLDivElement | undefined;
type Banners = ReturnType<typeof useBannerPermission>;
let seen: Banners[] = [];
const latest = () => seen[seen.length - 1]!;

function Probe({ into }: { into: Banners[] }) {
  into.push(useBannerPermission());
  return null;
}

async function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root?.render(<Probe into={seen} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

function setTauri(enabled: boolean) {
  if (enabled) Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  else Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  listeners.clear();
  emit.mockClear();
  unlisten.mockClear();
  seen = [];
  setTauri(true);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  setTauri(false);
});

describe("useBannerPermission", () => {
  it("asks the shell on mount without prompting, and shows its answer", async () => {
    await mount();
    expect(emit).toHaveBeenCalledWith(PERMISSION_REQUEST_EVENT, { ask: false });
    expect(latest().permission).toBeNull();
    await act(async () => { listeners.get(PERMISSION_EVENT)!({ payload: { status: "off", appName: "Bridge (dev)" } }); });
    expect(latest().permission).toEqual({ status: "off", appName: "Bridge (dev)" });
    await act(async () => { listeners.get(PERMISSION_EVENT)!({ payload: { status: "nonsense" } }); });
    expect(latest().permission, "an unknown answer keeps the last one").toEqual({ status: "off", appName: "Bridge (dev)" });
  });

  it("asks again when the window comes back, as from System Settings", async () => {
    await mount();
    emit.mockClear();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(emit).toHaveBeenCalledWith(PERMISSION_REQUEST_EVENT, { ask: false });
  });

  it("prompts, opens System Settings and sends a test banner through the shell", async () => {
    await mount();
    emit.mockClear();
    await act(async () => { latest().ask(); });
    await act(async () => { latest().openSettings(); });
    await act(async () => { latest().sendTest(); });
    expect(emit.mock.calls).toEqual([
      [PERMISSION_REQUEST_EVENT, { ask: true }],
      [PERMISSION_REQUEST_EVENT, { openSettings: true }],
      [NOTIFY_EVENT, TEST_BANNER],
    ]);
  });

  it("stops listening when unmounted", async () => {
    await mount();
    await act(async () => { root?.unmount(); });
    root = undefined;
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("does nothing outside the desktop shell", async () => {
    setTauri(false);
    await mount();
    expect(emit).not.toHaveBeenCalled();
    expect(latest().permission).toBeNull();
  });
});
