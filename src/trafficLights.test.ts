import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(join(__dirname, path), "utf8");

const rows = (readdirSync(join(__dirname, "components"), { recursive: true }) as string[])
  .filter(path => path.endsWith(".tsx") && !path.endsWith(".test.tsx"))
  .map(path => ({ path, source: read(join("components", path)) }))
  .filter(({ source }) => source.includes("u-traffic-inset"));

describe("rows beside the macOS window buttons", () => {
  it("finds every row that makes room for them", () => {
    expect(rows.map(({ path }) => path).sort()).toEqual([
      "AppTitleBar.tsx",
      "BridgeSidebar.tsx",
      "SessionToolbar.tsx",
      "settings/SettingsRail.tsx",
      "ui/app-toolbar.tsx",
    ]);
  });

  it.each(rows)("$path is as tall as the title bar, with nothing pushing it off centre", ({ source }) => {
    const at = source.indexOf("u-traffic-inset");
    const nearby = source.slice(Math.max(0, at - 700), at + 100);
    expect(nearby).toMatch(/traffic:(min-)?h-13\b/);
    expect(nearby).not.toMatch(/traffic:p[tby]-/);
  });

  it("carries the row across the Settings page", () => {
    expect(read("components/SettingsScreen.tsx")).toMatch(/data-tauri-drag-region="deep"[^>]*traffic:h-13/);
  });

  it("asks AppKit for the title bar those rows match", () => {
    expect(read("../src-tauri/src/window_chrome.rs")).toContain("NSWindowToolbarStyle::Unified)");
  });
});
