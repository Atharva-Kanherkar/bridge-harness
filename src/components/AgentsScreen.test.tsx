// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { openSearch } from "@/testing/controls";
import type { ConfigState } from "../types";
import { AgentsScreen } from "./AgentsScreen";

let host: HTMLDivElement;
let root: Root;
let stored: ConfigState;
const onOpenSettings = vi.fn();
const onError = vi.fn();

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onOpenSettings.mockClear();
  onError.mockClear();
  const base = await bridgeApi.configState();
  const mine = { ...base.agents[1], id: "mine", name: "Release scribe", description: "Writes the notes.", harness: "codex", isBuiltIn: false };
  stored = { ...base, agents: [...base.agents, mine] };
  vi.spyOn(bridgeApi, "configState").mockImplementation(async () => structuredClone(stored));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const render = async () => { await act(async () => root.render(<AgentsScreen adapters={[]} onOpenSettings={onOpenSettings} onError={onError} />)); await settle(); };
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.getAttribute("aria-label") === name || node.textContent?.trim().startsWith(name));
const click = async (name: string) => { await act(async () => { button(name)!.click(); }); await settle(); };
const rows = () => [...host.querySelectorAll("[data-slot='list-row-title']")].map(node => node.textContent);
const type = async (field: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("AgentsScreen", () => {
  it("lists the person's own agents first, then Bridge's, and filters to either", async () => {
    await render();
    expect(rows()[0]).toBe("Release scribe");
    expect(rows()).toHaveLength(stored.agents.length);
    await click("Personal");
    expect(rows()).toEqual(["Release scribe"]);
    await click("Built in");
    expect(rows()).not.toContain("Release scribe");
    expect(rows()).toHaveLength(stored.agents.length - 1);
  });

  it("searches names and descriptions, and offers the way back when nothing matches", async () => {
    await render();
    await type(await openSearch(host, "Search agents"), "writes the notes");
    expect(rows()).toEqual(["Release scribe"]);
    await type(await openSearch(host, "Search agents"), "nothing like this");
    expect(host.textContent).toContain("No agents match your search");
    await click("Show all agents");
    expect(rows()).toHaveLength(stored.agents.length);
  });

  it("opens an agent on the same editor as Settings, and comes back by its breadcrumb", async () => {
    await render();
    await click("Release scribe");
    expect(host.querySelector("h1, h2")?.textContent).toContain("Release scribe");
    expect([...host.querySelectorAll("input")].some(input => input.value === "Release scribe")).toBe(true);
    await click("All agents");
    expect(rows()[0]).toBe("Release scribe");
  });

  it("starts a new agent from the toolbar", async () => {
    await render();
    await click("New agent");
    expect(host.querySelector("[aria-current='page']")?.textContent).toBe("New agent");
  });

  it("says so when the list does not load, and tries again", async () => {
    vi.mocked(bridgeApi.configState).mockRejectedValueOnce(new Error("daemon away"));
    await render();
    expect(host.querySelector("[role='alert']")?.textContent).toContain("Agents didn't load");
    expect(button("New agent")?.disabled).toBe(true);
    await click("Try again");
    expect(rows()[0]).toBe("Release scribe");
  });

  it("links to the coding agents in Settings", async () => {
    await render();
    await click("Manage coding agents");
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });
});
