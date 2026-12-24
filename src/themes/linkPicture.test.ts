// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CARD_HEIGHT, CARD_WIDTH } from "../linkCard";
import type { ThemeFile } from "../protocol/generated/protocol";
import { paletteFrom, SCENE_THEMES } from "./active";
import { coarsen, drawLinkPicture, linkPicturePng, MAX_LINK_PICTURE } from "./linkPicture";

vi.mock("./ownPicture", async original => ({ ...await original<typeof import("./ownPicture")>(), openPicture: vi.fn(async () => ({ naturalWidth: 2000, naturalHeight: 1250 })) }));

// What is drawn, in words and colors. How it looks was checked in Chromium and WebKit.
const words: string[] = [];
const fills: string[] = [];
let pictures = 0;
const PREFIX = "data:image/png;base64,";

beforeEach(() => {
  words.length = 0;
  fills.length = 0;
  pictures = 0;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    const pixels = (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4), width, height });
    const known: Record<string, unknown> = {
      canvas: this,
      fillText: (text: string) => words.push(text),
      drawImage: (source: unknown) => { if (!(source instanceof HTMLCanvasElement)) pictures += 1; },
      getImageData: (_x: number, _y: number, width: number, height: number) => pixels(width, height),
      createImageData: pixels,
      createLinearGradient: () => ({ addColorStop() {} }),
    };
    return new Proxy(known, { get: (all, name: string) => all[name] ?? (() => {}), set: (all, name: string, value) => { if (name === "fillStyle") fills.push(value); all[name] = value; return true; } }) as never;
  } as never);
});
afterEach(() => vi.restoreAllMocks());

const night: ThemeFile = { version: 1, id: "night", name: "Acme secret launch", appearance: "dark", colors: { canvas: "#0b1c22", text: "#e2f1f4" } };
const silk = SCENE_THEMES[0];

describe("the preview image of a theme", () => {
  it("is a new chat in the theme's colors, with nobody's own words in it", () => {
    const canvas = drawLinkPicture(night, null);
    expect([canvas?.width, canvas?.height]).toEqual([CARD_WIDTH, CARD_HEIGHT]);
    expect(words).toEqual(["Bridge", "What should we build?", "Ask Bridge anything", "Claude", "Tools", "Projects", "website", "mobile-app", "api"]);
    const { variables } = paletteFrom(night, "dark")!;
    for (const name of ["background", "foreground", "composer", "primary", "secondary", "muted-foreground"]) expect(fills, name).toContain(variables[name]);
  });

  it("shows both halves of a theme that has two", () => {
    const both: ThemeFile = { ...night, variants: { light: { canvas: "#fdf6e3", text: "#20303a" } } };
    drawLinkPicture(both, null);
    for (const half of ["light", "dark"] as const) expect(fills).toContain(paletteFrom(both, half)!.variables.background);
  });

  it("answers null where there is no canvas", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    expect(await linkPicturePng(night)).toBeNull();
  });
});

describe("making it fit", () => {
  const large = "A".repeat(Math.ceil((MAX_LINK_PICTURE * 4) / 3) + 4);

  it("makes the picture coarser until Bridge Cloud takes it", async () => {
    const read = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValueOnce(PREFIX + large).mockReturnValueOnce(PREFIX + large).mockReturnValue(`${PREFIX}small`);
    expect(await linkPicturePng(silk)).toBe("small");
    expect(read).toHaveBeenCalledTimes(3);
    expect(pictures, "the picture is in it").toBeGreaterThan(0);
  });

  it("leaves out a picture that never fits, and never sends one too large", async () => {
    let drawn = 0;
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => {
      const withPicture = pictures > drawn;
      drawn = pictures;
      return PREFIX + (withPicture ? large : "colors");
    });
    expect(await linkPicturePng(silk)).toBe("colors");
  });

  it("keeps fewer shades of each color, and leaves how solid it is", () => {
    const pixel = new Uint8ClampedArray([100, 101, 255, 77]);
    coarsen(pixel, 1);
    expect([...pixel]).toEqual([100, 101, 255, 77]);
    coarsen(pixel, 12);
    expect([...pixel]).toEqual([96, 96, 252, 77]);
  });
});
