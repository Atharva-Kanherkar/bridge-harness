import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach } from "vitest";
import { HarnessMark, RegistryLogo, countLogoColours, harnessChartDot, harnessTintClass, logoTone, sampleLogo, useHarnessLevelTone } from "./harnessMarks";
import { rememberRegistryAgents, resetRegistryAgents } from "../acpRegistry";
import { BRIDGE_ICON_PATH } from "../brand/bridgeIcon";
import { parseThemeColor } from "../themes/color";
import { contrast, rgb } from "../themes/measure";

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

  it("renders OpenAI in the page ink and never in a harness tint", () => {
    const codex = markup("codex");
    expect(codex).not.toContain("text-harness-");
  });

  // Cursor's five facets come from tokens so Paper can invert the ladder
  // without a second component.
  it("draws Cursor from its own facet tokens, with no Bridge hue", () => {
    const cursor = markup("cursor");
    expect(cursor.match(/<polygon/g)).toHaveLength(6);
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
    expect(sampleLogo(tainted, fakeImage)).toEqual({ ownColours: false, tone: null });

    const mono = {
      drawImage: () => undefined,
      getImageData: () => ({ data: pixels([0, 0, 0, 255, 400]) }) as ImageData,
    };
    expect(sampleLogo(mono, fakeImage)).toEqual({ ownColours: false, tone: null });

    const twoTone = {
      drawImage: () => undefined,
      getImageData: () => ({ data: pixels([20, 120, 255, 255, 600], [255, 255, 255, 255, 300]) }) as ImageData,
    };
    expect(sampleLogo(twoTone, fakeImage)).toMatchObject({ ownColours: true, tone: { light: "#1478ff" } });
  });

  it("reads the main color of a logo, and none from a black, white or gray one", () => {
    const main = (...colours: Parameters<typeof pixels>) => logoTone(pixels(...colours))?.light;
    // A white background outweighs the color but is not one.
    expect(main([255, 255, 255, 255, 700], [20, 120, 255, 255, 300])).toBe("#1478ff");
    expect(main([190, 90, 20, 255, 300], [40, 160, 80, 255, 100])).toBe("#be5a14");
    // Reds on both sides of 0 degrees are one color, not two halves of one.
    expect(main([230, 20, 40, 255, 200], [230, 40, 20, 255, 200], [20, 120, 255, 255, 250])).toBe("#e61e1e");
    expect(logoTone(pixels([0, 0, 0, 255, 500], [140, 135, 130, 255, 500]))).toBeNull();
    // A sliver of color is an edge, not the logo's color.
    expect(logoTone(pixels([0, 0, 0, 255, 950], [20, 120, 255, 255, 50]))).toBeNull();
    expect(logoTone(pixels([20, 120, 255, 0, 100]))).toBeNull();
  });

  it("shows any logo color on both appearances, as dots and as the level's name", () => {
    const [paper, graphite] = [rgb("#ffffff"), rgb("#1a1a1a")];
    for (const logo of ["#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#000080", "#ff00ff", "#0b7f86", "#ffd0d0"]) {
      const [red, green, blue] = rgb(logo);
      const tone = logoTone(pixels([red, green, blue, 255, 100]))!;
      expect(contrast(rgb(tone.light), paper), `${logo} on paper`).toBeGreaterThanOrEqual(2.95);
      expect(contrast(rgb(tone.dark), graphite), `${logo} on graphite`).toBeGreaterThanOrEqual(3);
      expect(contrast(rgb(tone.lightHot), paper), `${logo} name on paper`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb(tone.darkHot), graphite), `${logo} name on graphite`).toBeGreaterThanOrEqual(4.5);
      for (const made of Object.values(tone)) expect(Math.abs(parseThemeColor(made)!.color.h - parseThemeColor(logo)!.color.h), `${logo} hue`).toBeLessThan(3);
    }
  });
});

describe("the thinking slider's color", () => {
  const Probe = ({ harness }: { harness: string }) => <>{JSON.stringify(useHarnessLevelTone(harness))}</>;
  const tone = (harness: string) => renderToStaticMarkup(<Probe harness={harness} />).replaceAll("&quot;", "");

  it("follows the mark: a color for a colored one, gray for one in ink", () => {
    expect(["claude", "opencode", "antigravity", "antigravity-acp"].map(tone)).toEqual(["claude", "opencode", "antigravity", "antigravity"]);
    for (const harness of ["codex", "cursor", "grok", "pi", "bridge", "some-acp-agent"]) expect(tone(harness), harness).toBe("neutral");
  });

  it("has a color for every mark with a tint", () => {
    for (const harness of ["claude", "codex", "opencode", "cursor", "grok", "pi"]) {
      expect(tone(harness) !== "neutral", harness).toBe(harnessTintClass(harness).startsWith("text-harness-"));
    }
  });
});
