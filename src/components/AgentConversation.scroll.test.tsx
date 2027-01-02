// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READING_BACK, chatViewState, requestFollow } from "../chatViewState";
import { AgentConversation } from "./AgentConversation";
import { INITIAL_TRANSCRIPT_ROWS } from "./transcriptWindow";
import type { Session, SessionEntry } from "../types";

// jsdom has no layout: `scrollHeight` and `clientHeight` are 0 for everything,
// and `Element.prototype.scrollTo` does not exist. Both are stubbed on the
// prototype so the transcript container measures like a real viewport with a
// long transcript behind it, and every programmatic scroll is recorded with the
// behavior it asked for.
const VIEWPORT = 600;
let contentHeight = VIEWPORT;
let scrolls: { top: number; behavior?: string }[] = [];
const bottom = () => contentHeight - VIEWPORT;

const originals = {
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  scrollTo: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"),
};
Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => contentHeight });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => VIEWPORT });
Object.defineProperty(HTMLElement.prototype, "scrollTo", {
  configurable: true,
  writable: true,
  value(this: HTMLElement, options?: ScrollToOptions | number, y?: number) {
    const top = typeof options === "object" && options !== null ? options.top ?? 0 : y ?? 0;
    scrolls.push({ top, behavior: typeof options === "object" && options !== null ? options.behavior : undefined });
    this.scrollTop = top;
  },
});
afterAll(() => {
  for (const [name, descriptor] of Object.entries(originals)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

const chat = (id: string): Session => ({ id, workspaceId: "w", harness: "codex", label: "Orchestrator", status: "idle", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh", continuationFidelity: "native", kind: "orchestrator" });

/// A durable transcript: the history a chat opened cold receives in one commit
/// when its forest snapshot lands.
const history = (sessionId: string, count: number): SessionEntry[] => Array.from({ length: count }, (_, index) => ({
  id: `${sessionId}-e${index}`,
  sessionId,
  parentEntryId: index === 0 ? null : `${sessionId}-e${index - 1}`,
  sequence: index + 1,
  semanticSchemaVersion: 2,
  kind: index % 2 === 0 ? "user.message" : "assistant.message",
  payload: { text: `Message ${index}` },
  providerEventId: null,
  contextVisibility: "eligible",
  tokenEstimate: null,
  createdAt: "now",
}));

describe("AgentConversation scroll placement", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    contentHeight = VIEWPORT;
    scrolls = [];
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  /// `rows` is what the transcript would measure once React commits it, so the
  /// height is in place before the placement reads it, exactly as it is in a
  /// browser where the commit lays out before anything is painted.
  const show = async (props: Record<string, unknown>, rows: number) => {
    contentHeight = rows === 0 ? VIEWPORT : VIEWPORT + rows * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]} {...props} />));
    return container.firstElementChild as HTMLDivElement;
  };
  const scrollTo = async (el: HTMLDivElement, top: number) => {
    el.scrollTop = top;
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
  };

  // The main chat's top fade waits for something scrolled above, so the first
  // message of a chat is never dimmed; over a picture the text fades itself.
  it("marks the edge-faded scroller while anything is scrolled above it", async () => {
    const entries = history("fade", 40);
    const el = await show({ session: chat("fade"), forestEntries: entries, activeLeafId: entries[entries.length - 1].id, edgeFade: true }, 40);
    expect(el.className).toContain("peer/transcript");
    expect(el.className).toContain("u-picture-edge-fade");
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(true);

    await scrollTo(el, 0);
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(false);
    await scrollTo(el, 200);
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(true);
  });

  it("leaves a chat without edge fades unmasked", async () => {
    const entries = history("plain", 4);
    const el = await show({ session: chat("plain"), forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 4);
    expect(el.className).not.toContain("peer/transcript");
    expect(el.className).not.toContain("u-picture-edge-fade");
  });

  // The bug: history arrives from the forest snapshot after the first commit,
  // so the transcript used to mount at `scrollTop = 0` and stay there.
  it("lands on the latest message when history arrives after mount", async () => {
    const session = chat("late");
    const el = await show({ session, continuationFidelity: "projected_mid_turn" }, 0);
    expect(el.scrollTop).toBe(0);

    const entries = history("late", 40);
    await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(bottom());
  });

  it("lands on the latest message when the whole transcript mounts at once", async () => {
    const entries = history("cold", 40);
    const el = await show({ session: chat("cold"), forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(bottom());
  });

  // A landing is a placement, not a journey: `scroll-smooth` on the container
  // would otherwise animate it down from the top, showing the first message and
  // every message between it and the last.
  it("lands instantly, never gliding down from the top", async () => {
    const entries = history("instant", 40);
    await show({ session: chat("instant"), forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(scrolls.length).toBeGreaterThan(0);
    expect(scrolls.every(scroll => scroll.behavior === "instant")).toBe(true);
    expect(scrolls.every(scroll => scroll.top === bottom())).toBe(true);
  });

  // The scroll event a programmatic scroll produces arrives a frame late, by
  // which time streaming has already made the transcript taller. Read as a
  // reader's scroll it looks like they left the bottom, and live follow used to
  // disarm itself on exactly that.
  it("does not treat its own scroll as the reader leaving the bottom", async () => {
    const session = chat("follow");
    const entries = history("follow", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
    const landed = el.scrollTop;
    expect(landed).toBe(bottom());

    contentHeight = VIEWPORT + 60 * 120;
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
    expect(el.scrollTop).toBe(landed);

    const longer = history("follow", 60);
    await show({ session, forestEntries: longer, activeLeafId: longer[longer.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  it("treats a real scroll away from the bottom as intent and stops following", async () => {
    const session = chat("intent");
    const entries = history("intent", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);

    await scrollTo(el, 0);
    const longer = history("intent", 60);
    await show({ session, forestEntries: longer, activeLeafId: longer[longer.length - 1].id }, 60);
    expect(el.scrollTop).toBe(0);
  });

  const jumpButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Jump to latest message"]');

  // Scrolling back down by hand through a long chat was the only way back.
  it("offers a jump to the latest message once the reader scrolls away", async () => {
    const session = chat("jump");
    const entries = history("jump", 40);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(jumpButton()).toBeNull();

    await scrollTo(el, 0);
    expect(jumpButton()).not.toBeNull();

    // Back at the bottom by hand: nothing left to jump to.
    await scrollTo(el, bottom());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(jumpButton()).toBeNull();
  });

  it("jumps instantly to the latest message and resumes following", async () => {
    const session = chat("resume");
    const entries = history("resume", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
    await scrollTo(el, 0);

    scrolls = [];
    await act(async () => { jumpButton()!.click(); });
    expect(el.scrollTop).toBe(bottom());
    expect(scrolls.at(-1)?.behavior).toBe("instant");

    // Pinned again: the next reply carries the reader down with it.
    const longer = history("resume", 60);
    await show({ session, forestEntries: longer, activeLeafId: longer[longer.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  it("forgets the row the reader left when they jump to the latest message", async () => {
    const session = chat("left");
    const entries = history("left", 40);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    await scrollTo(el, 0);
    expect(chatViewState.get("left", READING_BACK)).toBe(true);

    await act(async () => { jumpButton()!.click(); });
    expect(el.scrollTop).toBe(bottom());
    // The top of the chat may be trimmed again, and a return lands on the
    // newest message rather than where the reader was before the jump.
    expect(chatViewState.get("left", READING_BACK)).toBeUndefined();
    const other = chat("other");
    const otherEntries = history("other", 30);
    await show({ session: other, forestEntries: otherEntries, activeLeafId: otherEntries[otherEntries.length - 1].id }, 30);
    await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(bottom());
  });

  it("restores the last-read position when a chat is reopened", async () => {
    const first = chat("first");
    const firstEntries = history("first", 40);
    const el = await show({ session: first, forestEntries: firstEntries, activeLeafId: firstEntries[firstEntries.length - 1].id }, 40);
    await scrollTo(el, 900);

    const second = chat("second");
    const secondEntries = history("second", 30);
    await show({ session: second, forestEntries: secondEntries, activeLeafId: secondEntries[secondEntries.length - 1].id }, 30);
    expect(el.scrollTop).toBe(bottom());

    await show({ session: first, forestEntries: firstEntries, activeLeafId: firstEntries[firstEntries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(900);
  });

  // A remembered mid-position with nothing left to scroll through (the window
  // grew, or the entries were compacted) used to return from `land` without
  // landing, so `landed.current` stayed false and every later signature change
  // just retried the same no-op restore instead of arming live follow.
  it("arms live follow when a reopened chat has nothing to scroll through", async () => {
    const session = chat("shrunk");
    const entries = history("shrunk", 40);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    await scrollTo(el, 900);

    const other = chat("elsewhere2");
    const otherEntries = history("elsewhere2", 10);
    await show({ session: other, forestEntries: otherEntries, activeLeafId: otherEntries[otherEntries.length - 1].id }, 10);

    await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 0);
    expect(el.scrollTop).toBe(0);

    const grown = history("shrunk", 60);
    await show({ session, forestEntries: grown, activeLeafId: grown[grown.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  // Selecting a chat swaps `session` one commit before its forest snapshot
  // follows. Placing against that in-between render measures the chat you just
  // left, and counts the new one as already opened.
  it("waits for the chat's own history before placing", async () => {
    const leaving = chat("leaving");
    const leavingEntries = history("leaving", 40);
    const el = await show({ session: leaving, forestEntries: leavingEntries, activeLeafId: leavingEntries[leavingEntries.length - 1].id }, 40);
    await scrollTo(el, 700);

    // The lagging commit: the arriving chat's id, the departing chat's rows.
    const arriving = chat("arriving");
    await show({ session: arriving, forestEntries: leavingEntries, activeLeafId: leavingEntries[leavingEntries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(700);

    const arrivingEntries = history("arriving", 60);
    await show({ session: arriving, forestEntries: arrivingEntries, activeLeafId: arrivingEntries[arrivingEntries.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  // Read to the end, and the end is where you belong on the way back: whatever
  // arrived since is what you have not read.
  it("reopens a chat that was left at the bottom at its new bottom", async () => {
    const session = chat("bottomed");
    const entries = history("bottomed", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
    await scrollTo(el, bottom());

    const other = chat("elsewhere");
    const otherEntries = history("elsewhere", 10);
    await show({ session: other, forestEntries: otherEntries, activeLeafId: otherEntries[otherEntries.length - 1].id }, 10);

    const grown = history("bottomed", 50);
    await show({ session, forestEntries: grown, activeLeafId: grown[grown.length - 1].id }, 50);
    expect(el.scrollTop).toBe(bottom());
  });

  // The selection bar's always-mounted anchor is a child of this container.
  // ScrollFollow's growth observer watches `firstElementChild`, and an empty
  // anchor in that slot would never resize — late-growing rows (an image
  // decoding, a code block highlighting) would stop re-pinning the reader at
  // the bottom. The transcript content must stay the observed child.
  // Anything within 80px of the bottom used to count as still following, so a
  // short scroll up was undone by the next line of the reply.
  describe("following the newest message", () => {
    const longer = async (session: Session, id: string, rows: number) => {
      const entries = history(id, rows);
      return show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, rows);
    };

    it("stops on a small scroll up and starts again at the bottom", async () => {
      const session = chat("nudge");
      const el = await longer(session, "nudge", 20);
      const reading = bottom() - 20;
      await scrollTo(el, reading);
      expect(jumpButton()).not.toBeNull();
      await longer(session, "nudge", 24);
      expect(el.scrollTop).toBe(reading);

      // Lining up what they read, still short of the bottom.
      await scrollTo(el, reading + 5);
      await longer(session, "nudge", 26);
      expect(el.scrollTop).toBe(reading + 5);

      // A line away: close enough while a reply grows under them.
      await scrollTo(el, bottom() - 20);
      await longer(session, "nudge", 30);
      expect(el.scrollTop).toBe(bottom());
    });

    it("goes on when the browser moves a chat that got shorter", async () => {
      const session = chat("shorter");
      const el = await longer(session, "shorter", 20);
      contentHeight -= 240;
      await scrollTo(el, bottom());
      await longer(session, "shorter", 24);
      expect(el.scrollTop).toBe(bottom());
    });

    it("does not start when the chat gets shorter under a reader further up", async () => {
      const session = chat("shorter-above");
      const el = await longer(session, "shorter-above", 20);
      await scrollTo(el, bottom() - 100);
      contentHeight -= 240;
      const end = bottom();
      await scrollTo(el, end);
      expect(jumpButton()).not.toBeNull();
      await longer(session, "shorter-above", 24);
      expect(el.scrollTop).toBe(end);
    });

    it("starts again when the chat got short enough to be on screen whole", async () => {
      const session = chat("shorter-whole");
      const el = await longer(session, "shorter-whole", 20);
      await scrollTo(el, bottom() - 100);
      contentHeight = VIEWPORT;
      await scrollTo(el, 0);
      await longer(session, "shorter-whole", 24);
      expect(el.scrollTop).toBe(bottom());
    });

    // A visual above can shrink and grow back between two frames.
    it("goes on when the offset was cut and the chat has grown since", async () => {
      const session = chat("cut");
      const el = await longer(session, "cut", 20);
      const cut = el.scrollTop - 178;
      contentHeight += 640;
      await scrollTo(el, cut);
      expect(el.scrollTop).toBe(bottom());
      expect(jumpButton()).toBeNull();
    });

    const wheel = async (target: Element, deltaY: number) => {
      await act(async () => { target.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true })); });
    };

    it("stops at the wheel, before the scroll reaches the page", async () => {
      const session = chat("wheel");
      const el = await longer(session, "wheel", 20);
      const reading = el.scrollTop;
      await wheel(el.querySelector("[data-row-key]")!, -12);
      await longer(session, "wheel", 24);
      expect(el.scrollTop).toBe(reading);
    });

    // WebKit can apply our last follow after the reader's first tick, and drops
    // a move to the offset it already has.
    it.each([[true, 1], [false, 0]])("with a turn running: %s, replaces the follow still under way with where the wheel went", async (working, times) => {
      const id = `wheel-pending-${working}`;
      const session = { ...chat(id), ...(working ? { status: "working", activeTurnId: "turn" } : {}) } as Session;
      const entries = history(id, 20);
      const el = await show({ session, working, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
      const row = el.querySelector("[data-row-key]")!;
      scrolls = [];
      const top = bottom() - 80;
      await wheel(row, -40);
      await wheel(row, -40);
      await scrollTo(el, top);
      await wheel(row, -40);
      await scrollTo(el, top - 40);
      expect(scrolls.map(scroll => scroll.top)).toEqual(Array(times).fill([top - 1, top]).flat());
      expect(el.scrollTop).toBe(top - 40);
      expect(jumpButton()).not.toBeNull();
    });

    it("goes on when the wheel turns down, or scrolls something inside a row", async () => {
      const session = chat("wheel-inside");
      const el = await longer(session, "wheel-inside", 20);
      const row = el.querySelector("[data-row-key]")!;
      await wheel(row, 12);
      const output = document.createElement("pre");
      output.style.overflowY = "auto";
      row.append(output);
      output.scrollTop = 40;
      await wheel(output, -12);
      output.remove();
      await longer(session, "wheel-inside", 24);
      expect(el.scrollTop).toBe(bottom());
    });

    it.each([["contain", true], ["auto", false]])("with a wheel up at the top of a block whose overscroll is %s, goes on: %s", async (overscrollBehaviorY, goesOn) => {
      const id = `wheel-top-${overscrollBehaviorY}`;
      const session = chat(id);
      const el = await longer(session, id, 20);
      const at = el.scrollTop;
      const thought = document.createElement("div");
      el.querySelector("[data-row-key]")!.append(thought);
      const computed = window.getComputedStyle.bind(window);
      const styles = vi.spyOn(window, "getComputedStyle").mockImplementation((node, pseudo) =>
        node === thought ? { overflowY: "auto", overscrollBehaviorY } as CSSStyleDeclaration : computed(node, pseudo));
      await wheel(thought, -12);
      styles.mockRestore();
      thought.remove();
      await longer(session, id, 24);
      expect(el.scrollTop).toBe(goesOn ? bottom() : at);
    });

    it("goes on after a wheel something in the row has handled", async () => {
      const session = chat("wheel-handled");
      const el = await longer(session, "wheel-handled", 20);
      const map = document.createElement("div");
      map.addEventListener("wheel", event => event.preventDefault());
      el.querySelector("[data-row-key]")!.append(map);
      await act(async () => { map.dispatchEvent(new WheelEvent("wheel", { deltaY: -12, bubbles: true, cancelable: true })); });
      map.remove();
      await longer(session, "wheel-handled", 24);
      expect(el.scrollTop).toBe(bottom());
    });

    it("follows a message the reader sends from further up", async () => {
      const session = chat("send");
      const el = await longer(session, "send", 40);
      await scrollTo(el, 300);
      const entries = history("send", 40);
      await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id, pendingMessages: [{ text: "One more thing", attachments: [] }] }, 41);
      expect(el.scrollTop).toBe(bottom());
      // The button fades out before it leaves the page.
      // React holds an update back until its `act` ends, so each look is its own.
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
        expect(jumpButton()).toBeNull();
      }, { timeout: 4000 });
    });

    it("follows a steer sent from further up while a turn is running", async () => {
      const session = { ...chat("steer"), status: "working" as const };
      const el = await longer(session, "steer", 40);
      await scrollTo(el, 300);
      const entries = history("steer", 40);
      await show({ session, working: true, forestEntries: entries, activeLeafId: entries[entries.length - 1].id, pendingMessages: [{ text: "Use the other worktree", attachments: [], delivery: "steered" }] }, 41);
      expect(el.scrollTop).toBe(bottom());
    });

    it("follows a send that lands as a real row in the same commit", async () => {
      const session = { ...chat("landed"), status: "working" as const };
      const el = await longer(session, "landed", 40);
      await scrollTo(el, 300);
      // No optimistic bubble ever shows: the send is signalled, then its row is here.
      await act(async () => { requestFollow("landed"); });
      const entries = history("landed", 41);
      await show({ session, working: true, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 41);
      expect(el.scrollTop).toBe(bottom());
    });

    it("does not pull a reader down for a row nobody sent", async () => {
      const session = { ...chat("nosend"), status: "working" as const };
      const el = await longer(session, "nosend", 40);
      await scrollTo(el, 300);
      const entries = history("nosend", 41);
      await show({ session, working: true, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 41);
      expect(el.scrollTop).toBe(300);
    });

    describe("when the layout changes on its own", () => {
      let changed: () => Promise<void>;
      let clock: ReturnType<typeof vi.spyOn> | undefined;

      beforeEach(() => {
        let callback: ResizeObserverCallback | undefined;
        vi.stubGlobal("ResizeObserver", class {
          constructor(next: ResizeObserverCallback) { callback = next; }
          observe() {}
          unobserve() {}
          disconnect() {}
        });
        changed = async () => { await act(async () => { callback?.([], undefined as unknown as ResizeObserver); }); };
      });
      afterEach(() => {
        clock?.mockRestore();
        vi.unstubAllGlobals();
      });

      it("keeps the newest message on screen long after the chat opened, with no turn running", async () => {
        const el = await longer(chat("late-growth"), "late-growth", 20);
        const later = Date.now() + 60_000;
        clock = vi.spyOn(Date, "now").mockReturnValue(later);
        contentHeight += 90;
        await changed();
        expect(el.scrollTop).toBe(bottom());
        expect(jumpButton()).toBeNull();
      });

      it("leaves the viewport and the row read last alone until the opened chat has its rows", async () => {
        const el = await longer(chat("left"), "left", 40);
        await scrollTo(el, 700);
        chatViewState.set("opened", READING_BACK, true);
        const left = history("left", 40);
        await show({ session: chat("opened"), forestEntries: left, activeLeafId: left[left.length - 1].id }, 40);
        await changed();
        expect(el.scrollTop).toBe(700);
        expect(chatViewState.get("opened", READING_BACK)).toBe(true);
      });

      it("does not take back a scroll whose event is still on its way", async () => {
        const el = await longer(chat("early"), "early", 20);
        const reading = bottom() - 200;
        el.scrollTop = reading;
        await changed();
        expect(el.scrollTop).toBe(reading);
        await scrollTo(el, reading);
        expect(jumpButton()).not.toBeNull();
      });

      // WebKit cuts the offset while a commit has the rows shorter, and the
      // commit ends with them as tall as before: no size changed.
      const cutBy = async (el: HTMLDivElement, pixels: number) => {
        await act(async () => {
          el.scrollTop -= pixels;
          [...el.querySelectorAll("[data-row-key]")].at(-1)!.append(document.createElement("span"));
        });
        await act(async () => { el.dispatchEvent(new Event("scroll")); });
      };

      it("goes on following when the browser cut the offset during a commit", async () => {
        const session = chat("cut");
        const el = await longer(session, "cut", 20);
        await cutBy(el, 175);
        expect(el.scrollTop).toBe(bottom());
        expect(jumpButton()).toBeNull();
        await longer(session, "cut", 24);
        expect(el.scrollTop).toBe(bottom());
      });

      it("leaves a reader who scrolls up during a commit where they went", async () => {
        const el = await longer(chat("cut-up"), "cut-up", 20);
        const reading = bottom() - 100;
        await scrollTo(el, reading);
        await cutBy(el, 75);
        expect(el.scrollTop).toBe(reading - 75);
      });

      it("lets a jump to the top go through when a commit lands before its scroll event", async () => {
        const el = await longer(chat("cut-jump"), "cut-jump", 20);
        expect(el.scrollTop).toBeGreaterThan(el.clientHeight);
        await cutBy(el, el.scrollTop);
        expect(el.scrollTop).toBe(0);
        expect(jumpButton()).not.toBeNull();
      });

      const tall = (row: Element, height: number) => {
        row.getBoundingClientRect = () => ({ top: 0, bottom: height, height, left: 0, right: 800, width: 800, x: 0, y: 0, toJSON: () => ({}) });
      };
      const click = async (target: Element) => { await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); }); };

      it("leaves what the reader opened where they clicked it", async () => {
        const session = chat("open-row");
        const el = await longer(session, "open-row", 20);
        const at = el.scrollTop;
        const row = [...el.querySelectorAll("[data-row-key]")].at(-1)!;
        tall(row, 100);
        await click(row);
        tall(row, 340);
        contentHeight += 240;
        await changed();
        expect(el.scrollTop).toBe(at);
        expect(jumpButton()).not.toBeNull();
        await longer(session, "open-row", 24);
        expect(el.scrollTop).toBe(at);
      });

      it("goes on after a click that opened nothing", async () => {
        const session = chat("click-row");
        const el = await longer(session, "click-row", 20);
        const row = [...el.querySelectorAll("[data-row-key]")].at(-1)!;
        tall(row, 100);
        await click(row);
        contentHeight += 120;
        await changed();
        expect(el.scrollTop).toBe(bottom());
      });

      it.each(["<button aria-expanded=\"false\">Expand</button>", "<button data-show-all-steps>Show all 3 steps</button>", "<details><summary>More</summary></details>"])("leaves what the reader opened with %s in place while a turn runs", async control => {
        const id = `open-live-${control.length}`;
        const session = { ...chat(id), status: "working", activeTurnId: "turn" } as Session;
        const entries = history(id, 20);
        const el = await show({ session, working: true, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
        const at = el.scrollTop;
        const row = [...el.querySelectorAll("[data-row-key]")].at(-1)!;
        const holder = document.createElement("div");
        holder.innerHTML = control;
        row.append(holder);
        tall(row, 100);
        await click(holder.querySelector("button, summary")!);
        tall(row, 340);
        contentHeight += 240;
        await changed();
        holder.remove();
        expect(el.scrollTop).toBe(at);
        expect(jumpButton()).not.toBeNull();
      });

      it("goes on while a running reply grows under a click that opens nothing", async () => {
        const session = { ...chat("click-live"), status: "working", activeTurnId: "turn" } as Session;
        const entries = history("click-live", 20);
        const props = { session, working: true, forestEntries: entries, activeLeafId: entries[entries.length - 1].id };
        const el = await show(props, 20);
        const row = [...el.querySelectorAll("[data-row-key]")].at(-1)!;
        tall(row, 100);
        await click(row);
        tall(row, 160);
        contentHeight += 60;
        await changed();
        expect(el.scrollTop).toBe(bottom());
      });
    });
  });

  it("keeps observing the transcript content, not the selection bar's anchor", async () => {
    const observed: Element[] = [];
    let lastCallback: ResizeObserverCallback | undefined;
    class RecordingResizeObserver {
      constructor(callback: ResizeObserverCallback) { lastCallback = callback; }
      observe(el: Element) { observed.push(el); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    try {
      const session = chat("chip-observer");
      const entries = history("chip-observer", 20);
      const el = await show({
        session,
        forestEntries: entries,
        activeLeafId: entries[entries.length - 1].id,
        onAskAside: () => {},
      }, 20);
      expect(el.querySelector(".contents")).not.toBeNull();
      const content = el.querySelector("[data-conversation-content]")!;
      expect(content).not.toBeNull();
      expect(observed).toContain(content);
      expect(observed).not.toContain(el.querySelector("span.contents"));

      // Late growth inside the settle window re-pins at the new bottom, so
      // the landing holds exactly as it does without the bar.
      contentHeight = VIEWPORT + 40 * 120;
      await act(async () => {
        lastCallback?.([], undefined as unknown as ResizeObserver);
      });
      expect(el.scrollTop).toBe(bottom());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays pinned to the bottom while older rows hydrate above", async () => {
    const session = chat("hydrate");
    const entries = history("hydrate", 300);
    // The first commit only mounts the newest rows, so that is the height the
    // reader's viewport measures on landing.
    contentHeight = VIEWPORT + INITIAL_TRANSCRIPT_ROWS * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="hydrate-e299" />));
    const el = container.firstElementChild as HTMLDivElement;
    expect(el.scrollTop).toBe(bottom());

    for (const mounted of [80, 128, 176]) {
      contentHeight = VIEWPORT + mounted * 120;
      // Slices run when the machine is idle, which a busy one is later.
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
        expect(el.scrollTop).toBe(bottom());
      }, 4_000);
    }
  });

  it("keeps a reader who scrolled up on the same text while rows hydrate above", async () => {
    const session = chat("reading");
    const entries = history("reading", 300);
    contentHeight = VIEWPORT + INITIAL_TRANSCRIPT_ROWS * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="reading-e299" />));
    const el = container.firstElementChild as HTMLDivElement;
    await scrollTo(el, 120);

    // The slice adds 48 rows above the reader. Anchoring is off because the
    // webviews Bridge ships on do not implement it, so the added height moves
    // the offset by the same amount before paint.
    contentHeight = VIEWPORT + 80 * 120;
    const kept = 120 + (80 - INITIAL_TRANSCRIPT_ROWS) * 120;
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
      expect(el.scrollTop).toBe(kept);
    }, 4_000);

    // The remembered offset follows the same text, not the old pixel. Reopening
    // this chat must land where the reader actually is.
    contentHeight = VIEWPORT + 300 * 120;
    const other = chat("elsewhere");
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={other} forestEntries={history("elsewhere", 10)} activeLeafId="elsewhere-e9" />));
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="reading-e299" />));
    expect(el.scrollTop).toBe(kept);
  });

  it("mounts the whole transcript when reopening at a remembered position", async () => {
    const session = chat("remembered");
    const entries = history("remembered", 300);
    contentHeight = VIEWPORT + 300 * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="remembered-e299" />));
    const el = container.firstElementChild as HTMLDivElement;
    await scrollTo(el, 500);

    const other = chat("elsewhere");
    const otherEntries = history("elsewhere", 10);
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={other} forestEntries={otherEntries} activeLeafId="elsewhere-e9" />));

    // Reopening mounts everything in the first commit: a partial transcript
    // cannot restore a pixel offset that sits above what it mounted.
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="remembered-e299" />));
    expect(container.querySelectorAll("[data-entry-id]")).toHaveLength(300);
    expect(el.scrollTop).toBe(500);
  });

  describe("earlier history past the snapshot window", () => {
    const control = (overrides: Partial<{ available: boolean; loading: boolean; failed: boolean }> = {}) => {
      const load = vi.fn();
      return { load, earlier: { available: true, loading: false, failed: false, load, ...overrides } };
    };

    it("asks for the next page once the reader nears the top, not while they read the bottom", async () => {
      const session = chat("paged");
      const entries = history("paged", 20);
      const { load, earlier } = control();
      // Twenty tall rows, all mounted on the first commit.
      contentHeight = VIEWPORT + 20 * 400;
      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="paged-e19" earlier={earlier} />));
      const el = container.firstElementChild as HTMLDivElement;
      expect(el.scrollTop).toBe(bottom());
      expect(load).not.toHaveBeenCalled();

      await scrollTo(el, 4_000);
      expect(load).not.toHaveBeenCalled();
      // Within three screens of the top: the page is asked for before the
      // reader runs out of rows, not when they hit the wall.
      await scrollTo(el, 3 * VIEWPORT - 100);
      expect(load).toHaveBeenCalledTimes(1);

      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="paged-e19" earlier={{ ...earlier, loading: true }} />));
      await scrollTo(el, 200);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("asks right away when the reader is already at the top as the page becomes askable", async () => {
      const session = chat("parked");
      const entries = history("parked", 20);
      const { load, earlier } = control({ loading: true });
      contentHeight = VIEWPORT + 20 * 400;
      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="parked-e19" earlier={earlier} />));
      const el = container.firstElementChild as HTMLDivElement;
      await scrollTo(el, 0);
      expect(load).not.toHaveBeenCalled();
      // The previous page settled with the reader still parked on the placeholder.
      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="parked-e19" earlier={{ ...earlier, loading: false }} />));
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("keeps the reader on the same text when a page lands above a fully mounted transcript", async () => {
      const session = chat("prepend");
      const all = history("prepend", 300);
      const held = all.slice(-100);
      const { earlier } = control();
      const showRows = async (sessionProps: Record<string, unknown>, rows: number) => {
        contentHeight = VIEWPORT + rows * 120;
        await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]} earlier={earlier} {...sessionProps} />));
      };
      await showRows({ session, forestEntries: held, activeLeafId: "prepend-e299" }, 100);
      const el = container.firstElementChild as HTMLDivElement;
      await scrollTo(el, 5_000);
      // Reopened at a remembered offset, the transcript mounts every row it holds.
      await showRows({ session: chat("other"), forestEntries: history("other", 10), activeLeafId: "other-e9" }, 10);
      await showRows({ session, forestEntries: held, activeLeafId: "prepend-e299" }, 100);
      expect(container.querySelectorAll('[data-entry-id^="prepend-"]')).toHaveLength(100);
      expect(el.scrollTop).toBe(5_000);

      // Two hundred earlier rows mount above the reader in one commit.
      await showRows({ session, forestEntries: all, activeLeafId: "prepend-e299" }, 300);
      expect(container.querySelectorAll('[data-entry-id^="prepend-"]')).toHaveLength(300);
      expect(el.scrollTop).toBe(5_000 + 200 * 120);
    });
  });
});
