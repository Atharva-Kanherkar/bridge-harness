import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SYNTAX_CLASSES } from "./highlight";
import { EDITOR_SYNTAX_CLASSES } from "./editor/highlighter";

const CSS = readFileSync(new URL("../index.css", import.meta.url), "utf8");
const RULES = CSS.replace(/\/\*[\s\S]*?\*\//g, "");

function synTokensPerBlock(): string[][] {
  const blocks = new Map<number, string[]>();
  const stack: number[] = [];
  let offset = 0;
  for (const line of RULES.split("\n")) {
    const declaration = /^\s*(--syn-[a-z-]+)\s*:/.exec(line);
    if (declaration) {
      const owner = stack[stack.length - 1] ?? -1;
      const group = blocks.get(owner) ?? [];
      group.push(declaration[1]);
      blocks.set(owner, group);
    }
    for (const character of line) {
      if (character === "{") stack.push(offset);
      else if (character === "}") stack.pop();
      offset += 1;
    }
    offset += 1;
  }
  return [...blocks.values()];
}

const EXPECTED_TOKENS = [
  "--syn-comment", "--syn-keyword", "--syn-string", "--syn-number",
  "--syn-function", "--syn-type", "--syn-tag", "--syn-punct",
  "--syn-operator", "--syn-variable", "--syn-property", "--syn-param",
  "--syn-regex", "--syn-addition", "--syn-deletion",
];

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function hexDeclarationsPerBlock(): Record<string, string>[] {
  const blocks: Record<string, string>[] = [];
  const stack: number[] = [];
  const owners = new Map<number, Record<string, string>>();
  let offset = 0;
  for (const line of RULES.split("\n")) {
    const declaration = /^\s*(--[a-z-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\s*;/.exec(line);
    if (declaration) {
      const owner = stack[stack.length - 1] ?? -1;
      if (!owners.has(owner)) { const group: Record<string, string> = {}; owners.set(owner, group); blocks.push(group); }
      owners.get(owner)![declaration[1]] = declaration[2];
    }
    for (const character of line) {
      if (character === "{") stack.push(offset);
      else if (character === "}") stack.pop();
      offset += 1;
    }
    offset += 1;
  }
  return blocks;
}

function themeBlocks(): [light: Record<string, string>, dark: Record<string, string>] {
  const blocks = hexDeclarationsPerBlock().filter(block => "--syn-comment" in block);
  expect(blocks, "expected exactly two blocks declaring the syntax ramp").toHaveLength(2);
  return [blocks[0], blocks[1]];
}

const ALIASES: Record<string, string> = Object.fromEntries(
  [...RULES.matchAll(/^\s*(--color-[a-z-]+)\s*:\s*var\((--[a-z-]+)\)/gm)].map(match => [match[1], match[2]]),
);

function resolveColor(expression: string, theme: Record<string, string>, depth = 0): string | null {
  const value = expression.trim();
  if (depth > 4) return null;
  const hex = /^#([0-9a-fA-F]{6})$/.exec(value);
  if (hex) return `#${hex[1].toLowerCase()}`;
  const reference = /^var\((--[a-z-]+)\)$/.exec(value);
  if (!reference) return null;
  const name = reference[1];
  if (theme[name]) return resolveColor(theme[name], theme, depth + 1);
  if (ALIASES[name]) return resolveColor(`var(${ALIASES[name]})`, theme, depth + 1);
  return null;
}

function composite(background: string, tint: string | null, theme: Record<string, string>): string | null {
  if (!tint) return background;
  const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*transparent\)$/.exec(tint.trim());
  if (!mix) return null;
  const over = resolveColor(mix[1], theme);
  if (!over) return null;
  const alpha = Number(mix[2]) / 100;
  const channel = (offset: number) => {
    const front = parseInt(over.slice(offset, offset + 2), 16);
    const back = parseInt(background.slice(offset, offset + 2), 16);
    return Math.round(front * alpha + back * (1 - alpha)).toString(16).padStart(2, "0");
  };
  return `#${channel(1)}${channel(3)}${channel(5)}`;
}

function syntaxRules(): Map<string, { color?: string; background?: string }> {
  const rules = new Map<string, { color?: string; background?: string }>();
  for (const match of RULES.matchAll(/^\.(stx(?:-[a-z]+)?)\s*\{([^}]*)\}/gm)) {
    const body = match[2];
    const color = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(body)?.[1];
    const background = /(?:^|;)\s*background\s*:\s*([^;]+)/.exec(body)?.[1];
    rules.set(match[1], { color, background });
  }
  return rules;
}

const CODE_BACKGROUNDS = { light: ["#f3f3f1"], dark: ["#0f0f11", "#0e0e0d"] };

describe("the syntax palette", () => {
  it("still paints onto exactly the code backgrounds this file knows about", () => {
    const declared = [...RULES.matchAll(/^\s*--code:\s*(#[0-9a-f]{6})\s*;/gm)].map(match => match[1]);
    expect([...declared].sort()).toEqual([...CODE_BACKGROUNDS.light, ...CODE_BACKGROUNDS.dark].sort());
  });

  it("clears WCAG 4.5:1 for every emitted class, on every code background", () => {
    const [light, dark] = themeBlocks();
    const rules = syntaxRules();
    const inherited = rules.get("stx")?.color;
    expect(inherited, "`.stx` must set the colour the unpainted buckets inherit").toBeTruthy();
    const failures: string[] = [];
    for (const [theme, backgrounds, label] of [[light, CODE_BACKGROUNDS.light, "light"], [dark, CODE_BACKGROUNDS.dark, "dark"]] as const) {
      for (const name of SYNTAX_CLASSES) {
        const rule = rules.get(name);
        if (!rule) continue;
        const foreground = resolveColor(rule.color ?? inherited!, theme);
        if (!foreground) { failures.push(`${label} .${name}: cannot resolve colour ${rule.color ?? inherited}`); continue; }
        for (const background of backgrounds) {
          const surface = composite(background, rule.background ?? null, theme);
          if (!surface) { failures.push(`${label} .${name}: cannot resolve background ${rule.background}`); continue; }
          const ratio = contrast(foreground, surface);
          if (ratio < 4.5) failures.push(`${label} .${name} ${foreground} on ${surface} = ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("leaves no ramp token out of the contrast check", () => {
    for (const theme of themeBlocks()) {
      for (const token of EXPECTED_TOKENS) {
        expect(resolveColor(`var(${token})`, theme), `${token} does not resolve to a flat colour`).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  it("declares every token in both theme blocks", () => {
    const blocks = synTokensPerBlock();
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect([...block].sort()).toEqual([...EXPECTED_TOKENS].sort());
    }
  });

  it("exposes the same ramp as Tailwind colour tokens", () => {
    for (const token of EXPECTED_TOKENS) {
      const utility = token.replace("--syn-", "--color-syn-");
      expect(RULES, `${utility} missing from @theme`).toContain(`${utility}: var(${token})`);
    }
  });

  it("gives every renderer-emitted class a rule", () => {
    for (const name of SYNTAX_CLASSES) {
      expect(RULES, `.${name} has no rule in index.css`).toMatch(new RegExp(`^\\.${name}\\s*[,{]`, "m"));
    }
  });

  it("keeps the editor highlighter inside the shared vocabulary", () => {
    for (const name of EDITOR_SYNTAX_CLASSES) {
      expect(SYNTAX_CLASSES, `${name} is not in SYNTAX_CLASSES`).toContain(name);
    }
  });

  it("carries no leftover .tok-* rules", () => {
    expect(RULES.match(/^\.tok-[a-zA-Z-]+/gm) ?? []).toEqual([]);
  });

  it("keeps chrome achromatic — no chrome token takes a syntax hue", () => {
    const leaks = [...RULES.matchAll(/^\s*(--color-[a-z-]+)\s*:\s*var\((--syn-[a-z-]+)\)/gm)]
      .map(match => match[1])
      .filter(name => !name.startsWith("--color-syn-"));
    expect(leaks).toEqual([]);
  });
});

describe("the chrome ink on graphite", () => {
  const dark = () => themeBlocks()[1];
  const surfaces = (names: string[]) => names.map(name => [name, resolveColor(`var(${name})`, dark())] as const);

  it("keeps muted ink at 4.5:1 on the ground, cards and selected rows", () => {
    for (const [name, surface] of surfaces(["--background", "--card", "--secondary"])) {
      expect(surface, name).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrast(dark()["--muted-foreground"], surface!), `--muted-foreground on ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the link blue and inline code ink at 4.5:1 on the ground and cards", () => {
    for (const ink of ["--ring", "--code-ink"]) {
      for (const [name, surface] of surfaces(["--background", "--card"])) {
        expect(contrast(dark()[ink], surface!), `${ink} on ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
