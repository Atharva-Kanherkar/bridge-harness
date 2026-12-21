import { describe, expect, it } from "vitest";
import { ChatViewState } from "./chatViewState";

describe("ChatViewState", () => {
  it("keeps each chat's choices apart", () => {
    const state = new ChatViewState();
    state.set("a", "group:1", true);
    state.set("b", "group:1", false);
    expect(state.get("a", "group:1")).toBe(true);
    expect(state.get("b", "group:1")).toBe(false);
    expect(state.get("a", "group:2")).toBeUndefined();
  });

  it("forgets the chat used longest ago, not the one just reread", () => {
    const state = new ChatViewState(2, 8);
    state.set("a", "k", 1);
    state.set("b", "k", 2);
    state.set("a", "k", 3);
    state.set("c", "k", 4);
    expect(state.get("b", "k")).toBeUndefined();
    expect(state.get("a", "k")).toBe(3);
    expect(state.get("c", "k")).toBe(4);
    expect(state.size).toBe(2);
  });

  it("bounds the choices one chat keeps", () => {
    const state = new ChatViewState(4, 3);
    for (let index = 0; index < 10; index += 1) state.set("a", `k${index}`, index);
    expect(state.choices("a")).toBe(3);
    expect(state.get("a", "k9")).toBe(9);
    expect(state.get("a", "k6")).toBeUndefined();
  });

  it("forgets a chat on request", () => {
    const state = new ChatViewState();
    state.set("a", "k", true);
    state.forget("a");
    expect(state.get("a", "k")).toBeUndefined();
  });
});
