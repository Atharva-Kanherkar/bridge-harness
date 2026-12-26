// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlackDirectory, SlackStatus } from "../../protocol/generated/protocol";
import { SlackPage, type SlackApi } from "./SlackPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OFF: SlackStatus = { state: "off", canSave: true, teamKey: false };
const UNLINKED: SlackStatus = { ...OFF, state: "connected", workspace: { id: "T1", name: "Acme", botName: "bridge" }, linkCode: "K7QF-2MXP" };
const LINKED: SlackStatus = { ...UNLINKED, linkCode: undefined, owner: { id: "U1", name: "Sam" } };
const DIRECTORY: SlackDirectory = { channels: [{ id: "C1", name: "general" }], people: [{ id: "U2", name: "Kim" }] };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

async function mount(initial: SlackStatus, overrides: Partial<Record<keyof SlackApi, unknown>> = {}) {
  let status = initial;
  let changed: () => void = () => undefined;
  const answer = (next: SlackStatus) => vi.fn(async () => (status = next));
  const api = {
    slackStatus: vi.fn(async () => status),
    connectSlack: answer(UNLINKED),
    disconnectSlack: answer(OFF),
    slackDirectory: vi.fn(async () => DIRECTORY),
    setSlackChannel: vi.fn(async () => status),
    setSlackPerson: answer({ ...LINKED, people: [{ id: "U2", name: "Kim" }] }),
    setSlackTeamKey: answer({ ...LINKED, teamKey: true }),
    onStateChanged: vi.fn(async (handler: () => void) => { changed = handler; return () => undefined; }),
    ...overrides,
  };
  await act(async () => { root.render(<SlackPage api={api as unknown as SlackApi} projects={[{ id: "p1", name: "claims" }]} />); });
  return { api, change: (next: SlackStatus) => act(async () => { status = next; changed(); }) };
}

const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].filter(item => item.getAttribute("aria-label") === name || item.textContent?.trim() === name).at(-1);
  if (!found) throw new Error(`no button ${name}`);
  return found;
};
const click = (name: string) => act(async () => { button(name).click(); });
const type = (label: string, value: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("SlackPage", () => {
  it("connects with two hidden tokens, then shows the code until somebody sends it", async () => {
    const { api, change } = await mount(OFF);
    expect(button("Connect").disabled).toBe(true);
    await type("App token", " xapp-1 ");
    await type("Bot token", "xoxb-1");
    expect([...document.querySelectorAll("input")].every(input => input.type === "password")).toBe(true);
    await click("Connect");
    expect(api.connectSlack).toHaveBeenCalledWith({ appToken: "xapp-1", botToken: "xoxb-1" });
    expect(host.textContent).toContain("K7QF-2MXP");
    expect(host.textContent).not.toContain("Channels");
    expect(api.slackDirectory).not.toHaveBeenCalled();
    await change(LINKED);
    expect(host.textContent).not.toContain("K7QF-2MXP");
    expect(host.textContent).toContain("@bridge takes orders from Sam");
    expect(api.slackDirectory).toHaveBeenCalledTimes(1);
  });

  it("keeps the form and says why when Slack refuses the tokens", async () => {
    await mount(OFF, { connectSlack: vi.fn(async () => { throw "Slack does not accept this token."; }) });
    await type("App token", "xapp-1");
    await type("Bot token", "xoxb-1");
    await click("Connect");
    expect(host.textContent).toContain("Slack does not accept this token.");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Bot token"]')!.value).toBe("xoxb-1");
  });

  it("says when a teammate still waits for an API key, and forgets the typed key once saved", async () => {
    const { api } = await mount({ ...LINKED, people: [{ id: "U2", name: "Kim" }] });
    expect(host.textContent).toContain("Waiting for a Claude API key");
    await type("API key", "sk-ant-api03-x");
    await click("Save key");
    expect(api.setSlackTeamKey).toHaveBeenCalledWith({ key: "sk-ant-api03-x" });
    expect(document.querySelector('input[aria-label="API key"]')).toBeNull();
    expect(host.innerHTML).not.toContain("sk-ant-api03-x");
  });

  it("removes a channel and a person", async () => {
    const { api } = await mount({ ...LINKED, channels: [{ id: "C1", name: "general", projectId: "p1" }], people: [{ id: "U2", name: "Kim" }] });
    await click("Remove general");
    expect(api.setSlackChannel).toHaveBeenCalledWith({ channelId: "C1", projectId: undefined });
    await click("Remove Kim");
    expect(api.setSlackPerson).toHaveBeenCalledWith({ personId: "U2", allowed: false });
  });

  it("disconnects only after the dialog is confirmed", async () => {
    const { api } = await mount(LINKED);
    await click("Disconnect");
    expect(api.disconnectSlack).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Disconnect Acme?");
    await click("Disconnect");
    expect(api.disconnectSlack).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Create the Slack app");
  });

  it("shows the connection's error, and a failed directory with a retry", async () => {
    const slackDirectory = vi.fn().mockRejectedValueOnce("The Slack app is missing the scope users:read.").mockResolvedValue(DIRECTORY);
    await mount(LINKED, { slackDirectory });
    expect(host.textContent).toContain("missing the scope users:read");
    await click("Try again");
    expect(host.textContent).toContain("Add a teammate");
    act(() => root.unmount());
    root = createRoot(host);
    await mount({ ...LINKED, state: "failed", lastError: "Slack no longer accepts the tokens." });
    expect(host.textContent).toContain("Slack no longer accepts the tokens.");
  });

  it("says why answers appear only once complete when Slack refuses live answers", async () => {
    await mount(LINKED);
    expect(host.textContent).not.toContain("Answers appear when complete");
    act(() => root.unmount());
    root = createRoot(host);
    await mount({ ...LINKED, streamError: "Slack does not show answers while they are written (not_allowed)." });
    expect(host.textContent).toContain("Answers appear when complete");
    expect(host.textContent).toContain("(not_allowed)");
  });

  it("asks to update and reinstall the app only while a permission is missing", async () => {
    await mount(LINKED);
    expect(host.textContent).not.toContain("Update the Slack app");
    act(() => root.unmount());
    root = createRoot(host);
    await mount({ ...LINKED, missingScopes: ["assistant:write"] });
    expect(host.textContent).toContain("Update the Slack app");
    expect(host.textContent).toContain("assistant:write");
    expect(host.textContent).toContain("install the app again");
  });
});
