import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOCK_IMAGE_WAIT_MS, fetchedImages, withBlockImages, type BlockImages } from "./blockImages";

const ONE = "assets/0123456789abcdef.png";
const TWO = "assets/fedcba9876543210.svg";
const URI: Record<string, string> = { [ONE]: "data:image/png;base64,AAAA", [TWO]: "data:image/svg+xml;base64,BB==" };
const images: BlockImages = async path => URI[path] ?? null;

afterEach(() => vi.useRealTimers());

describe("withBlockImages", () => {
  it("fills a name in an attribute, a url() and a script's string, reading each image once", async () => {
    const read = vi.fn(images);
    const html = [
      `<img src="${ONE}">`, `<img src='${ONE}'>`, `<img src=${ONE}>`, `<image href="${TWO}"/>`,
      `<style>a{background:url(${ONE})}b{background:url( "${TWO}" )}</style>`,
      `<i style="background:url(&quot;${ONE}&quot;)"></i>`,
      `<script>img.src = "${ONE}"; const t = \`${TWO}\`;</script>`,
    ].join("\n");
    const filled = await withBlockImages(html, read);
    expect(filled).toBe(html.replaceAll(ONE, URI[ONE]!).replaceAll(TWO, URI[TWO]!));
    expect(read.mock.calls.map(([path]) => path)).toEqual([ONE, TWO]);
  });

  it("leaves words, other hosts and names that are not an image's alone", () => {
    for (const html of [
      "<p>no images</p>",
      `<p>Saved as ${ONE} on the page</p>`,
      `<img src="https://evil.example/${ONE}">`,
      `<img src="../${ONE}">`,
      '<img src="assets/0123456789abcdef.exe">',
      '<img src="assets/0123456789ABCDEF.png">',
      '<img src="assets/0123456789abcdef.pngx">',
    ]) expect(withBlockImages(html, images), html).toBeNull();
  });

  it("keeps the name of an image that is missing, fails or is not an image", async () => {
    const html = `<img src="${ONE}"><img src="${TWO}">`;
    expect(await withBlockImages(html, async path => (path === ONE ? null : URI[TWO]!))).toBe(html.replace(TWO, URI[TWO]!));
    expect(await withBlockImages(html, async () => { throw new Error("offline"); })).toBe(html);
    expect(await withBlockImages(html, () => { throw new Error("offline"); })).toBe(html);
    expect(await withBlockImages(html, async () => '"><script>alert(1)</script>')).toBe(html);
  });

  it("runs the block without an image that never answers", async () => {
    vi.useFakeTimers();
    const html = `<img src="${ONE}"><img src="${TWO}">`;
    const filled = withBlockImages(html, path => (path === ONE ? new Promise(() => {}) : images(path)))!;
    await vi.advanceTimersByTimeAsync(BLOCK_IMAGE_WAIT_MS);
    expect(await filled).toBe(html.replace(TWO, URI[TWO]!));
  });

  it("counts an image at every place it shows against the limit", async () => {
    const html = `<img src="${ONE}"><img src="${ONE}"><img src="${TWO}">`;
    // Room for the first once, not twice; the second still fits.
    expect(await withBlockImages(html, images, URI[ONE]!.length * 2 - 1)).toBe(html.replace(TWO, URI[TWO]!));
  });
});

describe("fetchedImages", () => {
  it("reads an image of the page from its URL, and nothing that is not an image", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": String(input).endsWith("/sha1") ? "image/png" : "text/html" } }));
    const read = fetchedImages(hash => ({ "0123456789abcdef": "/assets/sha1", fedcba9876543210: "/assets/sha2" })[hash], fetcher as unknown as typeof fetch);
    expect(await read(ONE)).toBe("data:image/png;base64,AQID");
    expect(await read(TWO)).toBeNull();
    expect(await read("assets/1111111111111111.png")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
