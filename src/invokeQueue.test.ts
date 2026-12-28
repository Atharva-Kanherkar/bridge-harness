// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { setActiveWebDaemon, type WebDaemonClient } from "./webDaemon";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined), emit: vi.fn() }));

const sent: string[] = [];
let answers: Array<() => void> = [];
const hold = (name: string) => {
  sent.push(name);
  return new Promise(resolve => answers.push(() => resolve({})));
};
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const quietly = (call: Promise<unknown>) => { void call.catch(() => undefined); };

beforeEach(() => {
  sent.length = 0;
  answers = [];
  invoke.mockReset();
  invoke.mockImplementation(hold);
});
afterEach(async () => {
  while (answers.length > 0) { answers.splice(0).forEach(answer => answer()); await settle(); }
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  setActiveWebDaemon(undefined);
});

const readSettings = (count: number) => { for (let i = 0; i < count; i += 1) quietly(bridgeApi.chatSettings(`chat-${i}`)); };

describe("calls that leave the page", () => {
  it("sends and stops at once while reads fill their line on the desktop", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    readSettings(8);
    await settle();
    const reads = sent.length;
    expect(reads).toBe(4);
    quietly(bridgeApi.interruptTurn("chat"));
    quietly(bridgeApi.submitInput("chat", "hello"));
    await settle();
    expect(sent.slice(reads)).toEqual(["interrupt_turn", "submit_input"]);
  });

  it("starts a chat before the reads that were already waiting", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    readSettings(8);
    quietly(bridgeApi.startChatSession("chat"));
    await settle();
    expect(sent).toHaveLength(4);
    answers.shift()!();
    await settle();
    expect(sent[4]).toBe("start_chat_session");
    expect(sent).toHaveLength(5);
  });

  it("puts a send at the front of the one line a browser has", async () => {
    setActiveWebDaemon({ call: (method: string) => hold(method) } as unknown as WebDaemonClient);
    readSettings(8);
    quietly(bridgeApi.submitInput("chat", "hello"));
    await settle();
    expect(sent).toHaveLength(4);
    answers.shift()!();
    await settle();
    expect(sent[4]).toBe("sessions/submit_input");
    expect(sent).toHaveLength(5);
  });
});
