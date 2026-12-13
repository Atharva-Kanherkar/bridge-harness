import { afterEach, describe, expect, it } from "vitest";
import { isAppArtifactLink, pagesOrigin, parseArtifactLink, setPagesOrigin } from "./artifactLinks";

const ART = "art_0123456789abcdefABCDEFgh";
const TOKEN = `pub_${"A1b2_C3-d4".repeat(4)}xyz`;
const ORIGIN = "https://pages.example";

describe("parseArtifactLink", () => {
  afterEach(() => setPagesOrigin(null));

  // The same table as the core's `links_are_recognized_only_in_their_canonical_shapes`.
  it.each([
    [`bridge://a/${ART}`, { kind: "artifact", id: ART }],
    [`  https://pages.example/a/${ART}  `, { kind: "artifact", id: ART }],
    [`HTTPS://Pages.Example/a/${ART}`, { kind: "artifact", id: ART }],
    [`https://pages.example/a/${ART}/v/${"a".repeat(64)}`, { kind: "artifact", id: ART }],
    [`https://pages.example/a/${ART}#roadmap-q4`, { kind: "artifact", id: ART }],
    [`https://pages.example/p/${TOKEN}`, { kind: "public", token: TOKEN }],
    [`https://pages.example/p/${TOKEN}#intro`, { kind: "public", token: TOKEN }],
    [`https://elsewhere.example/a/${ART}`, undefined],
    [`https://pages.example.evil.test/a/${ART}`, undefined],
    [`https://pages.example:8443/a/${ART}`, undefined],
    [`http://pages.example/a/${ART}`, undefined],
    [`https://pages.example/a/${ART}?utm_source=x`, undefined],
    [`https://pages.example/a/${ART}.`, undefined],
    [`https://pages.example/a/${ART})`, undefined],
    [`https://pages.example/a/${ART}/`, undefined],
    [`https://pages.example/a/${ART}/v/abc`, undefined],
    ["https://pages.example/a/art_short", undefined],
    [`https://pages.example/p/${TOKEN.slice(0, 20)}`, undefined],
    [`bridge://a/${ART}/extra`, undefined],
    [`bridge://p/${ART}`, undefined],
    [`https://pages.example/i/${ART}`, undefined],
  ])("%s", (url, expected) => {
    expect(parseArtifactLink(url, ORIGIN)).toEqual(expected);
  });

  it("knows no web links until the pages host is known", () => {
    expect(TOKEN).toHaveLength(47);
    expect(parseArtifactLink(`${ORIGIN}/a/${ART}`)).toBeUndefined();
    expect(parseArtifactLink(`bridge://a/${ART}`)).toEqual({ kind: "artifact", id: ART });
    setPagesOrigin(`${ORIGIN}/`);
    expect(pagesOrigin()).toBe(ORIGIN);
    expect(parseArtifactLink(`${ORIGIN}/a/${ART}`)).toEqual({ kind: "artifact", id: ART });
  });

  it("treats only bridge://a/ as an app link", () => {
    expect(isAppArtifactLink(`bridge://a/${ART}`)).toBe(true);
    expect(isAppArtifactLink(`${ORIGIN}/a/${ART}`)).toBe(false);
  });
});
