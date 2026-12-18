// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTranscriptWindow } from "./transcriptWindow";

function Probe({ total, sessionKey = "session", ready = true, full = false, keys }: {
  total: number;
  sessionKey?: string;
  ready?: boolean;
  full?: boolean;
  keys?: readonly string[];
}) {
  const { start, instantBefore } = useTranscriptWindow(total, sessionKey, full, ready, keys && (index => keys[index]));
  return <div data-start={start} data-instant={instantBefore} />;
}

const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `row-${from + index}`);

describe("useTranscriptWindow", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    container.remove();
    vi.useRealTimers();
  });

  const start = () => Number((container.firstElementChild as HTMLElement).dataset.start);
  const instant = () => Number((container.firstElementChild as HTMLElement).dataset.instant);

  it("opens on the newest rows", () => {
    act(() => root!.render(<Probe total={1500} />));
    expect(start()).toBe(1500 - 32);
    expect(instant()).toBe(1500 - 32);
  });

  it("keeps showing the newest rows when a rewind shrinks the branch", () => {
    act(() => root!.render(<Probe total={1500} />));
    expect(start()).toBe(1468);
    act(() => root!.render(<Probe total={100} />));
    expect(start()).toBe(68);
  });

  it("mounts everything once a chat is short enough", () => {
    act(() => root!.render(<Probe total={120} />));
    expect(start()).toBe(88);
    act(() => root!.render(<Probe total={20} />));
    expect(start()).toBe(0);
  });

  it("does not seed from the previous chat's rows while the forest catches up", () => {
    act(() => root!.render(<Probe total={10} sessionKey="a" />));
    expect(start()).toBe(0);

    act(() => root!.render(<Probe total={10} sessionKey="b" ready={false} />));
    expect(start()).toBe(0);

    act(() => root!.render(<Probe total={300} sessionKey="b" />));
    expect(start()).toBe(268);
  });

  it("drains hydration to the first row after a shrink past the stored start", async () => {
    act(() => root!.render(<Probe total={600} sessionKey="b" />));
    expect(start()).toBe(568);
    act(() => root!.render(<Probe total={200} sessionKey="b" />));
    expect(start()).toBe(168);

    for (let guard = 0; start() > 0 && guard < 100; guard += 1) {
      await act(async () => { vi.advanceTimersByTime(16); });
    }
    expect(start()).toBe(0);
  });

  it("keeps the old window on the mismatch commit when the next chat opens full", () => {
    act(() => root!.render(<Probe total={600} sessionKey="a" />));
    expect(start()).toBe(568);

    act(() => root!.render(<Probe total={600} sessionKey="b" ready={false} full />));
    expect(start()).toBe(568);

    act(() => root!.render(<Probe total={300} sessionKey="b" full />));
    expect(start()).toBe(0);
  });

  it("keeps the opening boundary fixed when the tail grows", () => {
    act(() => root!.render(<Probe total={300} />));
    expect(instant()).toBe(268);
    act(() => root!.render(<Probe total={340} />));
    expect(instant()).toBe(268);
  });

  it("keeps the mounted rows when the full window arrives above a first page", async () => {
    const page = rows(880, 1000);
    act(() => root!.render(<Probe total={page.length} keys={page} />));
    expect(start()).toBe(88);
    await act(async () => { vi.advanceTimersByTime(16); });
    expect(start()).toBe(40);

    const whole = rows(0, 1000);
    act(() => root!.render(<Probe total={whole.length} keys={whole} />));
    expect(start()).toBe(920);
    expect(instant()).toBe(88 + 880);

    await act(async () => { vi.advanceTimersByTime(16); });
    expect(start()).toBe(872);
  });

  it("follows its rows when the regrouped seam row changes key", () => {
    const page = ["seam-short", ...rows(901, 1000)];
    act(() => root!.render(<Probe total={page.length} keys={page} />));
    expect(start()).toBe(68);
    const whole = [...rows(0, 900), "seam-long", ...rows(901, 1000)];
    act(() => root!.render(<Probe total={whole.length} keys={whole} />));
    expect(start()).toBe(68 + 900);
  });

  it("keeps the same rows when the oldest rows leave a full window", () => {
    const before = rows(0, 1500);
    act(() => root!.render(<Probe total={before.length} keys={before} />));
    expect(start()).toBe(1468);
    const after = rows(2, 1502);
    act(() => root!.render(<Probe total={after.length} keys={after} />));
    expect(start()).toBe(1466);
  });

  it("leaves the start alone when none of its rows survived", () => {
    act(() => root!.render(<Probe total={200} keys={rows(0, 200)} />));
    expect(start()).toBe(168);
    act(() => root!.render(<Probe total={200} keys={rows(5000, 5200)} />));
    expect(start()).toBe(168);
  });

  it("keeps a forced full window at the head when rows arrive above", () => {
    act(() => root!.render(<Probe total={100} keys={rows(900, 1000)} full />));
    expect(start()).toBe(0);
    act(() => root!.render(<Probe total={1000} keys={rows(0, 1000)} full />));
    expect(start()).toBe(0);
  });
});
