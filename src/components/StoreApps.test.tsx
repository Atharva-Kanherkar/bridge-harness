// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketplaceScreen } from "./MarketplaceScreen";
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
    expect(names).toEqual(["Notes", "Trails", "Pulls", "Reviews", "Workflows", "Memory", "Mission Control", "Terminals", "Usage", "Projects", "Agents", "Outgoing"]);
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
    const confirm = [...host.querySelectorAll('[aria-label="Delete qa-broken?"] button')].find(node => node.textContent === "Delete") as HTMLButtonElement;
    await click(confirm);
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
    expect(host.querySelector('[aria-label="Delete Slack DM?"]')?.textContent).toContain("Delete every version of Slack DM?");
    const confirm = [...host.querySelectorAll('[aria-label="Delete Slack DM?"] button')].find(node => node.textContent === "Delete") as HTMLButtonElement;
    await click(confirm);
    expect(remove).toHaveBeenCalledWith("slack-dm");
    expect(mine()).toEqual([]);
    expect(host.textContent).toContain("No apps yet.");
  });
});
