// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import type { AccountStatus } from "./protocol/generated/protocol";

const signedOut: AccountStatus = { state: "signed_out", available: true };
const signedIn: AccountStatus = { state: "signed_in", available: true, user: { id: "user_1", email: "ada@example.com", name: "Ada Lovelace" } };

let container: HTMLDivElement;
let root: Root;

const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
};

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await bridgeApi.resetModelProfiles();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const store = new Map<string, string>();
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
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const row = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Open settings for"]');

async function start() {
  await act(async () => { root = createRoot(container); root.render(<App />); });
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
}

it("keeps the newest account when an older read answers last", async () => {
  const hints: Array<() => void> = [];
  vi.spyOn(bridgeApi, "onAccountChanged").mockImplementation(async handler => { hints.push(handler); return () => {}; });
  const read = vi.spyOn(bridgeApi, "accountStatus").mockResolvedValue(signedIn);
  await start();
  expect(row()!.textContent).toContain("Ada Lovelace");

  let answerOlder = (_status: AccountStatus) => {};
  const older = new Promise<AccountStatus>(resolve => { answerOlder = resolve; });
  read.mockReturnValue(older);
  await act(async () => hints.forEach(hint => hint()));
  read.mockResolvedValue(signedOut);
  await act(async () => hints.forEach(hint => hint()));
  await settle();
  expect(row()!.textContent).not.toContain("Ada Lovelace");
  await act(async () => answerOlder(signedIn));
  await settle();
  expect(row()!.textContent).not.toContain("Ada Lovelace");
});

it("sees an account that changes while the hint is being wired", async () => {
  let status = signedOut;
  vi.spyOn(bridgeApi, "accountStatus").mockImplementation(async () => status);
  vi.spyOn(bridgeApi, "onAccountChanged").mockImplementation(async () => {
    await Promise.resolve();
    status = signedIn;
    return () => {};
  });
  await start();
  expect(row()!.textContent).toContain("Ada Lovelace");
});

it("drops the account from the sidebar after signing out there", async () => {
  await bridgeApi.beginAccountSignIn();
  await vi.waitFor(async () => expect((await bridgeApi.accountStatus()).state).toBe("signed_in"), { timeout: 5_000 });
  await start();
  expect(row()!.textContent).toContain("Ada Lovelace");
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!.click());
  const signOut = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === "Sign out")!;
  await act(async () => signOut.click());
  await settle();
  expect(row()!.textContent).not.toContain("Ada Lovelace");
});
