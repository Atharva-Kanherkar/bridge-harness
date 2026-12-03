import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach } from "vitest";
import { HarnessMark, RegistryLogo, countLogoColours, detectLogoOwnColours, harnessChartDot, harnessTintClass } from "./harnessMarks";
import { rememberRegistryAgents, resetRegistryAgents } from "../acpRegistry";
import { BRIDGE_ICON_PATH } from "../brand/bridgeIcon";

const markup = (harness?: string | null, live = false) =>
  renderToStaticMarkup(<HarnessMark harness={harness} live={live} />);

describe("HarnessMark", () => {
  it("gives each built-in harness its own figure", () => {
    const harnesses = ["claude", "codex", "opencode", "cursor", "pi"];
    const drawn = harnesses.map(harness => markup(harness));
    for (const [index, harness] of harnesses.entries()) {
      expect(drawn[index]).toContain(`data-harness="${harness}"`);
    }
    // Distinct figures, so no two harnesses read as the same agent.
    expect(new Set(drawn.map(html => html.replace(/data-harness="[^"]*"/, "")))).toHaveLength(harnesses.length);
  });

  // The marks are the vendors' own paths now, not shapes Bridge generated from
  // an arm count. The old generator produced short two-point `M…L…` subpaths;
  // the real marks are long curves.
  it("draws the vendors' own marks rather than generated stand-ins", () => {
    expect(markup("codex")).toContain("M22.2819 9.8211");
    expect(markup("claude")).toContain("m4.7144 15.9555");
    expect(markup("opencode")).toContain("M2.4 0h19.2v24H2.4z");
    expect(markup("cursor")).toContain("12.00 3.40 19.45 7.70 4.55 7.70");
    // Pi's published one-colour mark, scaled from its 560 grid.
    expect(markup("pi")).toContain("M7 22H2V7H7V12H12V17H7V22Z");
    expect(markup("pi")).toContain("text-foreground");
    expect(markup("pi")).not.toContain("text-harness-");
  });

  it("renders OpenAI in the page ink and never in a harness tint", () => {
    const codex = markup("codex");
    expect(codex).toContain("text-foreground");
    expect(codex).not.toContain("text-harness-");
    expect(harnessTintClass("codex")).toBe("text-foreground");
  });

  it("tints Claude and OpenCode, and drops OpenCode's inner block to 45%", () => {
    expect(markup("claude")).toContain("text-harness-claude");
    const opencode = markup("opencode");
    expect(opencode).toContain("text-harness-opencode");
    expect(opencode).toContain("opacity-45");
    expect(opencode).toContain("<rect");
  });

  // Cursor's five facets come from tokens so Paper can invert the ladder
  // without a second component.
  it("draws Cursor from its own facet tokens, with no Bridge hue", () => {
    const cursor = markup("cursor");
    expect(cursor.match(/<polygon/g)).toHaveLength(6);
    expect(cursor).toContain("fill-cursor-facet-lightest");
    expect(cursor).not.toContain("text-harness-");
  });

  // `bridge` means "Bridge picks the runtime", which is not an unknown agent.
  // Falling through to the gapped ring made every Bridge preset row look like it
  // was loading.
  it("gives Bridge its own achromatic glyph rather than the unknown spinner", () => {
    const bridge = markup("bridge");
    expect(bridge).toContain('data-harness="bridge"');
    expect(bridge).not.toContain("A8.6 8.6");
    expect(bridge).toContain("text-muted-foreground");
    expect(bridge).not.toContain("text-harness-");
    expect(bridge).toContain(BRIDGE_ICON_PATH);
    expect(bridge).toContain('fill-rule="evenodd"');
  });

  // The harness id space is open, so an agent Bridge has no mark for must still
  // get something honest rather than another harness's figure.
  it("falls back to the arc spinner and the muted tint for an unknown harness", () => {
    const unknown = markup("some-acp-agent");
    expect(unknown).toContain("text-muted-foreground");
    expect(unknown).toContain("A8.6 8.6");
    expect(unknown).not.toContain("text-harness-");
    expect(markup(null)).toContain("A8.6 8.6");
    expect(harnessTintClass("some-acp-agent")).toBe("text-muted-foreground");
  });

  it("animates only when live, so reduced motion shows the frame we drew", () => {
    expect(markup("claude", true)).toContain("harness-mark-live");
    expect(markup("claude", false)).not.toContain("harness-mark-live");
  });

  // A vendor mark that spins reads as a logo being spun. Opacity is the only
  // channel `.harness-mark-live` is allowed to move.
  it("never rotates: the live class animates opacity alone", () => {
    const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");
    const rule = /\.harness-mark-live\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("harness-breathe");
    expect(rule).not.toContain("harness-turn");
    expect(css).not.toContain("@keyframes harness-turn");
  });

  // The label beside the mark always names the harness, so the mark itself is
  // decoration as far as assistive technology is concerned.
  it("is hidden from assistive technology", () => {
    for (const harness of ["claude", "codex", "opencode", "cursor", "unknown"]) {
      expect(markup(harness)).toContain('aria-hidden="true"');
    }
  });
});

describe("HarnessMark for agents from the ACP Registry", () => {
  afterEach(resetRegistryAgents);
  const icon = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
  const agent = (id: string, builtIn?: string) => ({
    id, name: id, version: "1", description: "", authors: [], license: "MIT", distributions: [], icon, builtIn,
  });

  it("draws an installed registry agent's own logo, tinted to the ink", () => {
    rememberRegistryAgents({ agents: [agent("gemini")] });
    const html = markup("gemini");
    expect(html).toContain(`href="${icon}"`);
    expect(html).toContain("<feFlood");
    expect(html).toContain('data-registry-icon="true"');
  });

  it("keeps the generic mark for an id with no logo, and the drawn mark for a built-in", () => {
    expect(markup("amp-acp")).not.toContain("<image");
    rememberRegistryAgents({ agents: [{ ...agent("claude-acp", "claude") }, agent("claude")] });
    expect(markup("claude")).toContain("m4.7144 15.9555");
    expect(markup("claude")).not.toContain("<image");
  });

  it("draws a catalog row's logo before the agent is installed", () => {
    expect(renderToStaticMarkup(<RegistryLogo icon={icon} />)).toContain(`href="${icon}"`);
    expect(renderToStaticMarkup(<RegistryLogo />)).not.toContain("<image");
  });

  it("draws Antigravity with its four-colour brand gradient instead of the monochrome registry icon", () => {
    rememberRegistryAgents({ agents: [agent("antigravity-acp")] });
    for (const id of ["antigravity-acp", "antigravity"]) {
      const html = markup(id);
      expect(html).toContain("<linearGradient");
      expect(html).toContain("var(--antigravity-blue)");
      expect(html).toContain("var(--antigravity-green)");
      expect(html).not.toContain("<image");
      expect(harnessChartDot(id)).toBe("bg-chart-antigravity");
    }
    const catalog = renderToStaticMarkup(<RegistryLogo harness="antigravity-acp" icon={icon} />);
    expect(catalog).toContain("<linearGradient");
    expect(catalog).not.toContain("<image");
  });
});

describe("registry logo colours", () => {
  const pixels = (...colours: Array<[number, number, number, number, number]>) => {
    const data: number[] = [];
    for (const [r, g, b, a, count] of colours) for (let index = 0; index < count; index += 1) data.push(r, g, b, a);
    return new Uint8ClampedArray(data);
  };

  it("treats a one-ink glyph as tintable and a two-tone logo as its own colours", () => {
    expect(countLogoColours(pixels([0, 0, 0, 255, 300], [0, 0, 0, 0, 700]))).toBe(1);
    expect(countLogoColours(pixels([20, 120, 255, 255, 600], [255, 255, 255, 255, 300], [0, 0, 0, 0, 100]))).toBe(2);
    // Anti-aliased edges are a sliver of the logo and do not count as a colour.
    expect(countLogoColours(pixels([0, 0, 0, 255, 500], [128, 128, 128, 255, 10]))).toBe(1);
    expect(countLogoColours(pixels([0, 0, 0, 0, 100]))).toBe(0);
  });

  it("falls back to tinting without throwing when canvas pixel sampling fails", () => {
    const fakeImage = {} as CanvasImageSource;
    const tainted = {
      drawImage: () => undefined,
      getImageData: () => { throw new DOMException("The operation is insecure.", "SecurityError"); },
    };
    expect(detectLogoOwnColours(tainted, fakeImage)).toBe(false);

    const mono = {
      drawImage: () => undefined,
      getImageData: () => ({ data: pixels([0, 0, 0, 255, 400]) }) as ImageData,
    };
    expect(detectLogoOwnColours(mono, fakeImage)).toBe(false);

    const twoTone = {
      drawImage: () => undefined,
      getImageData: () => ({ data: pixels([20, 120, 255, 255, 600], [255, 255, 255, 255, 300]) }) as ImageData,
    };
    expect(detectLogoOwnColours(twoTone, fakeImage)).toBe(true);
  });
});
