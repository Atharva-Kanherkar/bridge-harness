// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountStatus } from "../protocol/generated/protocol";
import { SidebarAccount, type SidebarAccountProps } from "./SidebarAccount";

const signedOut: AccountStatus = { state: "signed_out", available: true };
const signedIn: AccountStatus = { state: "signed_in", available: true, user: { id: "user_1", email: "ada@example.com", name: "Ada Lovelace" } };

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function mount(overrides: Partial<SidebarAccountProps> = {}) {
  const props = { localName: "ada", settingsActive: false, onOpenSettings: vi.fn(), onOpenAccount: vi.fn(), onSignOut: vi.fn(), onShowUpdate: vi.fn(), ...overrides };
  await act(async () => root.render(<SidebarAccount {...props} />));
  return props;
}

const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = (element: HTMLElement) => act(async () => element.click());
const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];
const choose = async (label: string) => {
  await click(button("Account menu")!);
  await click(items().find(item => item.textContent === label)!);
};

it("shows who is signed in, and opens their account or signs them out", async () => {
  const props = await mount({ account: signedIn });
  expect(host.textContent).toContain("Ada Lovelace");
  expect(host.textContent).toContain("ada@example.com");
  await click(button("Open settings for Ada Lovelace")!);
  expect(props.onOpenSettings).toHaveBeenCalledOnce();
  await click(button("Account menu")!);
  expect(items().map(item => item.textContent)).toEqual(["Settings", "Account", "Sign out"]);
  await click(button("Account menu")!);
  await choose("Account");
  expect(props.onOpenAccount).toHaveBeenCalledOnce();
  await choose("Sign out");
  expect(props.onSignOut).toHaveBeenCalledOnce();
});

it("shows only the local name signed out, and keeps sign-in inside the menu", async () => {
  const props = await mount({ account: signedOut });
  expect(button("Open settings for ada")!.textContent).toBe("Aada");
  expect(host.textContent).not.toContain("Sign in");
  await choose("Sign in to Bridge");
  expect(props.onOpenAccount).toHaveBeenCalledOnce();
});

it("never mentions an account in a build without sign-in", async () => {
  const props = await mount({ account: { state: "signed_out", available: false } });
  expect(button("Account menu")).toBeNull();
  await click(button("Settings")!);
  expect(props.onOpenSettings).toHaveBeenCalledOnce();
});

it("names a person without a name by their email, once", async () => {
  await mount({ account: { ...signedIn, user: { id: "user_1", email: "ada@example.com", name: " " } } });
  expect(host.textContent).toBe("Aada@example.com");
});

it("falls back to initials when the picture does not load", async () => {
  await mount({ account: { ...signedIn, user: { ...signedIn.user!, avatarUrl: "https://example.com/ada.png" } } });
  const picture = host.querySelector("img")!;
  await act(async () => { picture.dispatchEvent(new Event("error")); });
  expect(host.querySelector("img")).toBeNull();
  expect(host.textContent).toContain("AL");
});

it("offers a waiting update", async () => {
  const props = await mount({ account: signedOut, updateVersion: "0.42.0" });
  await click(button("Update to Bridge 0.42.0")!);
  expect(props.onShowUpdate).toHaveBeenCalledOnce();
});
