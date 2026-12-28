// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import type { PrewarmChatParams } from "./protocol/generated/protocol";
import { PREWARM_DEBOUNCE_MS, PREWARM_TOUCH_MS, useChatPrewarm, type ChatPrewarm, type ChatPrewarmRequest } from "./useChatPrewarm";

// The draft lifecycle's timing rules on their own, with fake timers
// (testing/perf-prewarm-claude-launch.md, F7 to F10 and the races the App
// tests cannot pin).

let container: HTMLDivElement;
let root: Root;
let hook: ChatPrewarm;
const expose = (value: ChatPrewarm) => { hook = value; };

function Probe({ open, request, onHook }: { open: boolean; request: ChatPrewarmRequest | null | undefined; onHook: (value: ChatPrewarm) => void }) {
  const prewarm = useChatPrewarm(open, request);
  useEffect(() => onHook(prewarm), [onHook, prewarm]);
  return null;
}

const claude: ChatPrewarmRequest = {
  workspaceId: "demo-1",
  overrides: { model: { harness: "claude", model: "sonnet" } },
  expectedRevision: { application: 1, project: 0 },
};

function render(open: boolean, request: ChatPrewarmRequest | null | undefined) {
  act(() => root.render(<Probe open={open} request={request} onHook={expose} />));
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function host() {
  let next = 0;
  const prewarm = vi.spyOn(bridgeApi, "prewarmChat")
    .mockImplementation(async (params: PrewarmChatParams) => ({ outcome: "warming", reservedId: params.reservedId ?? `reserved-${++next}` }));
  const cancel = vi.spyOn(bridgeApi, "cancelChatPrewarm").mockResolvedValue({ cancelled: true });
  return { prewarm, cancel };
}

describe("useChatPrewarm", () => {
  it("does nothing until armed", async () => {
    const { prewarm } = host();
    render(true, claude);
    await advance(PREWARM_TOUCH_MS * 2);
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("F2: the first call goes out as soon as the draft is armed and resolved", async () => {
    const { prewarm } = host();
    render(true, undefined);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).not.toHaveBeenCalled();
    render(true, claude);
    await advance(0);
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it("F2: a draft that changes in the same click as it is armed is asked for once, as changed", async () => {
    const { prewarm } = host();
    render(true, claude);
    act(() => hook.arm());
    render(true, { ...claude, workspaceId: "demo-2" });
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm.mock.calls[0][0].workspaceId).toBe("demo-2");
  });

  it("F4: a burst of changes inside the debounce is one call with the last settings", async () => {
    const { prewarm } = host();
    render(true, claude);
    act(() => hook.arm());
    await advance(0);
    expect(prewarm).toHaveBeenCalledTimes(1);
    for (const model of ["opus", "haiku", "fable"]) {
      render(true, { ...claude, overrides: { model: { harness: "claude", model } } });
      await advance(PREWARM_DEBOUNCE_MS - 100);
    }
    expect(prewarm).toHaveBeenCalledTimes(1);
    await advance(100);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1][0].overrides.model?.model).toBe("fable");
    expect(prewarm.mock.calls[1][0].reservedId).toBe("reserved-1");
  });

  it("F10: typing for 2.5 minutes touches twice; no typing, no touch", async () => {
    const { prewarm } = host();
    render(true, claude);
    act(() => hook.touch());
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);
    for (let second = 0; second < 150; second++) {
      act(() => hook.touch());
      await advance(1_000);
    }
    expect(prewarm).toHaveBeenCalledTimes(3);
    expect(prewarm.mock.calls.slice(1).every(([params]) => params.reservedId === "reserved-1")).toBe(true);
    await advance(PREWARM_TOUCH_MS * 3);
    expect(prewarm, "no typing, no touch").toHaveBeenCalledTimes(3);
  });

  it("F7: the draft closing (another chat selected) cancels once", async () => {
    const { cancel } = host();
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    render(false, claude);
    await advance(10);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("reserved-1");
    act(() => root.unmount());
    root = createRoot(container);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("F7: a closed draft is not armed when it opens again", async () => {
    const { prewarm } = host();
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    render(false, claude);
    render(true, claude);
    await advance(PREWARM_DEBOUNCE_MS * 2);
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it("F9: an ineligible draft (a carry) cancels and calls nothing; resolving holds", async () => {
    const { prewarm, cancel } = host();
    render(true, undefined);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS * 2);
    expect(prewarm, "nothing while the settings resolve").not.toHaveBeenCalled();
    render(true, claude);
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);
    render(true, undefined);
    await advance(PREWARM_DEBOUNCE_MS);
    expect(cancel, "a re-resolve does not cancel").not.toHaveBeenCalled();
    render(true, null);
    await advance(10);
    expect(cancel).toHaveBeenCalledWith("reserved-1");
    await advance(PREWARM_DEBOUNCE_MS * 2);
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it("an answer that lands after the draft closed is released at once", async () => {
    let answer: (value: { outcome: "warming"; reservedId: string }) => void = () => undefined;
    vi.spyOn(bridgeApi, "prewarmChat").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const cancel = vi.spyOn(bridgeApi, "cancelChatPrewarm").mockResolvedValue({ cancelled: true });
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    render(false, claude);
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => answer({ outcome: "warming", reservedId: "late" }));
    expect(cancel).toHaveBeenCalledWith("late");
  });

  it("an answer that lands after Send is released, and the Send carried none", async () => {
    let answer: (value: { outcome: "warming"; reservedId: string }) => void = () => undefined;
    vi.spyOn(bridgeApi, "prewarmChat").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const cancel = vi.spyOn(bridgeApi, "cancelChatPrewarm").mockResolvedValue({ cancelled: true });
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    let sent: string | undefined = "unset";
    act(() => { sent = hook.consume(); });
    expect(sent).toBeUndefined();
    await act(async () => answer({ outcome: "warming", reservedId: "late" }));
    expect(cancel).toHaveBeenCalledWith("late");
  });

  it("one call at a time: a change during a call goes out after it, under the same reservation", async () => {
    const answers: Array<() => void> = [];
    const prewarm = vi.spyOn(bridgeApi, "prewarmChat").mockImplementation((params: PrewarmChatParams) =>
      new Promise(resolve => answers.push(() => resolve({ outcome: "warming", reservedId: params.reservedId ?? "reserved-1" }))));
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    render(true, { ...claude, overrides: { model: { harness: "claude", model: "opus" } } });
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);
    await act(async () => answers[0]());
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1][0]).toMatchObject({ reservedId: "reserved-1", overrides: { model: { model: "opus" } } });
  });

  it("a failed Send takes the reservation back", async () => {
    const { prewarm } = host();
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    let id: string | undefined;
    act(() => { id = hook.consume(); });
    expect(id).toBe("reserved-1");
    act(() => hook.restore(id));
    render(true, { ...claude, overrides: { model: { harness: "claude", model: "opus" } } });
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1][0].reservedId).toBe("reserved-1");
  });

  it("a consumed reservation is dropped, so the next call asks for a new one", async () => {
    const prewarm = vi.spyOn(bridgeApi, "prewarmChat")
      .mockResolvedValueOnce({ outcome: "warming", reservedId: "reserved-1" })
      .mockResolvedValueOnce({ outcome: "skipped", reason: "consumed" })
      .mockResolvedValue({ outcome: "warming", reservedId: "reserved-2" });
    render(true, claude);
    act(() => hook.arm());
    await advance(PREWARM_DEBOUNCE_MS);
    render(true, { ...claude, overrides: { model: { harness: "claude", model: "opus" } } });
    await advance(PREWARM_DEBOUNCE_MS);
    render(true, { ...claude, overrides: { model: { harness: "claude", model: "haiku" } } });
    await advance(PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(3);
    expect(prewarm.mock.calls[2][0]).not.toHaveProperty("reservedId");
  });
});
