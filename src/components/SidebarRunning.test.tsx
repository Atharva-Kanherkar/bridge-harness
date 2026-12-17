// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewJob } from "../protocol/generated/protocol";
import type { Session } from "../types";
import type { RunningChat } from "../sidebarRunning";
import { SidebarRunning } from "./SidebarRunning";

const NOW = Date.parse("2026-12-13T10:10:00.000Z");

const chat = (id: string, since: number): RunningChat => ({
  chat: { id, workspaceId: null, harness: "codex", label: id, title: id, status: "working", startedAt: null, activeTurnId: "turn", kind: "orchestrator" } as unknown as Session,
  since, turn: true, workers: 0, workersWaiting: 0, background: 0, needsYou: false, action: null,
});

const review = (id: string, startedAt: string, over: Partial<ReviewJob> = {}): ReviewJob => ({
  id, workspaceId: "w", number: 1493, headSha: "abc", status: "reviewing", trigger: "manual", postMode: "draft",
  harnesses: ["claude", "codex"], findingCounts: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 },
  createdAt: startedAt, startedAt, prTitle: "Restyle the browser pane", ...over,
});

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(props: Partial<Parameters<typeof SidebarRunning>[0]>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<SidebarRunning rows={[]} onOpenSession={() => {}} {...props} />));
}

const order = () => [...host!.querySelectorAll<HTMLElement>("[data-running-row-frame], [data-review-row-frame]")]
  .map(row => row.dataset.runningRowFrame ?? `review:${row.dataset.reviewRowFrame}`);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

describe("SidebarRunning reviews", () => {
  it("lists a running review with its PR, timer and step, and counts it", () => {
    mount({ reviews: [review("job-1", "2026-12-13T10:08:30.000Z")] });
    const row = host!.querySelector<HTMLElement>('[data-review-row-frame="job-1"]')!;
    expect(row.textContent).toContain("#1493 Restyle the browser pane");
    expect(row.querySelector("[data-running-elapsed]")!.textContent).toBe("1:30");
    expect(row.querySelector('[data-review-step="reviewing"]')!.textContent).toBe("Reviewing");
    expect(host!.querySelector("[data-active-count]")!.textContent).toBe("1");
  });

  it("merges reviews with chats, newest run first", () => {
    mount({
      rows: [chat("new-chat", Date.parse("2026-12-13T10:09:00.000Z")), chat("old-chat", Date.parse("2026-12-13T10:00:00.000Z"))],
      reviews: [review("job-1", "2026-12-13T10:05:00.000Z")],
    });
    expect(order()).toEqual(["new-chat", "review:job-1", "old-chat"]);
    expect(host!.querySelector("[data-active-count]")!.textContent).toBe("3");
  });

  it("opens the review it names on click", () => {
    const onOpenReview = vi.fn();
    const job = review("job-1", "2026-12-13T10:05:00.000Z");
    mount({ reviews: [job], onOpenReview });
    act(() => host!.querySelector<HTMLButtonElement>('[data-review-row="job-1"]')!.click());
    expect(onOpenReview).toHaveBeenCalledWith(job);
  });
});
