// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AllEventsFeed, ChatEventsFeed, createLiveEvents, type LiveEvents } from "./liveEvents";
import type { AgentEvent } from "./types";

let container: HTMLDivElement;
let root: Root;
let store: LiveEvents;
const drawn: AgentEvent[][] = [];

const delta = (sessionId: string, text: string, itemId = "item") =>
  ({ id: 0, sequence: 0, sessionId, kind: "message.delta", itemId, text, data: {}, providerMeta: {}, createdAt: "2026-12-25T00:00:00Z" }) as unknown as AgentEvent;
const texts = (events: readonly AgentEvent[]) => events.map(event => `${event.sessionId}:${event.text}`);
const draw = (events: AgentEvent[]) => { drawn.push(events); return <span>{texts(events).join(" ")}</span>; };

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = createLiveEvents();
  drawn.length = 0;
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); });

describe("one chat's frames", () => {
  const show = (sessionId: string) => act(async () => root.render(<ChatEventsFeed store={store} sessionId={sessionId}>{draw}</ChatEventsFeed>));

  it("draws its own frames and nothing for another chat's", async () => {
    await show("a");
    await act(async () => store.append([delta("a", "one")]));
    expect(container.textContent).toBe("a:one");
    const draws = drawn.length;
    await act(async () => store.append([delta("b", "other")]));
    expect(drawn).toHaveLength(draws);
    await act(async () => store.append([delta("a", " two")]));
    expect(container.textContent).toBe("a:one two");
  });

  it("shows what the store already holds the first time a chat is drawn", async () => {
    store.append([delta("a", "one"), delta("b", "other")]);
    await show("a");
    expect(texts(drawn[0])).toEqual(["a:one"]);
    const before = drawn.length;
    await show("b");
    expect(texts(drawn[before])).toEqual(["b:other"]);
    expect(drawn.slice(before).flat().every(event => event.sessionId === "b")).toBe(true);
  });

  it("shows the newest frames when the reader comes back to a chat", async () => {
    await show("a");
    await act(async () => store.append([delta("a", "one")]));
    await show("b");
    await act(async () => store.append([delta("a", " two")]));
    const before = drawn.length;
    await show("a");
    expect(texts(drawn[before])).toEqual(["a:one two"]);
  });

  it("stops following when it is gone", async () => {
    await show("a");
    await act(async () => root.render(null));
    const draws = drawn.length;
    await act(async () => store.append([delta("a", "late")]));
    expect(drawn).toHaveLength(draws);
  });
});

describe("every chat's frames", () => {
  it("draws again only when the digest changes", async () => {
    const digest = (events: readonly AgentEvent[]) => String(new Set(events.map(event => event.itemId)).size);
    await act(async () => root.render(<AllEventsFeed store={store} digest={digest}>{draw}</AllEventsFeed>));
    await act(async () => store.append([delta("a", "one", "first")]));
    const draws = drawn.length;
    await act(async () => store.append([delta("a", " more", "first")]));
    expect(drawn).toHaveLength(draws);
    await act(async () => store.append([delta("b", "two", "second")]));
    expect(container.textContent).toBe("a:one more b:two");
  });

  it("draws every frame without one", async () => {
    await act(async () => root.render(<AllEventsFeed store={store}>{draw}</AllEventsFeed>));
    await act(async () => store.append([delta("a", "one")]));
    await act(async () => store.append([delta("b", "two")]));
    expect(container.textContent).toBe("a:one b:two");
  });
});
