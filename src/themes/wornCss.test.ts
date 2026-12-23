// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cssFault } from "./css";
import { CSS_ROOTS, CSS_STOPS, wearableCss } from "./wornCss";

// jsdom reads no styles in a document of its own making, so the one of the test does.
beforeEach(() => { vi.spyOn(document.implementation, "createHTMLDocument").mockReturnValue(document); });

const wear = (css: string) => wearableCss(css, name => name === "--background");
/** What is left of `css`, without the scope around it. */
const inside = (css: string) => wear(css).text.split("\n").slice(1, -1).join(" ").replace(/\s+/g, " ");

describe("the CSS of a theme", () => {
  it("reaches the chat and the sidebar only, and nothing Bridge asks with", () => {
    expect(wear(".chat-markdown { color: red }").text.split("\n")[0]).toBe(`@scope (${CSS_ROOTS}) to (${CSS_STOPS}) {`);
    for (const root of ['[data-workspace-area="conversation"]', "[data-chat-header]", '[data-slot="sidebar"]']) expect(CSS_ROOTS).toContain(root);
    for (const stop of ["[data-own-look]", "[role=dialog]", "[role=alertdialog]"]) expect(CSS_STOPS).toContain(stop);
  });

  it("changes how things look, and says what it left out", () => {
    expect(inside(".chat-markdown { color: red; font-weight: 700; position: fixed; display: none }")).toBe(".chat-markdown {color: red; font-weight: 700;}");
    expect(wear(".chat-markdown { color: red; position: fixed; display: none; margin-top: 4px }").leftOut).toEqual(["display", "margin", "position"]);
    expect(wear("@media (min-width: 1px) { p { color: red; opacity: 0 } }")).toMatchObject({ leftOut: ["opacity"] });
    expect(wear("@keyframes a { from { color: red } }")).toEqual({ text: "", leftOut: ["@keyframes"] });
  });

  it("sets variables of its own, and none of Bridge's", () => {
    expect(wear("p { --mine: red; --background: red }").leftOut).toEqual(["--background"]);
    expect(inside("p { --mine: red; --background: red }")).toContain("--mine: red");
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
