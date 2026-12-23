import { describe, expect, it } from "vitest";
import type { ThemeAppearance } from "../protocol/generated/protocol";
import { themeFromTwoColors, withThemeColor } from "./generate";
import { contrast, rgbOf } from "./readable";
import { THEME_COLOR_ROLES } from "./roles";

/** Which colors follow the one that was changed. The others may never move. */
const FOLLOWS: Partial<Record<(typeof THEME_COLOR_ROLES)[number], string[]>> = {
  canvas: ["chrome", "toolbar"],
  text: ["toolbarForeground", "toolbarControlForeground"],
  mutedForeground: ["textMuted", "placeholder", "secondaryLabel", "iconMuted", "sidebarMutedForeground"],
  border: ["toolbarBorder", "sidebarBorder"],
  secondary: ["secondaryForeground", "muted", "toolbarControl"],
  accentSurface: ["accentSurfaceForeground", "toolbarControlHover"],
  accent: ["accentForeground", "focus", "update", "updateForeground", "updateSurface", "terminalCursor"],
  messageAction: ["messageActionForeground", "messageActionHover"],
  messageSurface: ["messageForeground"],
  searchMatchBackground: ["searchMatchForeground"],
  searchMatchActiveBackground: ["searchMatchActiveForeground"],
  codeBackground: ["codeForeground"],
  sidebar: ["sidebarForeground"],
  sidebarRowSelected: ["sidebarRowHover", "sidebarRowActive"],
  terminalBackground: ["terminalForeground", "terminalSelection", "terminalScrollbar", "terminalScrollbarHover"],
  error: ["errorForeground", "errorSurface"],
  warning: ["warningForeground", "warningSurface"],
};

describe("one changed color", () => {
  const cases = (["light", "dark"] as ThemeAppearance[]).flatMap(mode => ["#1d5c8f", "#e8c14a", "#777777"].map(color => ({ mode, color })));

  it.each(cases)("takes only its followers along in $mode, with $color", ({ mode, color }) => {
    const before = themeFromTwoColors(mode, mode === "dark" ? "#17212b" : "#f5f7f8", "#8a4fff");
    for (const role of THEME_COLOR_ROLES) {
      const after = withThemeColor(mode, before, role, color);
      expect(after[role], role).toBe(color);
      const moved = THEME_COLOR_ROLES.filter(each => each !== role && after[each] !== before[each]);
      expect(moved.filter(each => !FOLLOWS[role]?.includes(each)), role).toEqual([]);
      // What follows is a real color, and the same change twice is one change.
      for (const each of moved) expect(after[each]).toMatch(/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/);
      expect(withThemeColor(mode, after, role, color)).toEqual(after);
    }
  });

  it("gives a filled color a label that can be read on it", () => {
    for (const { mode, color } of cases) for (const [fill, label] of [["accent", "accentForeground"], ["secondary", "secondaryForeground"], ["messageSurface", "messageForeground"], ["codeBackground", "codeForeground"], ["sidebar", "sidebarForeground"], ["messageAction", "messageActionForeground"]] as const) {
      const after = withThemeColor(mode, themeFromTwoColors(mode, "#17212b", "#8a4fff"), fill, color);
      expect(contrast(rgbOf(after[label]), rgbOf(after[fill])), `${fill} ${color}`).toBeGreaterThanOrEqual(4.4);
    }
  });

  it("leaves a color it cannot read as it was given", () => {
    const before = themeFromTwoColors("dark", "#17212b", "#8a4fff");
    expect(withThemeColor("dark", before, "surface", "nope")).toEqual({ ...before, surface: "nope" });
  });
});
