import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";

const SETTINGS_MODULES = [
  "src/components/SettingsScreen.tsx",
  "src/components/PromptStudio.tsx",
  "src/components/ManagedAgentsPanel.tsx",
  "src/components/OpenCodeHarnessSettings.tsx",
  "src/components/WorkSettingsSection.tsx",
  "src/components/ImportHarnessSection.tsx",
];

function settingsKitFiles(): string[] {
  const dir = "src/components/settings";
  return readdirSync(dir)
    .filter(name => [".ts", ".tsx"].includes(extname(name)) && !name.includes(".test."))
    .map(name => join(dir, name));
}

describe("Settings icons", () => {
  it("watches every module the Settings screen is made of", () => {
    const kit = settingsKitFiles();
    expect(kit.length).toBeGreaterThan(5);
    expect(kit).toContain("src/components/settings/kit.tsx");
    expect(kit).toContain("src/components/settings/SettingsRail.tsx");
  });

  it("uses the shared Lucide icon family", () => {
    const offenders = [...SETTINGS_MODULES, ...settingsKitFiles()]
      .filter(path => /from\s+["']@phosphor-icons\/react["']/.test(readFileSync(path, "utf8")));
    expect(offenders, "Settings uses lucide-react").toEqual([]);
  });

  it("uses no native select and no native checkbox in its source", () => {
    const offenders = [...SETTINGS_MODULES, ...settingsKitFiles()]
      .filter(path => {
        const source = readFileSync(path, "utf8");
        return /<select\b/.test(source) || /type=["']checkbox["']/.test(source);
      });
    expect(offenders).toEqual([]);
  });
});
