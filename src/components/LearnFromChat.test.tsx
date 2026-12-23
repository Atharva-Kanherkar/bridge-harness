// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ChatLearning, MemoryRecord } from "../protocol/generated/protocol";
import type { Session } from "../types";
import { LearnFromChatDialog, canLearnFrom, learnableChats } from "./LearnFromChat";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHAT = { id: "chat-1", title: "Checkout page" };
let host: HTMLDivElement;
let root: Root;

const record = (id: string, over: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id, scopeKey: "project:octo/repo", kind: "code_prefer", body: `Body ${id}`, provenance: "model_proposal", status: "active",
  validFrom: "2026-12-01T00:00:00Z", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...over,
});
const learning = (over: Partial<ChatLearning> = {}): ChatLearning =>
  ({ runId: "run-1", sessionId: CHAT.id, status: "done", rules: [], memories: [], alreadyKnown: 0, more: false, ...over });

const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const mount = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); await tick(); };
const button = (name: string) => [...document.body.querySelectorAll("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name)!;
const click = async (name: string) => { await act(async () => { button(name).click(); }); await tick(); };

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LearnFromChatDialog", () => {
  it("reads the chat as it opens and shows each rule with what you said", async () => {
    const ask = vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning({ status: "reading" }));
    const get = vi.spyOn(bridgeApi, "getChatLearning").mockResolvedValue(learning({
      rules: [{ record: record("rule", { body: "Run the changed tests only." }), said: "stop running everything" }],
      memories: [record("memory", { body: "Checkout ships in February." })],
      alreadyKnown: 1,
    }));
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    expect(ask).toHaveBeenCalledWith("chat-1", undefined);
    expect(document.querySelector('[role="status"]')!.textContent).toContain("Reading the chat");
    await tick(1_000);
    expect(get).toHaveBeenCalledWith("run-1");
    expect(document.querySelector('[aria-label="Rules"] q')!.textContent).toBe("stop running everything");
    expect(document.querySelector('[aria-label="Memories"]')!.textContent).toContain("Checkout ships in February.");
    expect(document.body.textContent).toContain("1 thing it found was already known.");
    await tick(5_000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("removes an active rule, and approves or rejects one that waits", async () => {
    vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning({
      rules: [{ record: record("live") }, { record: record("waits", { status: "proposed" }) }],
      memories: [record("draft", { status: "proposed" })],
    }));
    const remove = vi.spyOn(bridgeApi, "deleteMemoryRecord").mockResolvedValue(record("live", { status: "deleted" }));
    const review = vi.spyOn(bridgeApi, "reviewMemoryRecords").mockImplementation(async (approved, rejected, scopeKey) => ({ scopeKey: scopeKey!, approved, rejected, refused: [] }));
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    const act_ = async (id: string, name: string) => {
      const item = [...document.querySelector(`[data-learned="${id}"]`)!.querySelectorAll("button")].find(candidate => candidate.textContent === name)!;
      await act(async () => { item.click(); });
      await tick();
    };
    await act_("live", "Remove");
    expect(remove).toHaveBeenCalledWith("live");
    expect(document.querySelector('[data-learned="live"]')).toBeNull();
    await act_("waits", "Approve");
    expect(review).toHaveBeenLastCalledWith(["waits"], [], "project:octo/repo");
    expect(document.querySelector('[data-learned="waits"]')!.textContent).not.toContain("Waiting for you");
    await act_("draft", "Remove");
    expect(review).toHaveBeenLastCalledWith([], ["draft"], "project:octo/repo");
    expect(document.querySelector('[data-learned="draft"]')).toBeNull();
  });

  it("says when a rule is paused, and removes it", async () => {
    vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning({ rules: [{ record: record("stopped", { status: "paused" }) }] }));
    const remove = vi.spyOn(bridgeApi, "deleteMemoryRecord").mockResolvedValue(record("stopped", { status: "deleted" }));
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    const row = document.querySelector('[data-learned="stopped"]')!;
    expect(row.textContent).toContain("Paused by you");
    expect([...row.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Remove"]);
    await click("Remove");
    expect(remove).toHaveBeenCalledWith("stopped");
    expect(document.querySelector('[data-learned="stopped"]')).toBeNull();
  });

  it("says when there is nothing new, and reads the rest of a long chat", async () => {
    const ask = vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning({ more: true }));
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    expect(document.body.textContent).toContain("Nothing new to learn here.");
    expect(ask).toHaveBeenLastCalledWith("chat-1", undefined);
    ask.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(learning({ runId: "run-2", more: true }));
    await click("Read the rest");
    expect(ask).toHaveBeenLastCalledWith("chat-1", "run-1");
    await click("Try again");
    expect(ask).toHaveBeenLastCalledWith("chat-1", "run-1");
    await click("Read the rest");
    expect(ask).toHaveBeenLastCalledWith("chat-1", "run-2");
  });

  it("shows why a chat could not be read, and tries again", async () => {
    const ask = vi.spyOn(bridgeApi, "learnFromChat")
      .mockRejectedValueOnce(new Error("The review queue is full. Approve or reject some memories first."))
      .mockResolvedValueOnce(learning({ status: "failed", failure: "deadline exceeded" }))
      .mockResolvedValue(learning());
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    expect(document.querySelector('[role="alert"]')!.textContent).toContain("review queue is full");
    await click("Try again");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await click("Try again");
    expect(document.body.textContent).toContain("Nothing new to learn here.");
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("keeps asking about the same reading when an answer is lost", async () => {
    const ask = vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning({ status: "reading" }));
    const get = vi.spyOn(bridgeApi, "getChatLearning")
      .mockRejectedValueOnce(new Error("socket closed"))
      .mockRejectedValueOnce(new Error("socket closed"))
      .mockResolvedValueOnce(learning({ status: "reading" }))
      .mockResolvedValue(learning({ rules: [{ record: record("rule") }] }));
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    await tick(1_000);
    expect(document.querySelector('[role="alert"]')!.textContent).toContain("Couldn't check on this reading");
    await tick(3_000);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await tick(3_000);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await tick(1_000);
    expect(document.querySelector('[data-learned="rule"]')).not.toBeNull();
    expect(get.mock.calls).toEqual([["run-1"], ["run-1"], ["run-1"], ["run-1"]]);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("stops asking once it is closed", async () => {
    vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning({ status: "reading" }));
    const get = vi.spyOn(bridgeApi, "getChatLearning").mockResolvedValue(learning({ status: "reading" }));
    await mount(<LearnFromChatDialog chat={CHAT} onClose={() => {}} />);
    await mount(null);
    await tick(5_000);
    expect(get).not.toHaveBeenCalled();
  });

  it("lets you pick a chat first", async () => {
    const ask = vi.spyOn(bridgeApi, "learnFromChat").mockResolvedValue(learning());
    await mount(<LearnFromChatDialog chats={[CHAT, { id: "chat-2", title: "Docs" }]} onClose={() => {}} />);
    expect(ask).not.toHaveBeenCalled();
    await click("Learn from Docs");
    expect(ask).toHaveBeenCalledWith("chat-2", undefined);
    await click("Pick another chat");
    expect(button("Learn from Checkout page")).toBeDefined();
  });
});

describe("which chats can be read", () => {
  const session = (over: Partial<Session>) => ({ id: "s", label: "Chat", kind: "direct", ...over }) as Session;
  it("leaves out private chats, agents' chats and Bridge's own runs", () => {
    expect(canLearnFrom(session({}))).toBe(true);
    expect(canLearnFrom(session({ kind: "orchestrator" }))).toBe(true);
    expect(canLearnFrom(session({ incognito: true }))).toBe(false);
    expect(canLearnFrom(session({ kind: "worker", parentSessionId: "p" }))).toBe(false);
    expect(canLearnFrom(session({ kind: "extraction" }))).toBe(false);
  });
  it("lists the newest first", () => {
    const chats = learnableChats([session({ id: "old", title: "Old", startedAt: "2026-12-01T00:00:00Z" }), session({ id: "new", title: "New", startedAt: "2026-12-02T00:00:00Z" })]);
    expect(chats).toEqual([{ id: "new", title: "New" }, { id: "old", title: "Old" }]);
  });
});
