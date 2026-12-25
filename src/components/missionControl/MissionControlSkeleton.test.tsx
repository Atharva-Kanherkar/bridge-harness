// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "../../types";
import { SHOW_WORKER_CHATS_STORAGE_KEY } from "../../missionControlSettings";
import { MissionControlSkeleton } from "./MissionControlSkeleton";
import { MISSION_LAYOUT_KEY } from "./layout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = (id: string, status: Session["status"], extra: Partial<Session> = {}): Session => ({
  id, label: `Chat ${id}`, status, harness: "claude", kind: "chat", startedAt: "2026-01-01T00:00:00Z", ...extra,
} as Session);
const running = (count: number) => Array.from({ length: count }, (_, index) => session(`s${index}`, "working"));

let host: HTMLDivElement;
let root: Root;
let observers: ResizeObserverCallback[];
beforeEach(() => {
  localStorage.clear();
  observers = [];
  vi.stubGlobal("ResizeObserver", class { constructor(private callback: ResizeObserverCallback) {} observe() { observers.push(this.callback); } unobserve() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(sessions: Session[], size?: { width: number; height: number }) {
  act(() => root.render(<MissionControlSkeleton sessions={sessions} />));
  if (size) act(() => { for (const callback of observers) callback([{ contentRect: size } as ResizeObserverEntry], {} as ResizeObserver); });
}
const stage = () => host.querySelector<HTMLElement>("[data-skeleton-stage]");
const tiles = () => host.querySelectorAll<HTMLElement>("[data-skeleton-stage] > [data-skeleton-tile]");

describe("the Mission Control skeleton", () => {
  it("is one named, busy region on the board's canvas", () => {
    render(running(1));
    const region = host.querySelector('[role="status"]')!;
    expect(region.getAttribute("aria-label")).toBe("Opening Mission Control");
    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(region.parentElement!.className).toContain("bg-sidebar");
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it("draws chat tiles, not the generic list rows", () => {
    render(running(1));
    expect(host.querySelector("[data-skeleton-row]")).toBeNull();
    const [tile] = tiles();
    // a tile is a chat: a card header, a conversation, a composer.
    expect(tile.firstElementChild!.className).toContain("bg-card");
    expect(tile.lastElementChild!.querySelector(".bg-composer")).not.toBeNull();
  });

  it("draws one tile per running chat, on the board's grid", () => {
    render(running(1), { width: 1000, height: 700 });
    expect(tiles()).toHaveLength(1);
    expect(stage()!.dataset.cols).toBe("1");
    render(running(4), { width: 1000, height: 700 });
    expect(tiles()).toHaveLength(4);
    expect([stage()!.dataset.cols, stage()!.dataset.rows]).toEqual(["2", "2"]);
  });

  it("leaves out what the board leaves out: finished, worker and closed chats", () => {
    localStorage.setItem(MISSION_LAYOUT_KEY, JSON.stringify({ version: 2, order: [], pinnedSessionIds: [], dismissedSessionIds: ["closed"], expandedId: null, stageLimit: null }));
    render([session("live", "working"), session("done", "completed"), session("worker", "working", { parentSessionId: "live" }), session("closed", "working")], { width: 1000, height: 700 });
    expect(tiles()).toHaveLength(1);
    localStorage.setItem(SHOW_WORKER_CHATS_STORAGE_KEY, "true");
    render([session("live", "working"), session("worker", "working", { parentSessionId: "live" })], { width: 1000, height: 700 });
    expect(tiles()).toHaveLength(2);
  });

  it("keeps a pinned chat and honours the stage limit, queueing the rest", () => {
    localStorage.setItem(MISSION_LAYOUT_KEY, JSON.stringify({ version: 2, order: ["pinned"], pinnedSessionIds: ["pinned"], dismissedSessionIds: [], expandedId: null, stageLimit: 2 }));
    render([...running(2), session("pinned", "completed")], { width: 1000, height: 700 });
    expect(tiles()).toHaveLength(2);
    // the third chat waits off stage, in the rail a 1000px board gives the queue.
    expect(stage()!.nextElementSibling!.className).toContain("w-64");
  });

  it("draws an empty canvas, without the toolbar, when nothing is running", () => {
    render([session("done", "completed")], { width: 1000, height: 700 });
    expect(stage()).toBeNull();
    expect(host.querySelector(".h-10")).toBeNull();
  });
});

describe("App's Mission Control fallback", () => {
  it("is the board skeleton, not the generic panel", () => {
    const app = readFileSync(join(__dirname, "..", "..", "App.tsx"), "utf8");
    const branch = app.slice(app.indexOf('view === "mission-control" || paradigm === "grid" ? <'));
    expect(branch.slice(0, 220)).toContain("<Suspense fallback={<MissionControlSkeleton sessions={visibleSessions} />}><AllEventsFeed store={liveEvents}>{events => <MissionControl");
    // the skeleton counts the same chats the board is handed.
    expect(branch.slice(0, 300)).toMatch(/<MissionControl\s+sessions=\{visibleSessions\}/);
    expect(app).not.toContain('label="Loading Mission Control"');
  });
});
