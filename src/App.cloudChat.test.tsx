// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { resetCloudProjectsMock } from "./cloudProjectsMock";

// A cloud chat, driven through the real App on the mock backend: an ordinary
// new chat with "Cloud" chosen, whose agent asks for what it needs in the chat.

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  resetCloudProjectsMock("connected");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  store.set("bridge.chat.lastWorkspaceId", "demo-1");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await settle(20);
  const recommended = [...container.querySelectorAll("button")]
    .find(button => button.textContent === "Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle(40);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

async function settle(ms: number) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}
const byLabel = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => button.getAttribute("aria-label") === label);
const composer = () => container.querySelector<HTMLTextAreaElement>("textarea[placeholder]")!;
const text = () => container.textContent ?? "";

async function type(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(button: HTMLElement | null | undefined) {
  expect(button).toBeTruthy();
  await act(async () => button!.click());
  await settle(30);
}
async function choosePlace(name: RegExp) {
  await click(container.querySelector<HTMLElement>('[aria-label^="Where the agent works:"]'));
  await click([...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Where the agent works"] [role="menuitemradio"]')].find(entry => name.test(entry.textContent ?? "")));
}
async function send(words: string) {
  await type(composer(), words);
  await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle(120);
}

describe("cloud chat", () => {
  const button = (name: string) => [...container.querySelectorAll("button")].find(entry => entry.textContent === name);
  const card = () => container.querySelector('[aria-label="Cloud setup"]');
  const step = (name: string) => card()?.querySelector(`button[aria-label^="${name},"]`)?.getAttribute("aria-label");
  /** Approves in the browser: the mock's sign-in ends when the card asks again. */
  const signIn = async () => {
    await click([...card()!.querySelectorAll("button")].find(entry => entry.textContent === "Sign in to Codex"));
    await settle(1_700);
  };

  it("sets the project up in an ordinary chat, step by step, and asks in the same card", async () => {
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    expect(container.querySelector('[data-auto-mode="auto"]')).toBeNull();
    expect(container.querySelector('[role="radiogroup"][aria-label="Chat mode"]')).toBeNull();
    expect(text()).toContain("no cloud environment yet");
    await click(button("Set up"));
    await settle(120);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ workspaceId: "demo-1", cloud: true, overrides: { target: { kind: "direct" }, createWorktree: false, model: { harness: "codex" } } });
    expect(create.mock.calls[0][0].reservedId).toBeUndefined();
    expect(container.querySelector("[data-chat-location]")?.textContent).toMatch(/· Cloud$/);
    expect(text()).toContain("Set up your environment for this repo.");

    expect(card()?.textContent).toContain("Needs you");
    expect(step("Cloud computer")).toBe("Cloud computer, waiting, 9 sec");
    expect(step("Keys and websites")).toBe("Keys and websites, needs you, Sign in to Codex");
    await signIn();
    expect(step("Read the project")).toBe("Read the project, done, 30 sec");
    expect(container.querySelector('[aria-label="The agent needs you"]')).toBeNull();
    expect(card()?.textContent).toContain("PAYMENTS_SECRET_KEY");
    const file = () => card()!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Whole .env file"]')!;
    await type(file(), "nothing here");
    expect(card()?.querySelector('[role="alert"]')?.textContent).toContain("No keys in that");
    await type(file(), "# shop\nPAYMENTS_SECRET_KEY=not-a-real-key\nMAIL_API_KEY='not-a-real-key-2'\nPORT=4000\nEMPTY=\n");
    expect(file().value).toBe("");
    expect(card()?.querySelector('[role="alert"]')).toBeNull();
    expect(card()?.textContent).toContain("Also in your filePORT");
    const save = vi.spyOn(bridgeApi, "callCloudProjects");
    await click([...card()!.querySelectorAll("button")].find(entry => entry.textContent === "Save 3 keys"));
    expect(save).toHaveBeenCalledWith("post", expect.stringMatching(/\/keys$/), { values: { PAYMENTS_SECRET_KEY: "not-a-real-key", MAIL_API_KEY: "not-a-real-key-2", PORT: "4000" } });
    await click(byLabel("Allow api.payments.example"));

    expect(card()?.textContent).toContain("Ready");
    expect(step("Keys and websites")).toBe("Keys and websites, done, Given");
    expect(step("Clean run")).toBe("Clean run, done, 2 min");
    await click(card()!.querySelector<HTMLElement>('button[aria-label^="Install,"]'));
    expect(card()?.querySelector('[data-setup-window="What it ran"]')?.textContent).toContain("npm ci38 sec");
    expect(text()).toContain("The shop runs here.");
    expect(text()).not.toContain("not-a-real-key");
    await send("The cart drops its last item");
    expect(text()).toContain("It keeps it now.");
    expect(create).toHaveBeenCalledTimes(1);

    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    expect(text()).toContain("The agent works on its own computer");
    expect(button("Set up")).toBeUndefined();
  }, 20_000);

  it("fills every key from a file pasted into one field, and leaves out what the person does not want to give", async () => {
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    await click(button("Set up"));
    await settle(120);
    await signIn();
    const field = (name: string) => card()!.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
    const paste = async (name: string, words: string) => {
      const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => words } });
      await act(async () => { field(name).dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await paste("MAIL_API_KEY", "bm90LWEta2V5==")).toBe(false);
    expect(await paste("MAIL_API_KEY", "MAIL_API_KEY=not-a-real-key\nPAYMENTS_SECRET_KEY=not-a-real-key\nPORT=4000")).toBe(true);
    expect([field("MAIL_API_KEY").value, field("PAYMENTS_SECRET_KEY").value]).toEqual(["not-a-real-key", "not-a-real-key"]);
    await click(button("Leave out"));
    expect(card()?.textContent).not.toContain("PORT");
    expect(button("Save 2 keys")).toBeTruthy();
  });

  it("says under a new chat how far a setup is", async () => {
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    await click(button("Set up"));
    await settle(120);
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    expect(text()).toContain("Setting up, 1 of 6.");
    expect(button("Set up")).toBeUndefined();
  });

  it("asks above the composer in a chat that sets nothing up", async () => {
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    await send("The cart drops its last item");
    expect(container.querySelector('[aria-label="The agent needs you"]')?.textContent).toContain("Sign in to Codex");
    expect(card()).toBeNull();
  });

  it("goes back to an ordinary chat here", async () => {
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    await choosePlace(/^This /);
    expect(container.querySelector('[data-auto-mode="auto"]')).toBeTruthy();
    await send("An ordinary question");
    expect(create.mock.calls[0][0].cloud).toBeUndefined();
    expect(create.mock.calls[0][0].overrides?.target).toBeUndefined();
    expect(container.querySelector("[data-chat-location]")?.textContent ?? "").not.toContain("Cloud");
  });

  it("points to the settings when GitHub is not connected", async () => {
    resetCloudProjectsMock();
    await click(byLabel("New Chat"));
    await choosePlace(/^Cloud/);
    expect(text()).toContain("connect GitHub once");
    await click([...container.querySelectorAll("button")].find(button => button.textContent === "Set up Cloud"));
    for (let tries = 0; tries < 60 && !text().includes("Which agents"); tries++) await settle(50);
    expect(text()).toContain("Which agents do you use?");
  });
});
