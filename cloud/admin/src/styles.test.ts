import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const HERE = __dirname;
const UI_KIT = join(HERE, "..", "..", "..", "src", "components", "ui");

describe("console styles", () => {
  // Tailwind scans from the console's own root, so the shared kit's classes
  // (the switch's size, the dialog's layout) exist only if it is named here.
  it("scans every shared UI component the console renders", () => {
    const css = readFileSync(join(HERE, "console.css"), "utf8");
    expect(css).toContain('@source "../../../src/components/ui";');
    const used = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name)) {
          for (const match of readFileSync(path, "utf8").matchAll(/from "@\/components\/([^"]+)"/g)) used.add(match[1] ?? "");
        }
      }
    };
    walk(HERE);
    expect(used.size).toBeGreaterThan(0);
    for (const module of used) {
      expect(module.startsWith("ui/"), `${module} is outside the scanned UI kit`).toBe(true);
      expect(readdirSync(UI_KIT)).toContain(`${module.slice(3)}.tsx`);
    }
  });
});
