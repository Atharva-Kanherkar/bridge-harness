// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cssFault } from "./css";
import { CSS_ROOTS, CSS_STOPS, wearableCss } from "./wornCss";

// jsdom reads no styles in a document of its own making, so the one of the test does.
beforeEach(() => { vi.spyOn(document.implementation, "createHTMLDocument").mockReturnValue(document); });

const BRIDGES: Readonly<Record<string, string>> = { "--background": "#fff", "--sidebar-w": "240px" };
const wear = (css: string) => wearableCss(css, name => BRIDGES[name] ?? "");
/** What is added to a selector, so that it reaches the chat and the sidebar only. */
const REACH = /:where\(:is\([^()]*\):not\([^()]*\)\)/g;
/** What goes on the page, with `@` for the reach. */
const inside = (css: string) => wear(css).text.replace(REACH, "@").replace(/\s+/g, " ").trim();

describe("the CSS of a theme", () => {
  it("reaches the chat and the sidebar only, and nothing Bridge asks with", () => {
    const [reach] = wear(".chat-markdown { color: red }").text.match(REACH)!;
    for (const root of ['[data-workspace-area="conversation"]', "[data-chat-header]", '[data-slot="sidebar"]']) {
      expect(CSS_ROOTS).toContain(root);
      expect(reach.split(":not(")[0]).toContain(`${root}, ${root} *`);
    }
    for (const stop of ["[data-own-look]", "[role=dialog]", "[role=alertdialog]"]) {
      expect(CSS_STOPS).toContain(stop);
      expect(reach.split(":not(")[1]).toContain(`${stop}, ${stop} *`);
    }
  });

  it("holds each selector of a list to that, before a pseudo-element", () => {
    expect(inside('p, a[title="x, y"]::before, body { color: red }')).toBe('p@, a[title="x, y"]@::before, body@ { color: red; }');
  });

  it("changes how things look, and says what it left out", () => {
    expect(inside(".chat-markdown { color: red; font-weight: 700; position: fixed; display: none }")).toBe(".chat-markdown@ { color: red; font-weight: 700; }");
    expect(wear(".chat-markdown { color: red; position: fixed; display: none; margin-top: 4px }").leftOut).toEqual(["display", "margin", "position"]);
    expect(wear("@media (min-width: 1px) { p { color: red; opacity: 0 } }")).toMatchObject({ leftOut: ["opacity"] });
    expect(wear("@keyframes a { from { color: red } }")).toEqual({ text: "", leftOut: ["@keyframes"] });
  });

  it("takes no more room than a look needs, and nothing by force", () => {
    expect(inside("p { letter-spacing: 900px; padding-top: 4px !important }")).toBe("p@ { letter-spacing: 32px; padding-top: 4px; }");
  });

  it("sets variables of its own under names Bridge does not have, and none of Bridge's", () => {
    const css = "p { --mine: 90px; --background: red; --sidebar-w: 1px; letter-spacing: var(--mine) }";
    expect(wear(css).leftOut).toEqual(["--background", "--sidebar-w"]);
    expect(inside(css)).toBe("p { --theme-own-mine: 90px; --theme-small-mine: 32px; } p@ { letter-spacing: var(--theme-small-mine); }");
  });

  it("stops at some number of selectors", () => {
    expect(wear(`${"a,".repeat(3000)}a { color: red }`)).toEqual({ text: "", leftOut: ["everything after 2,000 selectors"] });
  });

  it("puts nothing on the page of what the check refuses", () => {
    const cases = readFileSync("testing/fixtures/themes/cases.ndjson", "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { id: string; text: string; ok: boolean; field?: string });
    const refused = cases.filter(item => !item.ok && item.field === "css").map(item => (JSON.parse(item.text) as { css: unknown }).css);
    expect(refused.length).toBeGreaterThan(12);
    for (const css of refused) {
      expect(cssFault(css), JSON.stringify(css)).not.toBeNull();
      expect(wear(css as string)).toEqual({ text: "", leftOut: ["all of it"] });
    }
  });
});
