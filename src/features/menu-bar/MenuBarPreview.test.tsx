// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { MenuBarSettings } from "../../protocol/generated/protocol";
import { EXAMPLE_REMAINING, layoutTokens } from "./layout";
import { MenuBarPreview, previewLines } from "./MenuBarPreview";

const settings = (overrides: Partial<MenuBarSettings> = {}) => ({
  schemaVersion: 1, enabled: true, codexEnabled: true, claudeEnabled: true, cursorEnabled: false, opencodeEnabled: false, antigravityEnabled: false, selectedProvider: "codex", opencodeWorkspace: null,
  displayMode: "remaining", quotaWindow: "session", showAccount: true, showTokens: true, showCost: true, refreshSeconds: 300, ...overrides,
}) as MenuBarSettings;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const draw = (overrides: Partial<MenuBarSettings> = {}, providers: string[] = ["codex", "claude"]) => act(() => root.render(<MenuBarPreview settings={settings(overrides)} providers={providers} />));
const items = () => [...host.querySelectorAll<HTMLElement>("[data-menu-item]")];
const caption = () => host.querySelector("figcaption")?.textContent;

it("draws what the display mode puts beside the icon, and says the number is an example", () => {
  draw();
  expect(items().map(item => item.textContent?.trim())).toEqual([layoutTokens.find(token => token.value === "remaining")!.example]);
  expect(caption()).toContain(`Example with ${EXAMPLE_REMAINING}%`);
  draw({ displayMode: "iconOnly" as MenuBarSettings["displayMode"] });
  expect(items()[0].textContent?.trim()).toBe("");
  expect(caption()).toContain("Icon only");
});

it("draws one item per favorite when they are separate, each with its own mark", () => {
  draw({ separateProviderIcons: true });
  expect(items().map(item => item.dataset.menuItem)).toEqual(["codex", "claude"]);
  draw({ separateProviderIcons: true }, []);
  expect(items()).toEqual([]);
  expect(caption()).toContain("no icon shows");
});

it("draws nothing, and says so, when Bridge is hidden from the menu bar", () => {
  draw({ enabled: false });
  expect(items()).toEqual([]);
  expect(host.querySelector("[data-menu-preview]")?.getAttribute("data-menu-preview")).toBe("hidden");
  expect(caption()).toContain("hidden");
});

it("follows a layout the person wrote, unless it has nothing to show or the icons are separate", () => {
  const statusLayout: MenuBarSettings["statusLayout"] = [["icon", "space", "used"], ["todayCost"]];
  expect(previewLines(settings({ statusLayout }))).toEqual(statusLayout);
  expect(previewLines(settings({ statusLayout, separateProviderIcons: true }))).toEqual([["icon", "space", "remaining"]]);
  expect(previewLines(settings({ statusLayout: [["space", "dot"]] }))).toEqual([["icon", "space", "remaining"]]);
  draw({ statusLayout });
  expect(items()[0].querySelectorAll(".whitespace-pre")).toHaveLength(2);
});
