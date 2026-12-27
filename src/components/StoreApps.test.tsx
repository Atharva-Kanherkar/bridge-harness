// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketplaceScreen } from "./MarketplaceScreen";
import { AppNavigationContext } from "../apps/navigation";
import { PIN_LIMIT_MESSAGE } from "../apps/pins";
import { enabledApps, loadApps, pinsOf, resetAppsStore, useApps } from "../apps/store";
import { resetMockApps } from "../appsMock";
import { bridgeApi } from "../api";
import { chooseMenuItem, menuItems, openMenuItem } from "../testing/controls";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  resetMockApps();
  resetAppsStore();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  resetMockApps();
  resetAppsStore();
  vi.restoreAllMocks();
});

const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = (element: HTMLElement | null) => act(async () => { element!.click(); });
const status = () => host.querySelector('[role="status"]')?.textContent;
const corePins = async () => pinsOf((await bridgeApi.listApps()).apps);

/** What an app's More menu offers, closing it again. */
const offered = async (app: string) => {
  await openMenuItem(host, `More for ${app}`, "");
  const labels = menuItems().map(item => item.getAttribute("aria-label") ?? item.textContent ?? "");
  await act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label="More for ${app}"]`)!.click(); });
  return labels;
};
const manage = (app: string, action: string) => chooseMenuItem(host, `More for ${app}`, action);

async function render(ui: React.ReactElement) {
  await act(async () => root.render(ui));
  await act(async () => { await loadApps(); });
}

describe("the Store's Apps tab", () => {
  it("opens first, lists every app but the Store, and loads no plugin catalog", async () => {
    const catalog = vi.spyOn(bridgeApi, "marketplaceCatalog");
    await render(<MarketplaceScreen />);
    const names = [...host.querySelectorAll('[aria-label="Installed apps"] [data-slot="list-row-title"]')].map(node => node.textContent);
    expect(names).toEqual(["Notes", "Trails", "Pulls", "Reviews", "Bench", "Workflows", "Memory", "Mission Control", "Terminals", "Usage", "Projects", "Agents", "Outgoing"]);
    expect(host.querySelector('[aria-label="Store sections"] [aria-selected="true"]')?.textContent).toBe("Apps");
    expect(catalog).not.toHaveBeenCalled();
    expect(await offered("Outgoing"), "a card-only app has nothing to open or pin").toEqual(["Turn Outgoing off"]);
  });

  it("draws each built-in app with its line glyph, not chat's icon", async () => {
    await render(<MarketplaceScreen />);
    const glyph = (id: string) => host.querySelector(`[data-app="${id}"] svg`)?.getAttribute("class") ?? "";
    expect(glyph("workflows")).toContain("lucide-waypoints");
    expect(glyph("notes")).toContain("lucide-file-pen-line");
    expect(glyph("usage")).toContain("lucide-chart-line");
    expect(host.querySelector('[data-app="workflows"] svg')?.getAttribute("stroke-width")).toBe("1.6");
  });

  it("pins and unpins through core, and shows core's refusal of a fourth pin", async () => {
    await render(<MarketplaceScreen />);
    await manage("Notes", "Pin Notes");
    expect(await corePins()).toEqual(["notes"]);
    expect(status()).toBe("Pinned Notes to the sidebar.");
    expect(await offered("Notes")).toContain("Unpin Notes");
    await manage("Pulls", "Pin Pulls");
    await manage("Usage", "Pin Usage");
    await manage("Memory", "Pin Memory");
    expect(await corePins()).toEqual(["notes", "pulls", "usage"]);
    expect(status()).toBe(PIN_LIMIT_MESSAGE);
    await manage("Pulls", "Unpin Pulls");
    expect(await corePins()).toEqual(["notes", "usage"]);
  });

  it("turns an app off and on, which takes it out of the launcher and unpins it", async () => {
    let launcher: readonly string[] = [];
    function Launcher() {
      launcher = enabledApps(useApps()).map(app => app.id);
      return null;
    }
    await render(<><MarketplaceScreen /><Launcher /></>);
    await manage("Notes", "Pin Notes");
    expect(launcher).toContain("notes");
    await manage("Notes", "Turn Notes off");
    expect(status()).toBe("Turned Notes off. New chats no longer get its tools.");
    expect(launcher).not.toContain("notes");
    expect(await corePins()).toEqual([]);
    expect(button("More for Notes"), "an app that is off has nothing to pin or open").toBeNull();
    expect(host.querySelector('[data-app="notes"]')?.getAttribute("data-enabled")).toBe("false");
    await click(button("Turn Notes on"));
    expect(launcher).toContain("notes");
    expect(button("More for Store"), "the Store cannot be turned off").toBeNull();
  });

  it("lists a beta app as off, and turns it on only when asked", async () => {
    let launcher: readonly string[] = [];
    function Launcher() {
      launcher = enabledApps(useApps()).map(app => app.id);
      return null;
    }
    await render(<><MarketplaceScreen /><Launcher /></>);
    const row = () => host.querySelector('[data-app="bench"]');
    expect(row()?.getAttribute("data-enabled")).toBe("false");
    expect(row()?.textContent).toContain("Beta");
    expect(launcher).not.toContain("bench");
    await click(button("Turn Bench on"));
    expect(launcher).toContain("bench");
    await manage("Bench", "Turn Bench off");
    expect(launcher).not.toContain("bench");
  });

  it("opens an app", async () => {
    const onOpenApp = vi.fn();
    await render(<MarketplaceScreen onOpenApp={onOpenApp} />);
    await click(button("Open Usage"));
    expect(onOpenApp).toHaveBeenCalledWith("usage");
  });
});

describe("My apps", () => {
  const mine = () => [...host.querySelectorAll('[aria-label="My apps"] [data-slot="list-row-title"]')].map(node => node.textContent);
  const alert = () => host.querySelector('[role="alert"]');
  const text = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label) as HTMLButtonElement | undefined;
  const confirmButton = (app: string, label: string) => [...document.body.querySelectorAll(`[role="dialog"][aria-label="Delete ${app}?"] button`)].find(node => node.textContent === label) as HTMLButtonElement;

  it("shows a skeleton while loading, never \"No apps yet\"", async () => {
    vi.spyOn(bridgeApi, "listApps").mockReturnValue(new Promise(() => undefined));
    await act(async () => root.render(<MarketplaceScreen />));
    expect(host.querySelector('[aria-label="Loading your apps"]')).not.toBeNull();
    expect(host.textContent).not.toContain("No apps yet");
  });

  it("a failed catalogue shows an error with Retry, and Retry loads the list", async () => {
    const list = vi.spyOn(bridgeApi, "listApps").mockRejectedValue(new Error("Bridge daemon is unreachable"));
    await render(<MarketplaceScreen onOpenApp={vi.fn()} />);
    expect(alert()?.textContent).toContain("Couldn't load your apps");
    expect(alert()?.textContent).toContain("Bridge's background service isn't responding.");
    expect(host.textContent, "a failure never reads as an empty list").not.toContain("No apps yet");
    expect(host.textContent).toContain("Your apps show here once the list loads.");
    list.mockRestore();
    await click(text("Retry")!);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(alert()).toBeNull();
    expect(mine()).toEqual(["Slack DM"]);
  });

  it("a failed reread keeps the list and says so", async () => {
    const list = vi.spyOn(bridgeApi, "listApps");
    await render(<MarketplaceScreen onOpenApp={vi.fn()} />);
    list.mockRejectedValueOnce(new Error("database is locked"));
    await act(async () => { await loadApps(); });
    expect(alert()?.textContent).toContain("Couldn't refresh your apps");
    expect(alert()?.textContent).toContain("Showing the last list.");
    expect(mine()).toEqual(["Slack DM"]);
  });

  it("an unreadable app is listed as unreadable and can be deleted after confirming", async () => {
    const listed = await bridgeApi.listApps();
    vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...listed, unreadablePersonal: [{ id: "qa-broken", version: 3 }] });
    const remove = vi.spyOn(bridgeApi, "deletePersonalApp").mockResolvedValue({ apps: [] });
    await render(<MarketplaceScreen onOpenApp={vi.fn()} />);
    expect(mine(), "the readable app is still listed").toContain("Slack DM");
    const row = host.querySelector('[data-personal-app-unreadable="qa-broken"]')!;
    expect(row.textContent).toContain("Unreadable");
    expect(row.textContent).toContain("stored version 3");
    await click(button("Delete qa-broken"));
    expect(remove).not.toHaveBeenCalled();
    await click(confirmButton("qa-broken", "Delete"));
    expect(remove).toHaveBeenCalledWith("qa-broken");
  });

  it("lists the person's apps with their connection, and opens one in its pane", async () => {
    const onOpenApp = vi.fn();
    await render(<MarketplaceScreen onOpenApp={onOpenApp} />);
    expect(mine()).toEqual(["Slack DM"]);
    expect(host.querySelector('[data-personal-app="slack-dm"]')?.textContent).toContain("claude.ai Slack · via Claude Code · v1");
    await click(button("Open Slack DM"));
    expect(onOpenApp).toHaveBeenCalledWith("personal:slack-dm");
  });

  it("a row names a non-default account and project", async () => {
    const listed = await bridgeApi.listApps();
    vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...listed, personal: listed.personal!.map(entry => ({ ...entry, app: { ...entry.app, harness: "codex", account: "work", cwd: "/Users/me/repo" } })) });
    await render(<MarketplaceScreen onOpenApp={vi.fn()} />);
    expect(host.querySelector('[data-personal-app="slack-dm"]')?.textContent).toContain("claude.ai Slack · via Codex · work account · project repo · v1");
  });

  it("pins, turns off and on, and deletes only after confirming", async () => {
    await render(<MarketplaceScreen onOpenApp={vi.fn()} />);
    await manage("Slack DM", "Pin Slack DM");
    const listed = await bridgeApi.listApps();
    expect(pinsOf(listed.apps, listed.personal)).toEqual(["personal:slack-dm"]);
    await manage("Slack DM", "Turn Slack DM off");
    expect(status()).toContain("Writes waiting for approval were cancelled");
    expect(button("Open Slack DM"), "an app that is off does not open").toBeNull();
    const off = await bridgeApi.listApps();
    expect(pinsOf(off.apps, off.personal), "off unpins").toEqual([]);
    await click(button("Turn Slack DM on"));
    const remove = vi.spyOn(bridgeApi, "deletePersonalApp");
    await manage("Slack DM", "Delete Slack DM");
    expect(remove).not.toHaveBeenCalled();
    const dialog = document.body.querySelector('[role="dialog"][aria-label="Delete Slack DM?"]')!;
    expect(host.contains(dialog), "a modal over the window, wherever the row is scrolled").toBe(false);
    expect(dialog.textContent).toContain("Every version of Slack DM is deleted");
    // Cancel closes it and deletes nothing.
    await click(confirmButton("Slack DM", "Cancel"));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    await manage("Slack DM", "Delete Slack DM");
    await click(confirmButton("Slack DM", "Delete"));
    expect(remove).toHaveBeenCalledWith("slack-dm");
    expect(status()).toContain("Deleted Slack DM.");
    expect(mine()).toEqual([]);
    expect(host.textContent).toContain("No apps yet.");
  });
});

describe("the Store after #1562", () => {
  const navigation = { openApp: vi.fn(), startAppChat: vi.fn() };
  const store = (ui: React.ReactElement) => render(<AppNavigationContext.Provider value={navigation}>{ui}</AppNavigationContext.Provider>);
  const named = (label: string) => [...host.querySelectorAll("button")].filter(node => node.textContent?.includes(label)) as HTMLButtonElement[];
  const search = async (value: string) => {
    const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Search your apps"]');
    if (!field()) await click(host.querySelector<HTMLButtonElement>('button[aria-label="Search your apps"]'));
    const input = field()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const headings = () => [...host.querySelectorAll("h1, h2, h3")].map(node => node.textContent);

  it("lists My apps before the built-ins and offers Build an MCP app beside search", async () => {
    await store(<MarketplaceScreen onOpenApp={vi.fn()} />);
    const titles = headings();
    expect(titles.indexOf("My apps")).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf("My apps")).toBeLessThan(titles.indexOf("Built into Bridge"));
    expect(named("Build an MCP app")).toHaveLength(1);
    await click(named("Build an MCP app")[0]);
    expect(navigation.startAppChat).toHaveBeenCalledWith(expect.stringContaining("apps_draft"));
  });

  it("without a window to start a chat in, no Build action is drawn", async () => {
    await render(<MarketplaceScreen onOpenApp={vi.fn()} />);
    expect(named("Build an MCP app")).toHaveLength(0);
  });

  it("the empty state explains the flow with an example and its own Build action", async () => {
    const listed = await bridgeApi.listApps();
    vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...listed, personal: [] });
    await store(<MarketplaceScreen onOpenApp={vi.fn()} />);
    expect(host.textContent).toContain("No apps yet.");
    expect(host.textContent).toContain("Show pull requests waiting for my review, oldest first.");
    expect(named("Build an MCP app"), "the toolbar's and the empty state's").toHaveLength(2);
  });

  it("finds an app by its intent, as the launcher does, and hides the group with no match", async () => {
    await store(<MarketplaceScreen onOpenApp={vi.fn()} />);
    await search("teammate");
    expect(host.querySelector('[data-personal-app="slack-dm"]')).not.toBeNull();
    expect(headings(), "no empty Built into Bridge heading").not.toContain("Built into Bridge");
    expect(host.querySelector('[aria-label="Installed apps"]')).toBeNull();
    await search("usage");
    expect(headings()).toContain("Built into Bridge");
    expect(headings(), "and no empty My apps heading").not.toContain("My apps");
    await search("zzz-nothing");
    expect(host.textContent).toContain("No apps match your search");
    expect(named("Build an MCP app").length, "the no-match state offers to build it").toBeGreaterThanOrEqual(2);
  });

  it("an unreadable app that holds a pin is counted and can be unpinned by id", async () => {
    const listed = await bridgeApi.listApps();
    const list = vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...listed, unreadablePersonal: [{ id: "qa-broken", version: 3, pinned: 0 }] });
    const unpin = vi.spyOn(bridgeApi, "setAppPinned").mockResolvedValue({ ...listed, unreadablePersonal: [{ id: "qa-broken", version: 3 }] });
    await store(<MarketplaceScreen onOpenApp={vi.fn()} />);
    expect(host.textContent).toContain("1 of 3 pinned");
    expect(host.querySelector('[data-personal-app-unreadable="qa-broken"]')!.textContent).toContain("still holds a sidebar pin");
    list.mockRestore();
    await click(button("Unpin qa-broken"));
    expect(unpin).toHaveBeenCalledWith("qa-broken", false);
    expect(host.textContent).toContain("0 of 3 pinned");
    expect(button("Unpin qa-broken")).toBeNull();
  });

  it("a saved row offers Edit in chat, which starts a chat naming the app id", async () => {
    await store(<MarketplaceScreen onOpenApp={vi.fn()} />);
    await manage("Slack DM", "Edit Slack DM in chat");
    expect(navigation.startAppChat).toHaveBeenLastCalledWith(expect.stringContaining("(app_id: slack-dm), starting from version 1"), { harness: "claude", account: undefined, cwd: undefined });
  });

  it("action feedback is a sticky notice at the top of the list", async () => {
    await store(<MarketplaceScreen onOpenApp={vi.fn()} />);
    await manage("Usage", "Pin Usage");
    const notice = host.querySelector("[data-store-notice]")!;
    expect(notice.textContent).toBe("Pinned Usage to the sidebar.");
    expect(notice.className).toContain("sticky");
    expect(notice.compareDocumentPosition(host.querySelector('[aria-label="My apps"]')!) & Node.DOCUMENT_POSITION_FOLLOWING, "above every row").toBeTruthy();
  });
});
