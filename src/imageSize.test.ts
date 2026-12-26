import { describe, expect, it } from "vitest";
import { fitHeight, imageSize } from "./imageSize";

const uri = (bytes: number[], type = "image/png") => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
const text = (value: string) => [...value].map(letter => letter.charCodeAt(0));
const be = (value: number, count: number) => Array.from({ length: count }, (_, index) => (value >>> (8 * (count - 1 - index))) & 255);
const le = (value: number, count: number) => be(value, count).reverse();
const padding = (count: number) => Array.from({ length: count }, () => 0);

const png = (width: number, height: number) => [0x89, ...text("PNG\r\n\x1a\n"), ...be(13, 4), ...text("IHDR"), ...be(width, 4), ...be(height, 4), 8, 2, 0, 0, 0];
const segment = (kind: number, body: number[]) => [0xff, kind, ...be(body.length + 2, 2), ...body];
const frame = (width: number, height: number, kind = 0xc0) => segment(kind, [8, ...be(height, 2), ...be(width, 2), 3, ...padding(9)]);
const exif = (orientation: number, little: boolean) => {
  const number = little ? le : be;
  return segment(0xe1, [...text("Exif\0\0"), ...text(little ? "II" : "MM"), ...number(42, 2), ...number(8, 4), ...number(2, 2),
    ...number(0x010f, 2), ...number(2, 2), ...number(1, 4), ...padding(4),
    ...number(0x0112, 2), ...number(3, 2), ...number(1, 4), ...number(orientation, 2), 0, 0, ...padding(4)]);
};
const jpeg = (...segments: number[][]) => [0xff, 0xd8, ...segments.flat(), 0xff, 0xd9, 0, 0, 0];
const webp = (kind: string, body: number[]) => [...text("RIFF"), ...le(100, 4), ...text("WEBP"), ...text(kind), ...le(body.length, 4), ...body, ...padding(6)];

describe("imageSize", () => {
  it("reads a PNG", () => expect(imageSize(uri(png(1200, 500)))).toEqual({ width: 1200, height: 500 }));

  it("reads a GIF", () => expect(imageSize(uri([...text("GIF89a"), ...le(320, 2), ...le(200, 2), ...padding(6)], "image/gif"))).toEqual({ width: 320, height: 200 }));

  it("reads a JPEG past metadata longer than one decoded piece", () => {
    const profile = segment(0xe2, padding(40_000));
    expect(imageSize(uri(jpeg(profile, profile, segment(0xc4, padding(30)), frame(4032, 3024)), "image/jpeg"))).toEqual({ width: 4032, height: 3024 });
    expect(imageSize(uri(jpeg([0xff], frame(64, 48, 0xc2)), "image/jpeg"))).toEqual({ width: 64, height: 48 });
  });

  it.each([true, false])("turns a JPEG its metadata turns (little endian %s)", little => {
    expect(imageSize(uri(jpeg(exif(6, little), frame(4032, 3024)), "image/jpeg"))).toEqual({ width: 3024, height: 4032 });
    expect(imageSize(uri(jpeg(exif(3, little), frame(4032, 3024)), "image/jpeg"))).toEqual({ width: 4032, height: 3024 });
  });

  it("reads the three kinds of WebP", () => {
    expect(imageSize(uri(webp("VP8X", [0, 0, 0, 0, ...le(1919, 3), ...le(1079, 3)]), "image/webp"))).toEqual({ width: 1920, height: 1080 });
    expect(imageSize(uri(webp("VP8L", [0x2f, ...le((799 | (599 << 14)) >>> 0, 4)]), "image/webp"))).toEqual({ width: 800, height: 600 });
    expect(imageSize(uri(webp("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le(640, 2), ...le(480, 2)]), "image/webp"))).toEqual({ width: 640, height: 480 });
  });

  it("says nothing for an image it cannot read", () => {
    expect(imageSize("data:image/svg+xml;utf8,<svg/>")).toBeUndefined();
    expect(imageSize("https://example.com/a.png")).toBeUndefined();
    expect(imageSize("data:image/png;base64,")).toBeUndefined();
    expect(imageSize("data:image/png;base64,@@@@@@@@@@@@@@@@@@@@@@@@")).toBeUndefined();
    expect(imageSize(uri(png(1200, 500).slice(0, 18)))).toBeUndefined();
    expect(imageSize(uri(png(0, 500)))).toBeUndefined();
    expect(imageSize(uri(jpeg(segment(0xe0, padding(14))), "image/jpeg"))).toBeUndefined();
    expect(imageSize(uri([0xff, 0xd8, 0xff, 0xe0, 0, 0, ...padding(20)], "image/jpeg"))).toBeUndefined();
  });
});

describe("fitHeight", () => {
  it("shrinks a tall picture in proportion and leaves a small one alone", () => {
    expect(fitHeight({ width: 640, height: 360 }, 160)).toEqual({ width: 284.44, height: 160 });
    expect(fitHeight({ width: 90, height: 60 }, 160)).toEqual({ width: 90, height: 60 });
  });
});
