// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPullRequest } from "../protocol/generated/protocol";
import { LAST_DROP, RAIN } from "../mergeRain";
import type { SidebarPullRequests } from "./ChatPullRequests";
import { MergeRain, useMergeRain } from "./MergeRain";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const motion = vi.hoisted(() => ({ reduced: false }));
vi.mock("framer-motion", () => ({ useReducedMotion: () => motion.reduced }));

const pr = (state: SessionPullRequest["state"]) =>
  ({ number: 1, state, url: "https://github.com/o/r/pull/1" }) as SessionPullRequest;

function Chat({ byChat, open }: { byChat: SidebarPullRequests; open: string }) {
  const { owed, settle } = useMergeRain(byChat);
  return owed.has(open) ? <MergeRain key={open} onDone={() => settle(open)} /> : null;
}

let root: Root;
let host: HTMLElement;
beforeEach(() => { motion.reduced = false; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const draw = (byChat: SidebarPullRequests, open: string) => act(() => root.render(<Chat byChat={byChat} open={open} />));
const drops = () => host.querySelectorAll(".merge-rain-drop");
const land = (index: number) => act(() => { drops()[index].dispatchEvent(new Event("animationend", { bubbles: true })); });

describe("MergeRain", () => {
  const before = { a: [pr("open")], b: [] };
  const after = { a: [pr("merged")], b: [] };

  it("rains in the chat whose pull request merged, and stops when the last mark lands", () => {
    draw(before, "a");
    expect(drops().length).toBe(0);
    draw(after, "a");
    expect(drops().length).toBe(RAIN.length);
    expect(host.querySelector("[data-merge-rain]")!.className).toContain("pointer-events-none");
    land(LAST_DROP === 0 ? 1 : 0);
    expect(drops().length).toBe(RAIN.length);
    land(LAST_DROP);
    expect(drops().length).toBe(0);
  });

  it("leaves other chats dry and waits for its own to be opened", () => {
    draw(before, "b");
    draw(after, "b");
    expect(drops().length).toBe(0);
    draw(after, "a");
    expect(drops().length).toBe(RAIN.length);
  });

  it("draws nothing under reduced motion, and does not keep the rain for later", () => {
    motion.reduced = true;
    draw(before, "a");
    draw(after, "a");
    expect(drops().length).toBe(0);
    motion.reduced = false;
    draw({ ...after }, "a");
    expect(drops().length).toBe(0);
  });
});
