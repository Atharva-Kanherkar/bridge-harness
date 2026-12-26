import { describe, expect, it, vi } from "vitest";
import { createMockThemes } from "./mockThemes";

const night = { version: 1, id: "night", name: "Night", appearance: "dark", colors: { canvas: "#101418" } };

describe("themes without a core", () => {
  it("answers as the core does", () => {
    const themes = createMockThemes();
    const changed = vi.fn();
    const stop = themes.onChanged(changed);
    expect(themes.save({ expectedRevision: 0, theme: night })).toEqual({ outcome: "applied", state: { revision: 1 } });
    expect(themes.save({ expectedRevision: 0, theme: night })).toEqual({ outcome: "stale", state: { revision: 1 } });
    expect(themes.save({ expectedRevision: 1, theme: night })).toEqual({ outcome: "exists", state: { revision: 1 } });
    expect(themes.select({ expectedRevision: 1, light: "ocean", dark: "night" })).toEqual({ outcome: "applied", state: { revision: 2, light: "ocean", dark: "night" } });
    expect(() => themes.select({ expectedRevision: 2, light: "night" })).toThrow('light: there is no saved theme "night" with light colors.');
    // The dark half goes, and with it the choice for dark.
    expect(themes.save({ expectedRevision: 2, theme: { ...night, appearance: "light" }, replace: true }).state).toEqual({ revision: 3, light: "ocean" });
    expect(themes.list().themes).toHaveLength(1);
    expect(themes.select({ expectedRevision: 3, light: "night" }).state).toEqual({ revision: 4, light: "night" });
    expect(themes.remove({ expectedRevision: 4, themeId: "night" })).toEqual({ outcome: "applied", state: { revision: 5 } });
    expect(() => themes.remove({ expectedRevision: 5, themeId: "night" })).toThrow("That theme is not saved.");
    expect(() => themes.save({ expectedRevision: 5, theme: { ...night, css: "a{b:url(x)}" } })).toThrow("css");
    expect(changed).toHaveBeenCalledTimes(5);
    stop();
    themes.save({ expectedRevision: 5, theme: night });
    expect(changed).toHaveBeenCalledTimes(5);
  });

  it("keeps up to 100 themes", () => {
    const themes = createMockThemes();
    for (let index = 0; index < 100; index += 1) themes.save({ expectedRevision: index, theme: { ...night, id: `night-${index}` } });
    expect(() => themes.save({ expectedRevision: 100, theme: night })).toThrow("up to 100 themes");
  });
});
