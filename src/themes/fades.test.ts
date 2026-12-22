// The fade scanner and the CSS step that names fades (scripts/theme-fades.mjs).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fadeKind, nameFades, scanFades, themeFades } from "../../scripts/theme-fades.mjs";

const SURFACES = ["background", "card", "popover", "menu", "muted", "secondary", "selection", "input", "code", "bubble", "composer", "sidebar", "sidebar-accent"];
const TINTS = ["ring", "success", "warning", "info", "destructive", "merged", "syn-addition", "syn-deletion", "syn-string"];

describe("what a fade is for", () => {
  it("text is an ink, except the track of a ring", () => {
    expect(fadeKind("color", "foreground", 65)).toBe("ink");
    expect(fadeKind("color", "foreground", 10)).toBeNull();
    expect(fadeKind("color", "muted-foreground", 10)).toBe("ink");
    expect([fadeKind("fill", "foreground", 49), fadeKind("fill", "foreground", 50)]).toEqual([null, "ink"]);
    for (const color of [...SURFACES, "accent", "border"]) expect([fadeKind("color", color, 60), fadeKind("fill", color, 60)], color).toEqual([null, null]);
  });

  it("a background is a wash, a button or decoration", () => {
    for (const color of SURFACES) expect([5, 34, 60, 95].map(percent => fadeKind("background", color, percent)), color).toEqual(["wash", "wash", "wash", "wash"]);
    for (const color of TINTS) expect([34, 35, 79, 80].map(percent => fadeKind("background", color, percent)), color).toEqual(["wash", null, null, "fill"]);
    expect([20, 21, 79, 80].map(percent => fadeKind("background", "foreground", percent))).toEqual(["wash", null, null, "fill"]);
    for (const color of ["accent", "code-highlight", "scrim", "border"]) expect([10, 90].map(percent => fadeKind("background", color, percent)), color).toEqual([null, null]);
  });
});

describe("naming fades in the CSS", () => {
  const mix = (property: string, color: string, percent: string, space = "oklab") => `.a{${property}:color-mix(in ${space}, var(--${color}) ${percent}%, transparent)}`;

  it("reads every way Tailwind and Bridge write one", () => {
    expect(nameFades(mix("color", "color-foreground", "12.5", "srgb"))).toBe(".a{color:color-mix(in srgb, var(--color-foreground) var(--ink-foreground-12.5, 12.5%), transparent)}");
    expect(nameFades(mix("background", "card", "60"))).toContain("var(--wash-card-60, 60%)");
    expect(nameFades(mix("fill", "foreground", "50"))).toContain("var(--ink-foreground-50, 50%)");
    expect(nameFades(".a { color : color-mix( in oklab , var(--foreground)  65% , transparent ) }")).toBe(".a { color : color-mix( in oklab , var(--foreground)  var(--ink-foreground-65, 65%) , transparent ) }");
  });

  it("leaves everything else alone", () => {
    for (const css of [mix("border-color", "foreground", "65"), mix("--color", "foreground", "65"), mix("outline-color", "ring", "20"), ".a{color:color-mix(in oklab,var(--foreground) 65%,white)}", ".opacity-40{opacity:.4}", ".opacity-60{opacity:.6;color:red}"]) expect(nameFades(css)).toBe(css);
  });

  it("names each opacity that dims words", () => {
    for (const percent of [55, 60, 64, 70, 75, 80]) expect(nameFades(`.opacity-${percent} { opacity: ${percent}%; }`)).toBe(`.opacity-${percent} { opacity: var(--dim-${percent}, ${percent}%); }`);
    for (const percent of [0, 50, 65, 85, 100]) expect(nameFades(`.opacity-${percent}{opacity:${percent}%}`)).toBe(`.opacity-${percent}{opacity:${percent}%}`);
  });

  it("runs on style sheets only", () => {
    const { name, transform } = themeFades() as { name: string; transform: (code: string, id: string) => unknown };
    const css = mix("color", "foreground", "65");
    expect(name).toBe("bridge-theme-fades");
    for (const id of ["/src/index.css", "/src/index.css?direct"]) expect(transform(css, id)).toEqual({ code: nameFades(css), map: null });
    for (const id of ["/src/a.css.ts", "/src/a.tsx", "/src/css"]) expect(transform(css, id)).toBeNull();
  });
});

describe("finding fades in the code", () => {
  it("reads every source file, and no test", () => {
    const root = mkdtempSync(join(tmpdir(), "fades-"));
    try {
      mkdirSync(join(root, "deep", "er"), { recursive: true });
      writeFileSync(join(root, "index.css"), ":root {\n  --foreground: #000;\n  --card: #fff;\n  --primary: #00f;\n  --success: #0f0;\n}\n.x { background-color: color-mix(in oklab, var(--card) 45%, transparent); }\n.y { color: color-mix(in srgb, var(--foreground) 72%, transparent); }\n");
      writeFileSync(join(root, "a.tsx"), '"text-foreground/65 hover:text-foreground/7.5 bg-success/10 bg-primary/90 opacity-60 fill-foreground/50 bg-card/100"');
      writeFileSync(join(root, "deep", "er", "b.ts"), '"text-foreground/9 text-foreground/65 bg-gone/10 my-text-foreground/33 disabled:opacity-70 opacity-55 opacity-50 text-foreground/12.5rem"');
      writeFileSync(join(root, "a.test.tsx"), '"text-foreground/44 opacity-80"');
      writeFileSync(join(root, "notes.md"), "text-foreground/43 opacity-75");
      expect(scanFades(root)).toEqual({ ink: { foreground: [7.5, 9, 50, 65, 72] }, wash: { card: [45, 100], success: [10] }, fill: { primary: [90] }, dim: [55, 60] });
      expect(Object.keys(scanFades(root).wash)).toEqual(["card", "success"]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});
