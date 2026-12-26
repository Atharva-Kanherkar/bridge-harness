// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { resetCloudProjectsMock } from "../cloudProjectsMock";
import { CloudScreen } from "./CloudScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const opened = vi.fn();

const passing = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const text = () => container.textContent ?? "";
const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(entry => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === name);
  if (!found) throw new Error(`no button "${name}" in: ${text()}`);
  return found;
};
const click = async (name: string) => { act(() => button(name).click()); await passing(); };
const type = (label: string, value: string) => act(() => {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]:not(form)`);
  if (!field) throw new Error(`no field "${label}"`);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
async function mount() {
  act(() => root.render(<CloudScreen onOpenUrl={opened} />));
  await passing();
}
async function openProject() {
  await mount();
  act(() => [...container.querySelectorAll("button")].find(entry => entry.textContent?.includes("acme/storefront"))?.click());
  await passing();
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  opened.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("CloudScreen", () => {
  it("goes from connecting GitHub to a pull request", async () => {
    resetCloudProjectsMock();
    await mount();
    await click("Connect GitHub");
    expect(opened).toHaveBeenCalledWith("https://github.com/login/oauth/authorize");
    expect(text()).toContain("7F3A-19CE");
    await passing(5_000);
    await click("Set up acme/storefront");
    expect(text()).toContain("Getting a computer ready");

    await passing(10_000);
    await click("Open Claude");
    expect(opened).toHaveBeenLastCalledWith(expect.stringContaining("https://claude.ai/oauth/"));
    type("Code from Claude", "abc#def");
    await click("Continue");
    expect(text()).toContain("setting up the project");

    await passing(10_000);
    expect(text()).toContain("The agent needs you");
    await click("Paste a .env file");
    type(".env file", "PAYMENTS_SECRET_KEY=not-a-real-key\nMAIL_API_KEY=also-not-real\nUNRELATED=x");
    await click("Fill in the keys below");
    await click("Save 2 keys");
    await click("Allow api.payments.example");
    type("Your answer", "The shopper");
    await click("Answer");
    expect(text()).toContain("setting up the project");

    await passing(30_000);
    expect(text()).toContain("Ready for work");
    type("Task", "The cart drops its last item");
    await click("Start");
    await passing(12_000);
    await click("Open #128");
    expect(opened).toHaveBeenLastCalledWith("https://github.com/acme/storefront/pull/128");
  });

  it("sends only the keys that were asked for", async () => {
    resetCloudProjectsMock("waiting");
    const call = vi.spyOn(bridgeApi, "callCloudProjects");
    await openProject();
    await click("Paste a .env file");
    type(".env file", "MAIL_API_KEY=not-a-real-key\nUNRELATED=private");
    await click("Fill in the keys below");
    await click("Save key");
    expect(call).toHaveBeenCalledWith("post", expect.stringMatching(/\/keys$/), { values: { MAIL_API_KEY: "not-a-real-key" } });
    expect(JSON.stringify(call.mock.calls)).not.toContain("private");
  });

  it("keeps the typed keys and says why when they could not be saved", async () => {
    resetCloudProjectsMock("waiting");
    await openProject();
    type("MAIL_API_KEY", "not-a-real-key");
    vi.spyOn(bridgeApi, "callCloudProjects").mockResolvedValue({ status: 400, body: { error: "invalid", detail: "too_large" } });
    await click("Save key");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("too large to store");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="MAIL_API_KEY"]')?.value).toBe("not-a-real-key");
  });

  it("says no to a website without waiting for the rest", async () => {
    resetCloudProjectsMock("waiting");
    await openProject();
    await click("Do not allow api.payments.example");
    expect(text()).not.toContain("api.payments.example");
    expect(text()).toContain("The agent needs you");
  });

  it("shows why it stopped and can try again", async () => {
    resetCloudProjectsMock("stopped");
    await openProject();
    expect(text()).toContain("It resets at 3pm");
    await click("Try again");
    expect(text()).toContain("setting up the project");
  });

  it("explains an account that cloud projects are not open to", async () => {
    vi.spyOn(bridgeApi, "callCloudProjects").mockResolvedValue({ status: 403, body: { error: "not_open_yet" } });
    await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not open to this account yet");
  });
});
