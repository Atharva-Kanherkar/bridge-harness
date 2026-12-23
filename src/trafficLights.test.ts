import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const LIGHTS_CENTRE = 20;
const ROW_HEIGHTS: Record<string, number> = { "h-11": 44, "min-h-12": 48, "h-14": 56 };

const read = (path: string) => readFileSync(join(__dirname, path), "utf8");
const step = (source: string, name: string) => Number(source.match(new RegExp(`traffic:${name}-(\\d+)`))?.[1] ?? 0) * 4;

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

  it.each(rows)("$path centres its controls on the buttons", ({ source }) => {
    const at = source.indexOf("u-traffic-inset");
    const nearby = source.slice(Math.max(0, at - 700), at + 100);
    const height = [...nearby.matchAll(/(?<=[\s"])(h-11|min-h-12|h-14)(?=\s)/g)].at(-1)?.[1] ?? "";
    const top = step(nearby, "pt");
    const bottom = step(nearby, "pb");
    expect(top + (ROW_HEIGHTS[height] - top - bottom) / 2).toBe(LIGHTS_CENTRE);
  });

  it("asks AppKit for the compact toolbar that puts the buttons on that line", () => {
    expect(read("../src-tauri/src/window_chrome.rs")).toContain("NSWindowToolbarStyle::UnifiedCompact");
  });
});
