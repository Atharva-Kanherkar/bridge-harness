// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

class FakeFontFace {
  constructor(readonly family: string, readonly source: string | BufferSource) {}
}
(window as unknown as { FontFace: unknown }).FontFace = FakeFontFace;
const { withoutCdnFallback } = await import("./drawingAssets");

describe("Excalidraw font sources", () => {
  it("drops the esm.sh fallback and keeps the viewer's own copy", () => {
    const ours = "url(https://pages.example/assets/excalidraw-0.18.1/fonts/Excalifont/Excalifont-Regular-a88b72a24fb54c9f94e3b5fdaa7481c9.woff2) format('woff2')";
    const cdn = "url(https://esm.sh/@excalidraw/excalidraw@0.18.1/dist/prod/fonts/Excalifont/Excalifont-Regular-a88b72a24fb54c9f94e3b5fdaa7481c9.woff2) format('woff2')";
    expect(withoutCdnFallback(`${ours}, ${cdn}`)).toBe(ours);
  });

  it("leaves a source without a fallback alone", () => {
    expect(withoutCdnFallback("url(data:font/woff2;base64,AAAA)")).toBe("url(data:font/woff2;base64,AAAA)");
  });

  it("strips the fallback from faces Excalidraw builds", () => {
    const face = new window.FontFace("Excalifont", "url(https://pages.example/a.woff2) format('woff2'), url(https://esm.sh/a.woff2) format('woff2')") as unknown as FakeFontFace;
    expect(face.source).toBe("url(https://pages.example/a.woff2) format('woff2')");
  });
});
