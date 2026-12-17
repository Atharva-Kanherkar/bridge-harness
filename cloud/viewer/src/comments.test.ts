// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { anchorFor, locate, matchable, pageText, rangeOf } from "./comments";

function page(html: string) {
  const root = document.createElement("article");
  root.innerHTML = html;
  document.body.replaceChildren(root);
  return root;
}

const anchor = (exact: string, prefix = "", suffix = "", start = 0) => ({ exact, prefix, suffix, start_utf16: start, end_utf16: start + exact.length });

describe("the page's text", () => {
  it("reads blocks one space apart and skips what is not words", () => {
    const root = page("<h1>Plan</h1><p>We ship <strong>on Friday</strong>.</p><ul><li>check</li><li>test</li></ul><svg><text>x</text></svg><span class='katex-mathml'>mathml</span>");
    expect(pageText(root).text).toBe("Plan We ship on Friday. check test ");
  });

  it("quotes a selection across marks with its context and offsets", () => {
    const root = page("<p>We ship <strong>on Friday</strong> after the docs land.</p>");
    const strong = root.querySelector("strong")!.firstChild!;
    const after = root.querySelector("p")!.lastChild!;
    const range = document.createRange();
    range.setStart(root.querySelector("p")!.firstChild!, 3);
    range.setEnd(after, 6);
    expect(strong.textContent).toBe("on Friday");
    expect(anchorFor(root, range, "a".repeat(64))).toEqual({
      exact: "ship on Friday after",
      prefix: "We ",
      suffix: " the docs land. ",
      start_utf16: 3,
      end_utf16: 23,
      version_hash: "a".repeat(64),
    });
  });

  it("refuses a selection outside the page or with no words", () => {
    const root = page("<p>Hello</p><p> </p>");
    const outside = document.createElement("p");
    outside.textContent = "elsewhere";
    document.body.append(outside);
    const range = document.createRange();
    range.selectNodeContents(outside);
    expect(anchorFor(root, range)).toBeNull();
    range.selectNodeContents(root.querySelectorAll("p")[1]);
    expect(anchorFor(root, range)).toBeNull();
  });

  it("caps a quote at 500 characters", () => {
    const root = page(`<p>${"word ".repeat(200)}</p>`);
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(anchorFor(root, range)?.exact.length).toBeLessThanOrEqual(500);
  });
});

describe("finding a thread's passage", () => {
  const root = () => page("<h1>Plan</h1><p>We ship <strong>on Friday</strong> after <a href='#'>the docs</a> land.</p><ul><li>check it</li><li>test <code>it</code></li></ul>");

  it("finds a web quote and an app quote with Markdown in it, and marks the right words", () => {
    const text = pageText(root());
    const at = (spot: { start: number; end: number } | null) => spot && rangeOf(text, spot.start, spot.end)?.toString();
    expect(at(locate(text, anchor("ship on Friday", "We ")))).toBe("ship on Friday");
    expect(at(locate(text, anchor("ship **on Friday**", "We ")))).toBe("ship on Friday");
    expect(at(locate(text, anchor("[the docs](https://x.test/a_b) land")))).toBe("the docs land");
    expect(at(locate(text, anchor("check it\n- test `it`")))).toBe("check ittest it");
  });

  it("takes the context nearest where the quote was, the only match without context, and nothing otherwise", () => {
    const text = pageText(root());
    expect(locate(text, anchor("it", "test "))?.start).toBe(text.text.lastIndexOf("it"));
    expect(locate(text, anchor("it", "", "", 1000))?.start).toBe(text.text.lastIndexOf("it"));
    expect(locate(text, anchor("it", "zz"))).toBeNull();
    expect(locate(text, anchor("Thursday"))).toBeNull();
    expect(locate(text, anchor("**"))).toBeNull();
  });

  it("reads Markdown the way Bridge's matcher does", () => {
    expect(matchable("a **b** [c](u) \\*d\\* `e`\n> - [x] f")).toBe("a b c *d* e f");
  });
});
