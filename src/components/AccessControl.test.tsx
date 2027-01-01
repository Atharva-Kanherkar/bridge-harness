// @vitest-environment jsdom
// The composer's access control: the approval mode is chosen where the work
// happens, in plain words, with no warning tint — a mode is a setting, not an
// alarm.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCESS_NOTICE_KEY, accessWordsOnScreen, resetAccessNoticeForTests, settleAccessNotice } from "../accessNotice";
import { AccessControl, accessModeOf } from "./AccessControl";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  });
  // The menu follows its trigger with one; jsdom has none.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  resetAccessNoticeForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  resetAccessNoticeForTests();
});

const words = () => container.querySelector<HTMLElement>("[data-access-words]")!;

describe("AccessControl", () => {
  it("names the current mode and offers the other", () => {
    const onChange = vi.fn();
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={onChange} />); });
    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    expect(trigger.textContent).toContain("Full access");
    expect(trigger.className).not.toMatch(/warning/);
    act(() => { trigger.click(); });
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(items.map(item => item.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("Full access"), expect.stringContaining("User approval")]));
    const ask = items.find(item => item.textContent?.includes("User approval"))!;
    expect(items.every(item => !item.textContent?.includes("Bridge asks you before"))).toBe(true);
    expect(items.every(item => !item.textContent?.includes("Agents act without asking"))).toBe(true);
    act(() => { ask.click(); });
    expect(onChange).toHaveBeenCalledWith("ask");
  });

  it("reads 'User approval' when Bridge asks first, and does not fire for the current mode", () => {
    const onChange = vi.fn();
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: false }} onChange={onChange} />); });
    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    expect(trigger.textContent).toContain("User approval");
    act(() => { trigger.click(); });
    const same = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.includes("User approval"))!;
    act(() => { same.click(); });
    expect(onChange).not.toHaveBeenCalled();
  });

  // Contract: testing/feat-access-signal.md.
  it("says what Full access means until a message is sent, then keeps only its shield", () => {
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={() => undefined} />); });
    expect(words().dataset.accessWords).toBe("shown");
    expect(words().textContent).toBe("Full access · agents act without asking");
    act(() => settleAccessNotice());
    expect(words().dataset.accessWords).toBe("folded");
    expect(localStorage.getItem(ACCESS_NOTICE_KEY)).toBe("1");
    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    expect(trigger.getAttribute("aria-label")).toBe("Access: Full access");
    expect(trigger.dataset.tip).toBe("Full access. Agents act without asking. Approvals are granted for you.");
  });

  it("starts folded in a later window, once the words have been seen", () => {
    localStorage.setItem(ACCESS_NOTICE_KEY, "1");
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={() => undefined} />); });
    expect(words().dataset.accessWords).toBe("folded");
  });

  it("always names User approval, and spells Full access out again when it is chosen", () => {
    localStorage.setItem(ACCESS_NOTICE_KEY, "1");
    const onChange = vi.fn();
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: false }} onChange={onChange} />); });
    expect(words().dataset.accessWords).toBe("shown");
    expect(words().textContent).toBe("User approval");
    act(() => { container.querySelector<HTMLButtonElement>("button")!.click(); });
    act(() => { [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === "Full access")!.click(); });
    expect(onChange).toHaveBeenCalledWith("full");
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={onChange} />); });
    expect(words().dataset.accessWords).toBe("shown");
  });

  it("keeps its last shape, disabled, while another chat's settings load, and animates only the fold", () => {
    const draw = (policy?: { autoApproveProviderPermissions: boolean }) => act(() => { root.render(<AccessControl policy={policy} onChange={() => undefined} />); });
    draw({ autoApproveProviderPermissions: false });
    draw(undefined);
    expect(words().dataset.accessWords).toBe("shown");
    expect(words().textContent).toBe("User approval");
    expect(container.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
    expect(container.querySelector("button")!.getAttribute("aria-label")).not.toContain("User approval");
    draw({ autoApproveProviderPermissions: true });
    expect(words().textContent).toContain("Full access");
    expect(words().className).not.toContain("transition-");
    act(() => settleAccessNotice());
    expect(words().className).toContain("transition-");
    draw({ autoApproveProviderPermissions: false });
    expect(words().className).not.toContain("transition-");
  });

  it("follows an answer given in another window", () => {
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={() => undefined} />); });
    localStorage.setItem(ACCESS_NOTICE_KEY, "1");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: ACCESS_NOTICE_KEY })); });
    expect(words().dataset.accessWords).toBe("folded");
    localStorage.removeItem(ACCESS_NOTICE_KEY);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: ACCESS_NOTICE_KEY })); });
    expect(words().dataset.accessWords).toBe("shown");
    act(() => settleAccessNotice());
    expect(localStorage.getItem(ACCESS_NOTICE_KEY)).toBe("1");
  });

  it("counts the words as on screen only while Full access is spelled out and not hidden by width", () => {
    expect(accessWordsOnScreen()).toBe(false);
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={() => undefined} />); });
    expect(accessWordsOnScreen()).toBe(true);
    words().style.display = "none";
    expect(accessWordsOnScreen()).toBe(false);
    words().style.display = "";
    act(() => { root.render(<AccessControl policy={{ autoApproveProviderPermissions: false }} onChange={() => undefined} />); });
    expect(accessWordsOnScreen()).toBe(false);
  });

  it("waits, disabled, until the policy has loaded", () => {
    act(() => { root.render(<AccessControl policy={undefined} onChange={() => undefined} />); });
    expect(container.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
    expect(accessModeOf(undefined)).toBeNull();
    expect(accessModeOf({})).toBe("ask");
  });
});
