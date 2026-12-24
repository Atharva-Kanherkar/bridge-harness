import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// "Graphite & Paper" guard rails.
//
// The chrome is achromatic and every colour resolves through a semantic token,
// so both light and dark are renderings of the same names. That property is
// easy to break one className at a time, so it is asserted here rather than
// left to review.

const SRC = join(__dirname);

/** Files allowed to name a raw colour, each for a stated reason. */
const COLOR_LITERAL_ALLOWLIST = new Set([
  // Mirrors --background per mode for the <meta name="theme-color"> tag, which
  // cannot read a CSS custom property.
  "theme.ts",
  // An Excalidraw scene's own background, stored in the drawing file the way
  // Excalidraw writes it; data, not a UI colour.
  "components/notes/editor/drawingScene.ts",
  // A public link's preview image (A10): pixels in a PNG other sites show,
  // always the light paper card whatever theme the person uses.
  "linkCard.ts",
  // The color picker names an example of a color to type.
  "components/themes/ThemeEditor.tsx",
  // The colors VS Code draws with when a theme leaves them out, and sample
  // themes for a browser without the daemon: data, like palettes.json.
  "themes/vscode.ts",
  "themes/mockThemes.ts",
  "themes/mockLists.ts",
]);

const BANNED_PALETTES = [
  "neutral", "gray", "zinc", "slate", "stone",
  "emerald", "green", "lime", "teal", "cyan", "sky", "blue", "indigo",
  "violet", "purple", "fuchsia", "pink", "rose", "red", "orange", "amber", "yellow",
];
const UTILITY_PREFIXES = ["text", "bg", "border", "ring", "divide", "fill", "stroke", "from", "via", "to", "shadow", "outline", "accent", "caret", "decoration"];

const paletteClassPattern = new RegExp(
  `\\b(?:${UTILITY_PREFIXES.join("|")})-(?:${BANNED_PALETTES.join("|")})-\\d{2,3}\\b`,
  "g",
);
const whiteAlphaPattern = /\b(?:text|bg|border|ring|divide|from|via|to)-(?:white|black)\/(?:\[[\d.]+\]|\d{1,3})/g;
const hexLiteralPattern = /#[0-9a-fA-F]{6}\b/g;

/** Class strings that put a blur on a surface which is supposed to sit at rest. */
const RESTING_SURFACE = /\b(?:bg-card|bg-sidebar|u-surface|u-glass-soft)\b/;
function blurredRestingSurfaces(text: string): string[] {
  // Blur is reserved for genuinely floating layers (scrims, dialogs, popovers),
  // so the checkable rule is that no single class string both names a resting
  // surface and blurs what is behind it.
  const classStrings = text.match(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g) ?? [];
  return classStrings.filter(value => value.includes("backdrop-blur") && RESTING_SURFACE.test(value));
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, acc);
      continue;
    }
    if (![".ts", ".tsx"].includes(extname(entry.name))) continue;
    if (entry.name.includes(".test.")) continue;
    acc.push(full);
  }
  return acc;
}

// The admin console (cloud/admin) is built from these tokens and this kit, so
// its source answers to the same rules. It is read as text here, never imported.
const CONSOLE_SRC = join(SRC, "..", "cloud", "admin", "src");

const files = [...sourceFiles(SRC), ...(existsSync(CONSOLE_SRC) ? sourceFiles(CONSOLE_SRC) : [])].map(path => ({
  path,
  name: relative(SRC, path),
  text: readFileSync(path, "utf8"),
}));

const offenders = (pattern: RegExp, skip: (name: string) => boolean = () => false) =>
  files
    .filter(file => !skip(file.name))
    .flatMap(file => {
      const hits = file.text.match(new RegExp(pattern.source, pattern.flags)) ?? [];
      return hits.length ? [`${file.name}: ${[...new Set(hits)].join(", ")}`] : [];
    });

describe("design system", () => {
  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.some(file => file.name.startsWith("../cloud/admin/src/"))).toBe(true);
  });

  it("does not let feature code silently opt out of UI lint", () => {
    // These exceptions are explained beside the affected controls. Removing one
    // must also shorten this list, so the allowance cannot migrate to a new file.
    const allowed: Record<string, string[]> = {
      "bridge/no-raw-controls": [
        "components/CodePanel.tsx", "components/MissionControl.tsx",
        "components/SessionDock.tsx", "components/github/Media.tsx", "components/notes/NotePageView.tsx",
        "components/notes/database/PropertyCell.tsx", "components/notes/editor/views.tsx", "components/notes/editor/views.tsx",
        "components/trails/TrailPage.tsx", "components/trails/TrailPage.tsx", "previews/RightRailPreview.tsx",
      ],
      "bridge/no-native-title-tooltip": [
        "components/MissionControl.tsx", "components/SessionDock.tsx", "components/TerminalWorkspace.tsx",
        "components/notes/NotesAgentPanel.tsx", "components/notes/editor/views.tsx", "components/settings/StoragePage.tsx",
      ],
      "shadcn/no-arbitrary-values": [
        "components/DiagramFigure.tsx", "components/DiagramFigure.tsx", "components/Markdown.tsx", "components/UsageLayoutParts.tsx",
      ],
      "bridge/button-standard": ["previews/design/Controls.tsx"],
      "shadcn/no-unknown-classes": ["components/Markdown.tsx"],
    };
    const expected = Object.entries(allowed).flatMap(([rule, names]) => names.map(name => rule + " " + name));
    const actual = files.filter(file => !file.name.startsWith("components/ui/")).flatMap(({ name, text }) =>
      [...text.matchAll(/(?:\/\/|\/\*)[ \t]*(?:ox|es)lint-disable(?:-next-line|-line)?\b([^\n*]*)/g)].flatMap(([, directive]) => {
        const rules = directive.split("--")[0].trim();
        if (!rules) return ["all rules " + name];
        return rules.split(/[,\s]+/).filter(rule => /^(bridge|shadcn)\//.test(rule)).map(rule => rule + " " + name);
      }));
    expect(actual.sort(), "Use the shared kit instead of disabling UI lint").toEqual(expected.sort());
  });

  it("routes every colour through a semantic token, never a palette class", () => {
    // Use text-foreground / text-muted-foreground / bg-card / border-border and
    // the status tokens text-success | warning | info | destructive instead.
    expect(offenders(paletteClassPattern)).toEqual([]);
  });

  it("uses border and surface tokens instead of white/black alpha washes", () => {
    // bg-white/[0.05] only exists in a dark-only world; bg-accent and
    // border-border resolve correctly in both modes.
    expect(offenders(whiteAlphaPattern)).toEqual([]);
  });

  it("sizes UI text from the type scale, never an arbitrary pixel size", () => {
    // micro · caption · meta · ui · body · message · heading · title. Arbitrary
    // sizes from 16px up are left for one-off display type.
    expect(offenders(/\btext-\[(?:[0-9]|1[0-5])(?:\.\d+)?px\]/g)).toEqual([]);
  });

  it("never asks CSS whether an element holds a button", () => {
    // Buttons come and go with every message. For a rule like
    // `not-has-[button]:**:…`, WebKit then checks every element on the page
    // again: in a long chat that held up the page for up to 230 ms.
    // Ask from the child's side instead: `svg:not(button_svg)`.
    expect(offenders(/\bhas-\[button\]/g)).toEqual([]);
  });

  it("writes labels in sentence case, without all-caps or letter-spaced type", () => {
    expect(offenders(/(?<![\w-])uppercase\b|\btracking-(?:wide|wider|widest|\[0\.\d+em\])/g)).toEqual([]);
  });

  it("rounds corners from the radius scale, not one-off pixel radii", () => {
    expect(offenders(/\brounded-\[(?:[2-57]|10|12)px\]/g)).toEqual([]);
  });

  it("rounds cards, panels and tiles from their roles, not the bubble and composer steps", () => {
    // rounded-xl and rounded-2xl are 18px and 24px; a card written with them
    // comes out far rounder than the cards around it. Mission Control keeps
    // its own classes (the classic scope restores them), project cards are the
    // xl step on purpose, and the New chat screen is frozen.
    // Dialogs take xl; other floating layers use the float roles.
    const allowed = new Set([
      "components/MissionControl.tsx", "components/ProjectsScreen.tsx",
      "components/ui/dialog.tsx",
    ]);
    const step = /(?<![\w-])(?:[\w-]+:)*rounded(?:-[tblrse]{1,2})?-(?:xl|2xl)(?![\w-])/g;
    const hits = files
      .filter(file => !allowed.has(file.name) && !file.name.startsWith("components/missionControl/"))
      .flatMap(file => {
        const text = file.name === "App.tsx" ? file.text.replace(/^function Welcome\([\s\S]*?^}$/m, "") : file.text;
        const found = text.match(step) ?? [];
        return found.length ? [`${file.name}: ${[...new Set(found)].join(", ")}`] : [];
      });
    expect(hits).toEqual([]);
  });

  it("keeps raw colour literals out of components", () => {
    expect(offenders(hexLiteralPattern, name => COLOR_LITERAL_ALLOWLIST.has(name))).toEqual([]);
  });

  it("only uses on-solid status ink on a solid status fill", () => {
    // --success-foreground and friends are the ink for a full-strength
    // bg-success; on a wash or a neutral surface they are near-black in dark
    // mode. The hue itself (text-success) is the ink everywhere else.
    const statuses = ["success", "warning", "info", "destructive"];
    const flagged = files.flatMap(file => {
      const classStrings = file.text.match(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g) ?? [];
      return classStrings
        .filter(value =>
          statuses.some(status => {
            if (!value.includes(`text-${status}-foreground`)) return false;
            const solid = new RegExp(`\\bbg-${status}(?![\\w/-])`).test(value);
            return !solid;
          }),
        )
        .map(value => `${file.name}: ${value.slice(0, 120)}`);
    });
    expect(flagged).toEqual([]);
  });

  it("draws every loading placeholder through the skeleton kit", () => {
    // One shimmer, one fade-in delay, one accessibility contract. A page that
    // reaches for `.skeleton-shimmer` itself, or pulses a muted bar, forks the
    // look the kit exists to keep.
    const kit = join("components", "ui", "skeleton.tsx");
    expect(offenders(/\b(?:skeleton-shimmer|skeleton-pending|animate-skeleton-in)\b/g, name => name === kit)).toEqual([]);
    const pulsingBars = files.flatMap(file => {
      const classStrings = file.text.match(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g) ?? [];
      return classStrings
        .filter(value => /\banimate-pulse\b/.test(value) && /\bbg-muted\b/.test(value))
        .map(value => `${file.name}: ${value.slice(0, 120)}`);
    });
    expect(pulsingBars).toEqual([]);
  });

  it("has one loading state: no spinner and no loading copy", () => {
    // A wait is drawn by the skeleton kit and nothing else: placeholders for a
    // first load, `pendingClass` on a busy control, `SkeletonDot` on a live
    // row. A rotating glyph or a "Loading reviews…" line is a second look.
    expect(offenders(/\banimate-spin\b|\b(?:LoaderCircle|Loader2(?:Icon)?|LoaderIcon|CircleNotch|Spinner)\b/g)).toEqual([]);
    // Any "Loading…", "Saving…" or "Reading your integrations…" string: a busy
    // control keeps its idle label, and a wait is drawn, not narrated.
    expect(offenders(/(?<![\w$])(?!Something\b)[A-Z][a-z]+ing\b[^"'`<>{}\n]*?(?:…|\.\.\.)(?=["'`<}])/g, name => name === "mockConversation.ts")).toEqual([]);
  });

  it("names the properties a transition animates, never all of them", () => {
    // `transition-all` animates whatever changes next, layout included. Reach
    // for transition-colors, transition-opacity or transition-[a,b].
    expect(offenders(/\btransition-all\b/g)).toEqual([]);
  });

  it("keeps blur off resting surfaces", () => {
    // Elevation is a lightness ladder; only genuinely floating layers may blur.
    const flagged = files.flatMap(file => {
      const hits = blurredRestingSurfaces(file.text);
      return hits.length ? [`${file.name}: ${hits.join(" | ")}`] : [];
    });
    expect(flagged).toEqual([]);
  });
});

describe("theme tokens", () => {
  const css = readFileSync(join(SRC, "index.css"), "utf8");

  const tokenValue = (block: string, token: string) => {
    const scope = css.slice(css.indexOf(block));
    const match = scope.match(new RegExp(`--${token}:\\s*([^;]+);`));
    return match?.[1].trim();
  };

  /** Every custom property declared directly in the block that opens with
   *  `head`, comments stripped. */
  const declarations = (head: string): Record<string, string> => {
    const start = css.indexOf(head);
    expect(start, head).toBeGreaterThan(-1);
    const body = css.slice(start + head.length, css.indexOf("\n}", start)).replace(/\/\*[\s\S]*?\*\//g, "");
    return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]));
  };

  it("lets go of a page entrance's transform, so the shade over a picture stays on its spots", () => {
    for (const name of ["page-mount", "page-enter"]) {
      expect(css.match(new RegExp(`\\.animate-${name} \\{\\s*animation: ([^;]+);`))?.[1], name).toMatch(/ backwards$/);
    }
    // Dialogs in the page were placed in it by that transform.
    expect(files.find(file => file.name === "App.tsx")!.text).toMatch(/<main className="[^"]*\bcontain-layout\b[^"]*\banimate-page-mount\b/);
  });

  it("defines the full ladder in both modes", () => {
    for (const token of ["sidebar", "background", "card", "popover", "border", "foreground", "muted-foreground", "primary", "ring"]) {
      expect(tokenValue(":root {", token), `light --${token}`).toBeTruthy();
      expect(tokenValue(".dark {", token), `dark --${token}`).toBeTruthy();
    }
  });

  it("locks the graphite and paper grounds", () => {
    expect(tokenValue(":root {", "background")).toBe("#fbfbfa");
    expect(tokenValue(".dark {", "background")).toBe("#0b0b0c");
    // Soft graphite: the sidebar shares the canvas's ground.
    expect(tokenValue(".dark {", "sidebar")).toBe("#0b0b0c");
  });

  it("matches the soft graphite palette in dark mode", () => {
    const dark = declarations(".dark {");
    expect({
      card: dark["--card"], secondary: dark["--secondary"], border: dark["--border"], input: dark["--input"],
      muted: dark["--muted"], mutedForeground: dark["--muted-foreground"], ring: dark["--ring"], info: dark["--info"],
      codeInk: dark["--code-ink"], composer: dark["--composer"], composerBorder: dark["--composer-border"], bubble: dark["--bubble"],
      prMerged: dark["--pr-merged"], prClosed: dark["--pr-closed"],
    }).toEqual({
      card: "#141417", secondary: "#18181b", border: "#222225", input: "#2f2f32",
      muted: "#1b1b1e", mutedForeground: "#80818a", ring: "#5f95c4", info: "#5f95c4",
      codeInk: "#819bcd", composer: "#151519", composerBorder: "#2f2f32", bubble: "var(--card)",
      prMerged: "#a26bb8", prClosed: "#e0605a",
    });
    expect(tokenValue("@theme inline {", "color-code-ink")).toBe("var(--code-ink)");
  });

  it("rounds from fixed steps, not a multiple of one base", () => {
    const steps = declarations("@theme {");
    expect([steps["--radius-sm"], steps["--radius-md"], steps["--radius-lg"], steps["--radius-xl"], steps["--radius-2xl"]])
      .toEqual(["4px", "4px", "5px", "8px", "8px"]);
    // Controls, chips and badges take the same 4px as the rows they sit in.
    for (const role of ["control", "chip", "badge", "app"]) expect(steps[`--radius-${role}`], role).toBe("4px");
    expect(steps["--radius-composer"]).toBe(steps["--radius-2xl"]);
    expect(steps["--radius-code-block"]).toBe(steps["--radius-lg"]);
    expect(steps["--radius-bubble"]).toBe(steps["--radius-xl"]);
    // Cards and panels take the lg step, icon tiles md.
    expect([steps["--radius-card"], steps["--radius-panel"], steps["--radius-tile"]]).toEqual([steps["--radius-lg"], steps["--radius-lg"], steps["--radius-md"]]);
    // Menus and popovers sit between a panel and a dialog.
    expect([steps["--radius-float"], steps["--radius-float-card"]]).toEqual(["6px", "6px"]);
    // `inline` would bake the values into each utility, and the classic
    // scope could no longer re-declare them.
    expect(declarations("@theme inline {")["--radius-lg"]).toBeUndefined();
    // The window's own arc is not part of the scale.
    expect(tokenValue("@theme inline {", "radius-window")).toBe("var(--window-radius)");
  });

  it("gives every button the control's corner, in both looks", () => {
    for (const file of ["button.tsx", "button-chat.ts"]) {
      const base = /cva\(\s*"([^"]+)"/.exec(readFileSync(join(SRC, "components/ui", file), "utf8"))?.[1] ?? "";
      expect(base, file).toMatch(/(?:^| )rounded-control(?: |$)/);
      expect(base, file).not.toMatch(/(?:^| )rounded-(?:sm|md|lg|xl)(?: |$)/);
    }
  });

  it("keeps chat's corners where they were: pill controls, 14px cards, an 18px bubble", () => {
    const pill = "calc(infinity * 1px)";
    expect(declarations('html:not([data-skin="omarchy"]) [data-look="chat"] {')).toEqual({
      "--radius-sm": "6px", "--radius-md": "10px", "--radius-lg": "14px", "--radius-xl": "18px", "--radius-2xl": "24px", "--radius-3xl": "28px", "--radius-4xl": "32px",
      "--radius-control": pill, "--radius-chip": pill, "--radius-badge": pill,
      "--radius-composer": "24px", "--radius-bubble": "18px", "--radius-code-block": "14px", "--radius-card": "14px", "--radius-panel": "14px", "--radius-tile": "10px",
      "--radius-float": "18px", "--radius-float-card": "18px",
    });
  });

  it("gives controls two heights", () => {
    const inline = declarations("@theme inline {");
    expect([inline["--spacing-control"], inline["--spacing-control-sm"]]).toEqual(["29px", "24px"]);
  });

  it("lifts faint ink on app screens only, so chat keeps its own", () => {
    const app = declarations('.dark:not([data-skin="omarchy"]) [data-look="app"] {');
    expect(app["--muted-foreground"]).toBe("#9d9da3");
    expect(app["--faint"]).toBe("#8c8c93");
    expect(tokenValue(".dark {", "faint")).toBe("#6b6b71");
  });

  // Mission Control and the New chat screen keep the pre-pass look: the
  // canvas hosting them carries data-look="classic" and these blocks put back
  // every value the pass changed. Adding a retuned token to `.dark` without
  // pinning it here would quietly restyle both screens.
  const PRE_PASS_DARK: Record<string, string> = {
    "--sidebar": "#09090a",
    "--background": "#0c0c0d",
    "--card": "#141416",
    "--muted-foreground": "#8e8e94",
    "--border": "#1d1d20",
    "--input": "#2a2a2e",
    "--muted": "#1c1c1f",
    "--primary": "#ededef",
    "--primary-foreground": "#000000",
    "--ring": "#8b91f0",
    "--info": "#6a9bcc",
    "--code-ink": "var(--foreground)",
    "--composer": "var(--card)",
    "--composer-border": "var(--border-card)",
    "--bubble": "color-mix(in oklab, var(--accent) 70%, transparent)",
    "--pr-merged": "var(--merged)",
    "--pr-closed": "var(--muted-foreground)",
    "--sidebar-foreground": "#8e8e94",
    "--sidebar-border": "#17171a",
    "--sidebar-primary": "#ededef",
    "--sidebar-primary-foreground": "#000000",
    "--sidebar-ring": "#8b91f0",
  };
  const NEW_TOKENS = ["--code-ink", "--composer", "--composer-border", "--bubble", "--pr-merged", "--pr-closed"];
  const PRE_PASS_RADII: Record<string, string> = {
    "--radius-sm": "calc(var(--radius) * 0.6)",
    "--radius-md": "calc(var(--radius) * 0.8)",
    "--radius-lg": "var(--radius)",
    "--radius-xl": "calc(var(--radius) * 1.4)",
    "--radius-2xl": "calc(var(--radius) * 1.8)",
    "--radius-3xl": "calc(var(--radius) * 2.2)",
    "--radius-4xl": "calc(var(--radius) * 2.6)",
    // Each role at the step its wearers used before: buttons and fields lg,
    // compact buttons and tabs md, badges sm, the composer xl, the user's
    // bubble 2xl, code blocks md.
    "--radius-control": "var(--radius)",
    "--radius-chip": "calc(var(--radius) * 0.8)",
    "--radius-badge": "calc(var(--radius) * 0.6)",
    "--radius-composer": "calc(var(--radius) * 1.4)",
    "--radius-bubble": "calc(var(--radius) * 1.8)",
    "--radius-code-block": "calc(var(--radius) * 0.8)",
    // Cards were rounded-2xl, panels rounded-xl, icon tiles rounded-xl.
    "--radius-card": "calc(var(--radius) * 1.8)",
    "--radius-panel": "calc(var(--radius) * 1.4)",
    "--radius-tile": "calc(var(--radius) * 1.4)",
    // Floating layers were rounded-xl or rounded-2xl.
    "--radius-float": "calc(var(--radius) * 1.4)",
    "--radius-float-card": "calc(var(--radius) * 1.8)",
    // The app chrome steps (4px, 5px and 8px) keep their ratio to the base.
    "--radius-app": "calc(var(--radius) * 0.5)",
    "--radius-app-field": "calc(var(--radius) * 0.625)",
    "--radius-launcher": "var(--radius)",
  };

  it("pins every retuned dark token back to its pre-pass value in the classic scope", () => {
    // `--faint` is not retuned in `.dark`; the app look lifts it, so the stage
    // inside Mission Control puts it back.
    expect(declarations('.dark:not([data-skin="omarchy"]) [data-look="classic"] {')).toEqual({ ...PRE_PASS_DARK, "--faint": "#6b6b71" });
    const dark = declarations(".dark {");
    for (const [name, before] of Object.entries(PRE_PASS_DARK)) expect(dark[name], `${name} is retuned`).not.toBe(before);
  });

  it("gives the new tokens their pre-pass meaning on paper and under Omarchy", () => {
    const paper = declarations(":root {");
    const omarchy = declarations('.dark[data-skin="omarchy"] {');
    for (const name of NEW_TOKENS) {
      expect(paper[name], `paper ${name}`).toBe(PRE_PASS_DARK[name]);
      expect(omarchy[name], `omarchy ${name}`).toBe(PRE_PASS_DARK[name]);
    }
  });

  it("restores the multiplier radius scale in the classic scope and under Omarchy", () => {
    expect(declarations('html[data-skin="omarchy"] [data-look="chat"],\n[data-look="classic"] {')).toEqual(PRE_PASS_RADII);
    // Every step the scale defines is covered.
    expect(Object.keys(declarations("@theme {")).sort()).toEqual(Object.keys(PRE_PASS_RADII).sort());
    expect(tokenValue(":root {", "radius")).toBe("0.5rem");
    // Outside chat, Omarchy keeps the standard's ratio to its own base.
    const omarchy = declarations('html[data-skin="omarchy"] {');
    expect(Object.keys(omarchy).sort()).toEqual(Object.keys(PRE_PASS_RADII).sort());
    for (const [name, value] of Object.entries(omarchy)) expect(value, name).toMatch(/var\(--radius\)/);
  });

  it("re-resolves the colour aliases of every retuned token inside the classic scope", () => {
    // Custom CSS reads `var(--color-x)`, which resolves on <html> unless the
    // scope declares the alias again.
    const aliases = Object.entries(declarations("@theme inline {"))
      .filter(([, value]) => /^var\(--[a-z0-9-]+\)$/.test(value))
      .filter(([, value]) => value.slice(4, -1) in PRE_PASS_DARK);
    // The alias block is the classic block that opens with an alias.
    const start = css.indexOf('[data-look="classic"] {\n    --color-');
    const classicAliases = Object.fromEntries([...css.slice(start, css.indexOf("\n}", start)).matchAll(/(--color-[a-z0-9-]+):\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]));
    expect(aliases.length).toBeGreaterThan(0);
    for (const [alias, value] of aliases) expect(classicAliases[alias], alias).toBe(value);
  });

  it("keeps the vibrancy skin's surfaces inside the classic scope", () => {
    // Same specificity as the classic block, so it must come after it.
    const classic = css.indexOf('.dark:not([data-skin="omarchy"]) [data-look="classic"] {');
    const vibrancy = css.indexOf('.dark[data-skin="vibrancy"],\n.dark[data-skin="vibrancy"] [data-look="classic"] {');
    expect(classic).toBeGreaterThan(-1);
    expect(vibrancy).toBeGreaterThan(classic);
  });

  it("keeps the ladder rungs distinct within each mode", () => {
    for (const block of [":root {", ".dark {"]) {
      const rungs = ["sidebar", "background", "card", "popover"].map(token => tokenValue(block, token));
      // popover may equal card in paper (both pure white), but the canvas and
      // the raised tier must never collapse into each other.
      expect(new Set(rungs).size, `${block} ladder`).toBeGreaterThanOrEqual(3);
      expect(tokenValue(block, "background")).not.toBe(tokenValue(block, "card"));
      expect(tokenValue(block, "muted")).not.toBe(tokenValue(block, "card"));
    }
  });

  it("defines the merged verdict as GitHub's merged purple in both modes", () => {
    // The one deliberate colour on the chrome: the purple everyone already
    // reads as "merged". The raw hexes live in the token, never in a
    // component, and the Tailwind colour maps through the same var.
    expect(tokenValue(":root {", "merged")).toBe("#8250df");
    expect(tokenValue(".dark {", "merged")).toBe("#a371f7");
    expect(tokenValue("@theme inline {", "color-merged")).toBe("var(--merged)");
  });

  it("never retunes Tailwind's ease-out theme variable", () => {
    // Every `ease-out` utility in the app reads Tailwind's curve; the merge
    // flow's snappier curve registers under its own name instead.
    expect(css).not.toMatch(/--ease-out:\s*(?!cubic-bezier\(0, 0, 0\.2, 1\))/);
    expect(tokenValue("@theme inline {", "ease-out-bridge")).toBeTruthy();
    expect(tokenValue("@theme inline {", "ease-spring")).toBeTruthy();
  });

  it("keeps primary an inversion rather than a hue", () => {
    expect(tokenValue(":root {", "primary")).toBe(tokenValue(":root {", "foreground"));
    // Graphite's primary is the white pill with the ground as its ink.
    expect(tokenValue(".dark {", "primary")).toBe("#ffffff");
    expect(tokenValue(".dark {", "primary-foreground")).toBe(tokenValue(".dark {", "background"));
  });

  it("does not hardcode a colour scheme on the document", () => {
    // A pinned `color-scheme: dark` on html is what made light mode unreachable.
    expect(css).toMatch(/:root\s*\{[^}]*color-scheme:\s*light/);
    expect(css).toMatch(/\.dark\s*\{[^}]*color-scheme:\s*dark/);
  });

  it("retires the starfield", () => {
    expect(css).not.toContain("space-drift");
    expect(css).not.toContain("star-twinkle");
    expect(css).not.toContain(".space-dark");
  });

  it("defines the merged token as GitHub's purples in both modes", () => {
    // The one deliberate colour the chrome borrows: the purple everyone
    // already reads as "merged". Light and dark carry GitHub's own pair.
    expect(tokenValue(":root {", "merged")).toBe("#8250df");
    expect(tokenValue(".dark {", "merged")).toBe("#a371f7");
    // Exposed to Tailwind, so `text-merged` / `bg-merged/14` resolve.
    expect(css).toMatch(/--color-merged:\s*var\(--merged\)/);
  });

  it("honours reduced motion", () => {
    expect(css).toContain("prefers-reduced-motion");
  });

  it("turns ligatures off on every mono surface", () => {
    // Geist Mono's contextual ligatures ate the space before `--`, so
    // `gh pr view 70 --json` drew as `70--json`.
    expect(css).toMatch(/code, kbd, samp, pre, \.font-mono, \.cm-editor\s*\{[^}]*font-variant-ligatures:\s*none/);
  });

  it("zeros the window radius in fullscreen so the shell is a rectangle", () => {
    expect(css).toMatch(/html\[data-fullscreen\]/);
    expect(css).toMatch(/html\[data-flush-window\]/);
    expect(css).toMatch(/html\[data-fullscreen\],\s*html\[data-flush-window\]\s*\{[^}]*--window-radius:\s*0px/);
  });

  it("drops the traffic-light inset when those buttons are not on the frame", () => {
    expect(css).toMatch(/html:not\(\[data-tauri\]\) \.u-traffic-inset/);
    expect(css).toMatch(/html\[data-native-fullscreen\] \.u-traffic-inset/);
    expect(css).toMatch(/html\[data-tauri\]:not\(\[data-native-fullscreen\]\) \.u-drawer-traffic-inset/);
  });

  it("keeps the default graphite shell fully opaque so no wallpaper tint bleeds through", () => {
    // The default opaque shell must not let AppKit's material — and the
    // desktop wallpaper's colour — wash the grounds. Both are solid tokens, not
    // a color-mix against transparent. The tight `{ ... }` bounds prove the
    // graphite rule itself carries no transparency.
    expect(css).toMatch(
      /html\[data-tauri\] \.u-vibrancy-canvas\s*\{\s*background-color:\s*var\(--color-background\)\s*;\s*\}/,
    );
    expect(css).toMatch(
      /html\[data-tauri\] \.u-vibrancy-sidebar\s*\{\s*background-color:\s*var\(--color-sidebar\)\s*;\s*\}/,
    );
    expect(css).toMatch(
      /html\[data-tauri\] \.u-app-shell\s*\{\s*background:\s*var\(--color-background\)\s*;\s*\}/,
    );
    // Any translucency must be gated behind the opt-in vibrancy skin, never the
    // bare graphite rule.
    expect(css).not.toMatch(/html\[data-tauri\] \.u-vibrancy-canvas\s*\{[^}]*transparent/);
  });

  it("keeps light vibrancy in navigation and restores the opt-in dark canvas", () => {
    expect(css).toMatch(
      /html\[data-tauri\]\[data-skin="vibrancy"\] \.u-app-shell\s*\{\s*background:\s*transparent/,
    );
    expect(css).toMatch(
      /html\[data-tauri\]\[data-skin="vibrancy"\] \.u-vibrancy-sidebar\s*\{[^}]*color-mix\(in srgb,\s*var\(--color-sidebar\) var\(--veil-sidebar, 60%\),\s*transparent\)/,
    );
    expect(css).toMatch(
      /html\[data-tauri\]\[data-skin="vibrancy"\] \.u-vibrancy-canvas\s*\{\s*background-color:\s*var\(--color-background\)\s*;\s*\}/,
    );
    expect(css).toMatch(
      /html\.dark\[data-tauri\]\[data-skin="vibrancy"\] \.u-vibrancy-canvas\s*\{[^}]*color-mix\(in srgb,\s*var\(--color-background\) var\(--veil-canvas, 82%\),\s*transparent\)/,
    );
  });

  // The shell is select-none; whatever a person types into must stay
  // selectable no matter what an ancestor says.
  it("keeps every editing surface selectable under a non-selectable shell", () => {
    const base = css.slice(css.indexOf("@layer base {"), css.indexOf("@layer components {"));
    const rule = /input, textarea, \[contenteditable\]:not\(\[contenteditable="false"\]\), \.cm-editor, \.note-editor\s*\{([^}]*)\}/.exec(base);
    expect(rule, "the editing-surface rule lives in @layer base").not.toBeNull();
    expect(rule![1]).toMatch(/-webkit-user-select:\s*text;/);
    expect(rule![1]).toMatch(/(^|[^-])user-select:\s*text;/);
  });

  // Composer geometry and placeholder typography are owned by src/components/ui/composer.tsx,
  // never hand-rolled behind a lint bypass in feature code.
  it("owns the composer surface in src/components/ui/composer.tsx with UI-scale placeholders", () => {
    const primitive = readFileSync(join(SRC, "components/ui/composer.tsx"), "utf8");
    const composerPill = readFileSync(join(SRC, "components/ComposerPill.tsx"), "utf8");
    expect(declarations("@theme {")["--radius-composer"]).toBe("8px");
    expect(primitive).toContain("placeholder:text-ui");
    expect(primitive).toContain("composerFieldMetrics");
    expect(composerPill).not.toContain("bridge/no-raw-controls");
    expect(composerPill).not.toMatch(/<textarea\b/);
  });
});
