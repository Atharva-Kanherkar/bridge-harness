// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { resetCloudProjectsMock } from "../../cloudProjectsMock";
import * as externalLinks from "../../externalLinks";
import { CloudPage } from "./CloudPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let opened: ReturnType<typeof vi.fn>;

const passing = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const text = () => container.textContent ?? "";
const alert = () => container.querySelector('[role="alert"]')?.textContent;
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
  act(() => root.render(<CloudPage />));
  await passing();
}
async function openProject() {
  await mount();
  act(() => [...container.querySelectorAll("button")].find(entry => entry.textContent?.includes("acme/storefront"))?.click());
  await passing();
}

beforeEach(() => {
  vi.useFakeTimers();
  opened = vi.fn();
  vi.spyOn(externalLinks, "openInSystemBrowser").mockImplementation(async url => { opened(url); });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Cloud settings", () => {
  it("sets a project up once: GitHub, repository, Claude, keys", async () => {
    resetCloudProjectsMock();
    await mount();
    await click("Connect");
    expect(opened).toHaveBeenCalledWith("https://github.com/login/oauth/authorize");
    expect(text()).toContain("7F3A-19CE");
    await passing(5_000);
    await click("Add acme/storefront");
    expect(text()).toContain("Getting a computer ready");

    await passing(10_000);
    await click("Open Claude");
    expect(opened).toHaveBeenLastCalledWith(expect.stringContaining("https://claude.ai/oauth/"));
    type("Code from Claude", "wrong");
    await click("Continue");
    expect(alert()).toContain("did not accept that code");
    type("Code from Claude", "abc#def");
    await click("Continue");
    expect(text()).toContain("Ready");

    type("Keys to add", "PAYMENTS_SECRET_KEY=not-a-real-key\nMAIL_API_KEY='also-not-real'");
    await click("Save 2 keys");
    expect(button("Remove MAIL_API_KEY")).toBeTruthy();
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Keys to add"]:not(form)')?.value).toBe("");
    type("Website", "api.example.com");
    await click("Allow");
    expect(button("Remove api.example.com")).toBeTruthy();
    await click("Remove api.example.com");
    expect(text()).not.toContain("api.example.com");
  });

  it("keeps the typed keys and says why when they could not be saved", async () => {
    resetCloudProjectsMock("ready");
    await openProject();
    type("Keys to add", "MAIL_API_KEY=not-a-real-key");
    vi.spyOn(bridgeApi, "callCloudProjects").mockResolvedValue({ status: 400, body: { error: "bad_request", detail: "too_large" } });
    await click("Save key");
    expect(alert()).toContain("too large to store");
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Keys to add"]:not(form)')?.value).toBe("MAIL_API_KEY=not-a-real-key");
  });

  it("answers from here too, and only with the keys that were asked for", async () => {
    resetCloudProjectsMock("waiting");
    const call = vi.spyOn(bridgeApi, "callCloudProjects");
    await openProject();
    await click("Paste a .env file");
    type(".env file", "MAIL_API_KEY=not-a-real-key\nUNRELATED=private");
    await click("Fill in the keys below");
    await click("Save key");
    expect(call).toHaveBeenCalledWith("post", expect.stringMatching(/\/keys$/), { values: { MAIL_API_KEY: "not-a-real-key" } });
    expect(JSON.stringify(call.mock.calls)).not.toContain("private");
    await click("Do not allow api.payments.example");
    expect(text()).not.toContain("api.payments.example");
  });

  it("shows why it stopped and can try again", async () => {
    resetCloudProjectsMock("stopped");
    await openProject();
    expect(text()).toContain("The computer did not start.");
    await click("Try again");
    expect(text()).toContain("Getting a computer ready");
  });

  it("removes a project after asking", async () => {
    resetCloudProjectsMock("ready");
    await openProject();
    await click("Remove project");
    await passing(500);
    act(() => [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(entry => entry.textContent === "Remove")?.click());
    await passing(500);
    expect(button("Add acme/storefront")).toBeTruthy();
  });

  it("explains an account that Bridge Cloud is not open to", async () => {
    vi.spyOn(bridgeApi, "callCloudProjects").mockResolvedValue({ status: 403, body: { error: "not_open_yet" } });
    await mount();
    expect(alert()).toContain("not open to this account yet");
  });
});
