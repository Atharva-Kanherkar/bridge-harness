// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { PersonalAppCallResult } from "../../protocol/generated/protocol";
import { CLOSED_WHILE_SENDING, NO_SHARED_STORAGE, WRITE_WAITING, personalOnly, useLiveTools, type LiveSend } from "./AppBlock";
import type { BlockStorage } from "./rpc";

function store(): BlockStorage & { [K in keyof BlockStorage]: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(async () => ({ value: "v", rev: 1 })),
    set: vi.fn(async () => ({ rev: 2 })),
    delete: vi.fn(async () => ({ deleted: true })),
    list: vi.fn(async () => ({ items: [], cursor: null })),
  };
}

describe("an app block's storage", () => {
  it("reaches personal state and refuses shared state without touching it", async () => {
    const inner = store();
    const storage = personalOnly(inner);
    await expect(storage.get("personal", "k")).resolves.toEqual({ value: "v", rev: 1 });
    await expect(storage.set("personal", "k", "v", null)).resolves.toEqual({ rev: 2 });
    const refusals = [
      storage.get("shared", "k"),
      storage.set("shared", "k", "what the view read from the reader's Linear", null),
      storage.delete("shared", "k", null),
      storage.list("shared", { prefix: "", cursor: null, limit: 10 }),
    ];
    for (const refusal of refusals) await expect(refusal).rejects.toMatchObject({ code: "storage_unavailable", message: NO_SHARED_STORAGE });
    expect(inner.get).toHaveBeenCalledTimes(1);
    expect(inner.set).toHaveBeenCalledTimes(1);
    expect(inner.delete).not.toHaveBeenCalled();
    expect(inner.list).not.toHaveBeenCalled();
  });
});

let container: HTMLDivElement;
let root: Root;
let tools: ReturnType<typeof useLiveTools>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function Harness({ send, expose }: { send: LiveSend; expose: (live: ReturnType<typeof useLiveTools>) => void }) {
  const live = useLiveTools(send, ["update_issue"]);
  expose(live);
  return <>{live.review}</>;
}

const keep = (live: ReturnType<typeof useLiveTools>) => { tools = live; };

const live = (text: string): PersonalAppCallResult => ({ kind: "result", result: { content: [{ type: "text", text }] } });
const offer = (token: string): PersonalAppCallResult => ({ kind: "approvalRequired", token, tool: "update_issue", server: "linear", harness: "claude", argumentsJson: "{}" }) as PersonalAppCallResult;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const sendButton = () => [...document.querySelectorAll("button")].find(node => node.textContent === "Send")!;

describe("an app block's live calls", () => {
  it("runs a read while a write waits for the reader", async () => {
    const send = vi.fn<LiveSend>(async tool => (tool === "update_issue" ? offer("t1") : live("issues")));
    act(() => root.render(<Harness send={send} expose={keep} />));
    const write = tools.callTool("update_issue", { id: 1 });
    await flush();
    expect(document.body.textContent).toContain("Send this?");
    await expect(tools.callTool("list_issues", {})).resolves.toMatchObject({ content: [{ text: "issues" }] });
    void write.catch(() => undefined);
  });

  it("refuses a second write at once, before core is asked, even while the first is still being offered", async () => {
    let offered!: (answer: PersonalAppCallResult) => void;
    const send = vi.fn<LiveSend>(() => new Promise(resolve => { offered = resolve; }));
    act(() => root.render(<Harness send={send} expose={keep} />));
    const first = tools.callTool("update_issue", { id: 1 });
    await expect(tools.callTool("update_issue", { id: 2 })).rejects.toThrow(WRITE_WAITING);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => offered(offer("t1")));
    expect(document.body.textContent).toContain("Send this?");
    void first.catch(() => undefined);
  });

  it("tells the view a write may have gone through when the block closes while sending it", async () => {
    let sent!: (answer: PersonalAppCallResult) => void;
    const send = vi.fn<LiveSend>(async (_tool, _args, token) => (token ? new Promise<PersonalAppCallResult>(resolve => { sent = resolve; }) : offer("t1")));
    act(() => root.render(<Harness send={send} expose={keep} />));
    const write: Promise<CallToolResult> = tools.callTool("update_issue", { id: 1 });
    await flush();
    act(() => sendButton().click());
    expect(send).toHaveBeenLastCalledWith("update_issue", { id: 1 }, "t1");
    act(() => root.unmount());
    await expect(write).rejects.toThrow(CLOSED_WHILE_SENDING);
    sent(live("done"));
    root = createRoot(container);
  });
});
