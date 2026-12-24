// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from "vitest";
import { createBlockSplitter, FileLinkContext, Markdown, MentionText, renderMathToHtml, RichFence, richFenceKind, splitBlocks, type FileLinks, loadMath } from "./Markdown";
import * as highlight from "./highlight";
import { currentAppearance } from "../appearance";
import { drawnDiagrams } from "../drawnDiagrams";
import { withNotesContext } from "../notesBrief";

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn().mockResolvedValue(true),
  render: vi.fn().mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' }),
}));
vi.mock("mermaid", () => ({ default: mermaidMock }));

describe("rich fences shared with the notes editor", () => {
  it("names the rich fence kinds and nothing else", () => {
    expect(richFenceKind("mermaid")).toBe("mermaid");
    expect(richFenceKind(" Mermaid ")).toBe("mermaid");
    expect(richFenceKind("diagram")).toBe("diagram");
    expect(richFenceKind("HTML")).toBe("html");
    expect(richFenceKind("html id=calc")).toBe("html");
    expect(richFenceKind("mermaid  title")).toBe("mermaid");
    for (const alias of ["math", "latex", "tex"]) expect(richFenceKind(alias)).toBe("math");
    for (const plain of ["", "ts", "rust", "storage-plan", "mermaidx"]) expect(richFenceKind(plain), plain).toBeNull();
  });

  it("renders a rich fence with the chat's renderer", () => {
    expect(renderToStaticMarkup(<RichFence lang="math" body="x^2" />)).toContain("katex");
    expect(renderToStaticMarkup(<RichFence lang="html" body="<b>hi</b>" />)).toContain('sandbox=""');
    expect(renderToStaticMarkup(<RichFence lang="mermaid" body="graph TD; A-->B" />)).toContain("Rendering diagram");
    expect(renderToStaticMarkup(<RichFence lang="ts" body="let x" />)).toBe("");
  });
});

describe("splitBlocks rich content detection", () => {
  it("detects a diagram fenced block", () => {
    const spec = '{"nodes":[],"edges":[],"caption":"c","ariaLabel":"a"}';
    const blocks = splitBlocks("```diagram\n" + spec + "\n```");
    expect(blocks).toEqual([{ kind: "diagram", spec }]);
  });

  it("detects a Mermaid fenced block", () => {
    expect(splitBlocks("```mermaid\ngraph TD; A-->B;\n```")).toEqual([
      { kind: "mermaid", code: "graph TD; A-->B;" },
    ]);
  });

  it("detects an html fenced block", () => {
    const blocks = splitBlocks("```html\n<b>hi</b>\n```");
    expect(blocks).toEqual([{ kind: "html", html: "<b>hi</b>" }]);
  });

  it("detects a math fenced block and its aliases", () => {
    expect(splitBlocks("```math\nx^2\n```")).toEqual([{ kind: "math", tex: "x^2" }]);
    expect(splitBlocks("```latex\nx^2\n```")).toEqual([{ kind: "math", tex: "x^2" }]);
  });

  it("detects $$ display math, single-line and multi-line", () => {
    expect(splitBlocks("$$a=b$$")).toEqual([{ kind: "math", tex: "a=b" }]);
    expect(splitBlocks("$$\n\\int_0^1 x\\,dx\n$$")).toEqual([{ kind: "math", tex: "\\int_0^1 x\\,dx" }]);
  });

  it("leaves ordinary fenced code untouched", () => {
    expect(splitBlocks("```ts\nconst x = 1;\n```")).toEqual([{ kind: "code", lang: "ts", body: "const x = 1;", closed: true }]);
  });

  it("marks a fence still waiting for its closing line as open", () => {
    expect(splitBlocks("Run this:\n\n```bash\nbun inst")).toEqual([
      { kind: "para", text: "Run this:" },
      { kind: "code", lang: "bash", body: "bun inst", closed: false },
    ]);
  });

  it("does not misread prices as inline math", () => {
    const html = renderToStaticMarkup(<Markdown text="It costs $5 and $10 today." />);
    expect(html).toContain("It costs $5 and $10 today.");
    expect(html).not.toContain("katex");
  });

  it("detects a GFM pipe table with a header-separator row", () => {
    const blocks = splitBlocks("| Name | Age |\n| --- | --- |\n| Ann | 30 |\n| Bo | 41 |");
    expect(blocks).toEqual([{
      kind: "table",
      header: ["Name", "Age"],
      rows: [["Ann", "30"], ["Bo", "41"]],
    }]);
  });

  it("keeps escaped pipes and escaped backslashes inside their table cells", () => {
    const blocks = splitBlocks("| Name | Status |\n| --- | --- |\n| Ship \\| it | Done |\n| path\\\\ | a\\\\\\|b |");
    expect(blocks).toEqual([{
      kind: "table",
      header: ["Name", "Status"],
      rows: [["Ship | it", "Done"], ["path\\", "a\\|b"]],
    }]);
  });

  it("does not treat pipe-containing lines as a table without a header-separator row", () => {
    const blocks = splitBlocks("a | b\nc | d");
    expect(blocks.every(block => block.kind !== "table")).toBe(true);
  });

  it("still treats a lone dash line as a rule, not a table separator", () => {
    expect(splitBlocks("---")).toEqual([{ kind: "rule" }]);
  });
});

describe("DiagramBlock rendering", () => {
  it("renders a valid diagram spec as a labeled, captioned SVG", () => {
    const spec = JSON.stringify({
      nodes: [
        { id: "a", row: 0, col: 0, label: "start" },
        { id: "b", row: 1, col: 0, emphasis: "active", marker: "tip" },
      ],
      edges: [{ from: "a", to: "b", emphasis: "active" }],
      caption: "A grows into B.",
      ariaLabel: "Diagram: A grows into B.",
    });
    const html = renderToStaticMarkup(<Markdown text={"```diagram\n" + spec + "\n```"} />);
    expect(html).toContain('role="img"');
    expect(html).toContain("Diagram: A grows into B.");
    expect(html).toContain("A grows into B.");
    expect(html).toContain("start");
  });

  it("falls back to a labeled code block when the diagram JSON is malformed", () => {
    const html = renderToStaticMarkup(<Markdown text={"```diagram\nnot json\n```"} />);
    expect(html).toContain("Could not render this diagram");
    expect(html).toContain("code-block");
  });

  it("falls back to source when an edge references a node id that doesn't exist", () => {
    const spec = JSON.stringify({
      nodes: [{ id: "a", row: 0, col: 0 }],
      edges: [{ from: "a", to: "ghost" }],
      caption: "c",
      ariaLabel: "a",
    });
    const html = renderToStaticMarkup(<Markdown text={"```diagram\n" + spec + "\n```"} />);
    expect(html).toContain("Could not render this diagram");
  });

  it("offers a fullscreen affordance beside copy, without dropping either", () => {
    const spec = JSON.stringify({
      nodes: [{ id: "a", row: 0, col: 0, label: "start" }],
      edges: [],
      caption: "c",
      ariaLabel: "a",
    });
    const html = renderToStaticMarkup(<Markdown text={"```diagram\n" + spec + "\n```"} />);
    expect(html).toContain("rich-block-actions");
    expect(html).toContain('aria-label="Fullscreen"');
    expect(html).toContain('aria-label="Copy"');
  });

  it("does not offer fullscreen for a diagram that failed to parse", () => {
    const html = renderToStaticMarkup(<Markdown text={"```diagram\nnot json\n```"} />);
    expect(html).not.toContain('aria-label="Fullscreen"');
  });

});

describe("Mermaid rendering", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    drawnDiagrams.clear();
    mermaidMock.parse.mockResolvedValue(true);
    mermaidMock.render.mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.classList.remove("dark");
  });

  it("renders a Mermaid fence as SVG and copies its source", async () => {
    const code = "graph TD; A-->B;";
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    await act(async () => { root.render(<Markdown text={`\`\`\`mermaid\n${code}\n\`\`\``} />); });
    expect(mermaidMock.parse).toHaveBeenCalledWith(code);
    expect(mermaidMock.render).toHaveBeenCalledWith(expect.stringMatching(/^bridge-mermaid-/), code);
    expect(container.querySelector('[data-testid="mermaid-svg"]')).toBeTruthy();
    expect(container.querySelector(".code-block")).toBeNull();
    expect(mermaidMock.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: "strict" }));
    await act(async () => { (container.querySelector(".rich-block-copy") as HTMLButtonElement).click(); await Promise.resolve(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(code);
  });

  it("shows source when Mermaid rejects invalid syntax", async () => {
    mermaidMock.parse.mockRejectedValueOnce(new Error("bad syntax"));
    await act(async () => { root.render(<Markdown text={"```mermaid\ninvalid\n```"} />); });
    expect(container.textContent).toContain("Could not render this Mermaid diagram");
    expect(container.querySelector(".code-block")?.textContent).toContain("invalid");
  });

  it("opens the same rendered diagram fullscreen and closes again", async () => {
    await act(async () => { root.render(<Markdown text={"```mermaid\ngraph TD; A-->B;\n```"} />); });
    const open = container.querySelector('[aria-label="Fullscreen"]') as HTMLButtonElement;
    expect(open).toBeTruthy();
    await act(async () => { open.click(); });
    // A wide flowchart is exactly the case the overlay exists for: labels that
    // fit a chat column are unreadable, and the window is the only way out.
    const overlay = document.body.querySelector('[role="dialog"][aria-label="mermaid fullscreen"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.querySelector('[data-testid="mermaid-svg"]')).toBeTruthy();
    await act(async () => { (overlay.querySelector('[aria-label="Exit fullscreen"]') as HTMLButtonElement).click(); });
    expect(document.body.querySelector('[aria-label="mermaid fullscreen"]')).toBeNull();
  });

  it("keeps a wide diagram readable at the minimum scale instead of shrinking it to dust", async () => {
    mermaidMock.parse.mockResolvedValue(true);
    // A flowchart that is three docks wide.
    mermaidMock.render.mockResolvedValue({ svg: '<svg data-testid="mermaid-svg" viewBox="0 0 1200 600"></svg>' });
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 440 });
    try {
      await act(async () => { root.render(<Markdown text={"```mermaid\nflowchart LR; A-->B;\n```"} />); });
      // Two settles: the svg renders in an effect, the measurement follows.
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const clamped = container.querySelector("[data-mermaid-clamped]");
      expect(clamped).toBeTruthy();
      // 1200 * 0.75 = 900: three quarters of the natural size, not 36%.
      const inner = clamped!.firstElementChild as HTMLElement;
      expect(inner.style.width).toBe("900px");
      expect(container.textContent).toContain("Scroll horizontally or expand");
    } finally {
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    }
  });

  it("renders a fitting diagram centered without the clamp", async () => {
    mermaidMock.parse.mockResolvedValue(true);
    mermaidMock.render.mockResolvedValue({ svg: '<svg data-testid="mermaid-svg" viewBox="0 0 400 200"></svg>' });
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 440 });
    try {
      await act(async () => { root.render(<Markdown text={"```mermaid\nflowchart TD; A-->B;\n```"} />); });
      expect(container.querySelector("[data-mermaid-clamped]")).toBeNull();
      expect(container.querySelector('[aria-label="Mermaid diagram"]')).toBeTruthy();
    } finally {
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    }
  });

  it("comes back drawn, with no placeholder and no second drawing", async () => {
    const chart = <Markdown text={"```mermaid\ngraph TD; Back-->Again;\n```"} />;
    await act(async () => { root.render(chart); });
    await act(async () => { root.render(null); });
    let firstFrame: string | undefined;
    await act(async () => {
      flushSync(() => root.render(chart));
      firstFrame = container.innerHTML;
    });
    expect(firstFrame).toContain("mermaid-svg");
    expect(container.querySelector('[data-testid="mermaid-svg"]')).toBeTruthy();
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
  });

  describe("remembering a diagram", () => {
    const page = document.documentElement;
    const chart = <Markdown text={"```mermaid\ngraph TD; Kept-->Colors;\n```"} />;
    const code = "graph TD; Kept-->Colors;";
    afterEach(() => { for (const name of ["still", "unnamed", "palette"]) delete page.dataset[name]; });

    it("keeps one drawn right after a theme switch, under the new theme", async () => {
      page.dataset.palette = "dusk";
      page.dataset.still = "";
      await act(async () => { root.render(chart); });
      expect(drawnDiagrams.get(code, currentAppearance())).toContain("mermaid-svg");
    });

    it("does not keep one drawn while a color is dragged, also when the drag ends first", async () => {
      page.dataset.palette = "dusk";
      page.dataset.unnamed = "";
      let drawn: (result: { svg: string }) => void = () => undefined;
      mermaidMock.render.mockReturnValueOnce(new Promise(resolve => { drawn = resolve; }));
      await act(async () => { root.render(chart); });
      expect(mermaidMock.render).toHaveBeenCalledTimes(1);
      delete page.dataset.unnamed;
      await act(async () => { drawn({ svg: "<svg></svg>" }); });
      expect(drawnDiagrams.size).toBe(0);
    });

    it("does not keep one whose colors changed while it was drawn", async () => {
      page.dataset.palette = "dusk";
      let drawn: (result: { svg: string }) => void = () => undefined;
      mermaidMock.render.mockReturnValueOnce(new Promise(resolve => { drawn = resolve; }));
      await act(async () => { root.render(chart); });
      await act(async () => { page.dataset.palette = "ocean"; });
      await act(async () => { drawn({ svg: "<svg></svg>" }); });
      expect(drawnDiagrams.get(code, "light  dusk")).toBeUndefined();
      await vi.waitFor(() => expect(drawnDiagrams.get(code, currentAppearance())).toContain("mermaid-svg"));
    });
  });

  it("re-renders when the active theme changes", async () => {
    await act(async () => { root.render(<Markdown text={"```mermaid\ngraph TD; A-->B;\n```"} />); });
    document.documentElement.classList.add("dark");
    await act(async () => { await Promise.resolve(); });
    expect(mermaidMock.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "dark" }));
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);
  });
});

describe("GFM table rendering", () => {
  it("renders a pipe table as a real <table> with <thead>/<tbody>, not a paragraph of pipes", () => {
    const html = renderToStaticMarkup(<Markdown text={"| Name | Age |\n| --- | --- |\n| Ann | 30 |"} />);
    expect(html).toContain("<table");
    expect(html).toContain("<thead");
    expect(html).toContain("<tbody");
    expect(html).toMatch(/<th[^>]*>.*Name.*<\/th>/);
    expect(html).toMatch(/<td[^>]*>.*Ann.*<\/td>/);
    expect(html).not.toMatch(/<p>[^<]*\|/);
  });

  it("gives a table its own sideways scroll, so a wide one never widens the chat", () => {
    const html = renderToStaticMarkup(<Markdown text={"| Name | Age |\n| --- | --- |\n| Ann | 30 |"} />);
    expect(html).toMatch(/<div class="md-table"><table>/);
    const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
    expect(css).toMatch(/\n\.md-table \{[^}]*overflow-x: auto;/);
    expect(css).toMatch(/\n\.md \{[^}]*overflow-wrap: anywhere;/);
    // A column that may break anywhere shrinks to one character.
    expect(css).toMatch(/\n\.md :is\(table, svg\) \{ overflow-wrap: normal; \}/);
  });

  it("renders escaped pipes in generated database tables without shifting columns", () => {
    const html = renderToStaticMarkup(<Markdown text={"| Name | Status |\n| --- | --- |\n| Ship \\| it | Done |"} />);
    const cells = [...html.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(match => match[1]);
    expect(cells).toEqual(["Ship | it", "Done"]);
  });

  it("renders task items as read-only checkboxes without the brackets", () => {
    const html = renderToStaticMarkup(<Markdown text={"- [x] Publish from Bridge\n- [ ] Read it in a browser\n- [link] stays text"} />);
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="true" aria-readonly="true"[^>]*aria-label="Done"/);
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="false" aria-readonly="true"[^>]*aria-label="Not done"/);
    expect(html).not.toContain("[x]");
    expect(html).not.toContain("[ ]");
    expect(html).toContain("Read it in a browser");
    expect(html).toContain("[link] stays text");
  });

  it("renders ~~text~~ as <del> strikethrough inline", () => {
    const html = renderToStaticMarkup(<Markdown text="this is ~~wrong~~ but this is right" />);
    expect(html).toMatch(/<del>.*wrong.*<\/del>/);
  });
});

// Math renders through KaTeX loaded on first use; synchronous renders below
// need it loaded up front.
beforeAll(() => loadMath());

describe("math loading", () => {
  it("keeps KaTeX out of the module graph until math is shown", async () => {
    vi.resetModules();
    const fresh = await import("./Markdown");
    expect(fresh.renderMathToHtml("x^2", false), "nothing renders before the renderer loads").toBeNull();
    await fresh.loadMath();
    expect(fresh.renderMathToHtml("x^2", false)).toContain("katex");
  });

  it("holds math's place with a skeleton, not its source, until KaTeX loads", async () => {
    vi.resetModules();
    const fresh = await import("./Markdown");
    // No effects run in a static render, so KaTeX is still unloaded here.
    const inline = renderToStaticMarkup(<fresh.Markdown text={"Growth is $r = p \\cdot q$ a quarter."} />);
    expect(inline).toContain("data-math-pending");
    expect(inline).toMatch(/<span class="sr-only">r = p \\cdot q<\/span>/);
    expect(inline).not.toContain("<code>");
    const block = renderToStaticMarkup(<fresh.Markdown text={"$$\\int_0^1 x\\,dx$$"} />);
    expect(block).toContain('aria-label="Rendering math"');
    expect(block).toContain('aria-busy="true"');
    expect(block).not.toContain("<pre");
    expect(block).not.toContain("\\int_0^1");
  });
});

describe("renderMathToHtml fallback", () => {
  it("renders valid LaTeX to KaTeX html", () => {
    const html = renderMathToHtml("x^2 + y^2", true);
    expect(html).not.toBeNull();
    expect(html).toContain("katex");
  });

  it("returns null on invalid LaTeX so callers can fall back to raw text", () => {
    expect(renderMathToHtml("\\frac{1}{", false)).toBeNull();
  });
});

describe("HtmlBlock sandbox isolation", () => {
  it("renders untrusted html inside a fully sandboxed iframe", () => {
    const html = renderToStaticMarkup(<Markdown text={"```html\n<h1>Report</h1>\n```"} />);
    expect(html).toContain('sandbox=""');
    // The empty sandbox must never be widened; scripts and same-origin stay off.
    expect(html).not.toContain("allow-scripts");
    expect(html).not.toContain("allow-same-origin");
  });

  it("gives up a sensible default framing and a fullscreen toggle instead of the tiny min-h-30", () => {
    const html = renderToStaticMarkup(<Markdown text={"```html\n<h1>Report</h1>\n```"} />);
    expect(html).not.toContain("min-h-30");
    expect(html).toContain("html-block");
    expect(html).toContain('aria-label="Fullscreen"');
  });
});

describe("copy affordances (interactive)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  it("CodeBlock's copy button still copies the raw code", async () => {
    await act(async () => { root.render(<Markdown text={"```ts\nconst x = 1;\n```"} />); });
    const button = container.querySelector(".code-block-copy") as HTMLButtonElement;
    expect(button).toBeTruthy();
    await act(async () => { button.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("const x = 1;");
    expect(button.textContent).toContain("Copied");
  });

  it("MathBlock's copy button copies the raw LaTeX source", async () => {
    await act(async () => { root.render(<Markdown text={"$$x^2$$"} />); });
    const button = container.querySelector(".rich-block-copy") as HTMLButtonElement;
    expect(button).toBeTruthy();
    await act(async () => { button.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("x^2");
    expect(button.textContent).toContain("Copied");
  });

  it("DiagramBlock's copy button copies the raw JSON source", async () => {
    const spec = JSON.stringify({
      nodes: [{ id: "a", row: 0, col: 0 }],
      edges: [],
      caption: "c",
      ariaLabel: "a",
    });
    await act(async () => { root.render(<Markdown text={`\`\`\`diagram\n${spec}\n\`\`\``} />); });
    const button = container.querySelector(".rich-block-copy") as HTMLButtonElement;
    expect(button).toBeTruthy();
    await act(async () => { button.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(spec);
    expect(button.textContent).toContain("Copied");
  });

  it("DiagramBlock opens fullscreen from the toolbar and zooms without clipping", async () => {
    const spec = JSON.stringify({
      nodes: [
        { id: "a", row: 0, col: 0, label: "start" },
        { id: "b", row: 1, col: 0 },
      ],
      edges: [{ from: "a", to: "b" }],
      caption: "A leads to B.",
      ariaLabel: "Diagram: A leads to B.",
    });
    await act(async () => { root.render(<Markdown text={`\`\`\`diagram\n${spec}\n\`\`\``} />); });
    const open = container.querySelector('[aria-label="Fullscreen"]') as HTMLButtonElement;
    expect(open).toBeTruthy();

    await act(async () => { open.click(); });
    const overlay = document.body.querySelector('[role="dialog"][aria-label="diagram fullscreen"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(container.contains(overlay)).toBe(false);
    // The figure and its caption come along; the overlay is a wider look at
    // the same drawing, not a different rendering.
    expect(overlay.querySelector("svg")).toBeTruthy();
    expect(overlay.textContent).toContain("A leads to B.");

    await act(async () => { (overlay.querySelector('[aria-label="Zoom in"]') as HTMLButtonElement).click(); });
    expect(overlay.textContent).toContain("125%");

    await act(async () => { (overlay.querySelector('[aria-label="Exit fullscreen"]') as HTMLButtonElement).click(); });
    expect(document.body.querySelector('[aria-label="diagram fullscreen"]')).toBeNull();
    expect(container.querySelector('[aria-label="Fullscreen"]')).toBeTruthy();
  });

  it("HtmlBlock's fullscreen toggle opens and closes an overlay without weakening the sandbox", async () => {
    await act(async () => { root.render(<Markdown text={"```html\n<h1>hi</h1>\n```"} />); });
    const open = container.querySelector('[aria-label="Fullscreen"]') as HTMLButtonElement;
    expect(open).toBeTruthy();

    await act(async () => { open.click(); });
    // The overlay is portalled to document.body so no transformed ancestor can
    // become its `position: fixed` containing block and clip it to the bubble.
    // It therefore lives outside the message container, not inside it.
    expect(container.querySelector('[aria-label="Exit fullscreen"]')).toBeNull();
    const overlay = document.body.querySelector('[role="dialog"][aria-label="HTML preview"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(container.contains(overlay)).toBe(false);
    const iframe = overlay.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(iframe.getAttribute("allow")).toBeNull();

    const close = document.body.querySelector('[aria-label="Exit fullscreen"]') as HTMLButtonElement;
    expect(close).toBeTruthy();
    await act(async () => { close.click(); });
    expect(document.body.querySelector('[aria-label="Exit fullscreen"]')).toBeNull();
    expect(container.querySelector('[aria-label="Fullscreen"]')).toBeTruthy();
  });
});

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly callback: IntersectionObserverCallback;
  readonly observed: Element[] = [];
  disconnected = false;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }
  observe(element: Element) { this.observed.push(element); }
  unobserve() { /* one-shot hook never unobserves */ }
  disconnect() { this.disconnected = true; }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  trigger(isIntersecting: boolean) {
    this.callback([{ isIntersecting, target: this.observed[0] } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

describe("CodeBlock async colorization", () => {
  let container: HTMLDivElement;
  let root: Root;
  let pending: Array<(html: string) => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    pending = [];
    MockIntersectionObserver.instances = [];
    vi.spyOn(highlight, "colorizeCode").mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const startColorization = () => act(() => { vi.advanceTimersByTime(highlight.COLORIZE_DEBOUNCE_MS); });
  const colored = (name: string) => `<span class="stx-keyword">const</span> ${name} = 1;`;

  it("renders plain escaped text immediately, then upgrades to .stx-* spans", async () => {
    const body = 'const x = "<script>&";';
    act(() => { root.render(<Markdown text={`\`\`\`ts\n${body}\n\`\`\``} />); });
    const code = container.querySelector("code.stx") as HTMLElement;
    expect(code).toBeTruthy();
    expect(code.innerHTML).toBe('const x = "&lt;script&gt;&amp;";');
    expect(code.textContent).toBe(body);
    expect(code.querySelector("script")).toBeNull();
    expect(highlight.colorizeCode).not.toHaveBeenCalled();

    startColorization();
    expect(highlight.colorizeCode).toHaveBeenCalledTimes(1);
    expect(highlight.colorizeCode).toHaveBeenCalledWith(body, "ts");
    expect(code.querySelector(".stx-keyword")).toBeNull();
    await act(async () => { pending[0]('<span class="stx-keyword">const</span> x = "&lt;script&gt;&amp;";'); });
    expect(code.querySelector(".stx-keyword")?.textContent).toBe("const");
    expect(code.textContent).toBe(body);
  });

  it("resets to plain text immediately when the code changes, instead of keeping stale colour", async () => {
    act(() => { root.render(<Markdown text={"```ts\nconst x = 1;\n```"} />); });
    const code = container.querySelector("code.stx") as HTMLElement;
    startColorization();
    await act(async () => { pending[0](colored("x")); });
    expect(code.innerHTML).toContain("stx-keyword");

    act(() => { root.render(<Markdown text={"```ts\nconst y = 2;\n```"} />); });
    expect(code.innerHTML).toBe("const y = 2;");
  });

  it("ignores an old completion after the replacement code has been coloured", async () => {
    act(() => { root.render(<Markdown text={"```ts\nconst x = 1;\n```"} />); });
    startColorization();
    act(() => { root.render(<Markdown text={"```ts\nconst y = 1;\n```"} />); });
    startColorization();
    await act(async () => { pending[1](colored("y")); });
    const code = container.querySelector("code.stx") as HTMLElement;
    expect(code.innerHTML).toBe(colored("y"));

    await act(async () => { pending[0](colored("x")); });
    expect(code.innerHTML).toBe(colored("y"));
  });

  it("keeps escaped text when colorization settles with a plain fallback", async () => {
    const body = "<script>&</script>";
    act(() => { root.render(<Markdown text={`\`\`\`ts\n${body}\n\`\`\``} />); });
    startColorization();
    await act(async () => { pending[0](highlight.escapeHtml(body)); });
    const code = container.querySelector("code.stx") as HTMLElement;
    expect(code.innerHTML).toBe("&lt;script&gt;&amp;&lt;/script&gt;");
    expect(code.textContent).toBe(body);
    expect(code.querySelector("script, .stx-keyword")).toBeNull();
  });

  it("does not colorize a block that has never been in the viewport", () => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    act(() => { root.render(<Markdown text={"```ts\nconst x = 1;\n```"} />); });
    startColorization();
    expect(highlight.colorizeCode).not.toHaveBeenCalled();
    expect((container.querySelector("code.stx") as HTMLElement).innerHTML).toBe("const x = 1;");
  });

  it("colorizes once the block reaches the viewport and keeps it after it leaves", async () => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    act(() => { root.render(<Markdown text={"```ts\nconst x = 1;\n```"} />); });
    const observer = MockIntersectionObserver.instances[0];
    startColorization();
    expect(highlight.colorizeCode).not.toHaveBeenCalled();

    act(() => observer.trigger(true));
    startColorization();
    expect(highlight.colorizeCode).toHaveBeenCalledTimes(1);
    expect(highlight.colorizeCode).toHaveBeenCalledWith("const x = 1;", "ts");
    await act(async () => { pending[0](colored("x")); });
    const code = container.querySelector("code.stx") as HTMLElement;
    expect(code.innerHTML).toBe(colored("x"));

    act(() => observer.trigger(false));
    startColorization();
    expect(highlight.colorizeCode).toHaveBeenCalledTimes(1);
    expect(code.innerHTML).toBe(colored("x"));
  });
});

describe("link scheme allowlist", () => {
  it("only anchors schemes the shell will open, and keeps the rest as text", () => {
    // The Tauri webview sets no CSP and the click interceptor in
    // `externalLinks` only claims http(s)/mailto, so any other scheme would
    // keep the webview's default action — in-app execution for `javascript:`.
    for (const hostile of ["javascript:void%200", "data:text/html,<script>x</script>", "file:///etc/passwd"]) {
      const html = renderToStaticMarkup(<Markdown text={`a [click me](${hostile}) b`} />);
      expect(html).not.toContain("<a ");
      expect(html).not.toContain(hostile.split(":")[0] + ":");
      // The label survives, so the reader still sees what was written.
      expect(html).toContain("click me");
    }
    const safe = renderToStaticMarkup(<Markdown text={"[docs](https://example.test/x) and [mail](mailto:me@example.test)"} />);
    expect(safe).toContain('href="https://example.test/x"');
    expect(safe).toContain('href="mailto:me@example.test"');
  });

  it("renders a note link as an anchor", () => {
    const html = renderToStaticMarkup(<Markdown text={"Saved as [Reading list](bridge://p/01a1bc34-8f0f-7013-a72c-51e46d404d3c)."} />);
    expect(html).toContain('<a href="bridge://p/01a1bc34-8f0f-7013-a72c-51e46d404d3c" data-note-link="">Reading list</a>');
    expect(html).not.toContain("target=");
  });

  it("renders a shared page's app link as an in-app link and keeps web links external", () => {
    const art = "art_0123456789abcdefABCDEFgh";
    const html = renderToStaticMarkup(<Markdown text={`Read [the plan](bridge://a/${art}) or [on the web](https://pages.example/a/${art}).`} />);
    expect(html).toContain(`<a href="bridge://a/${art}" data-note-link="">the plan</a>`);
    expect(html).toContain(`<a href="https://pages.example/a/${art}" target="_blank" rel="noreferrer">on the web</a>`);
    expect(renderToStaticMarkup(<Markdown text={`[short](bridge://a/art_short)`} />)).not.toContain("<a ");
  });

  it("keeps a bridge link that is not a page as text", () => {
    for (const url of ["bridge://p/a.b", "bridge://x/01a1bc34-8f0f-7013-a72c-51e46d404d3c", "bridge://p/01a1bc34-8f0f-7013-a72c-51e46d404d3c/x"]) {
      const html = renderToStaticMarkup(<Markdown text={`[page](${url})`} />);
      expect(html, url).not.toContain("<a ");
      expect(html).toContain("page");
    }
  });
});

describe("existing markdown behavior is preserved", () => {
  it("still renders headings, lists, and inline styles", () => {
    const html = renderToStaticMarkup(<Markdown text={"# Title\n\n- one\n- two\n\n**bold** and `code`"} />);
    expect(html).toContain("<h1>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<strong>");
    expect(html).toContain("<code>code</code>");
  });
});

describe("lists and quotes as GitHub draws them", () => {
  it("nests an indented list under its item and keeps the outer numbering", () => {
    const html = renderToStaticMarkup(<Markdown text={"1. Open the picker\n   - pick Claude\n   - set Thinking\n2. Shrink the window\n3. Check\n   1. four rows\n   2. it scrolls"} />);
    expect(html).toBe('<div class="md select-text chat-markdown"><ol><li>Open the picker<ul><li>pick Claude</li><li>set Thinking</li></ul></li><li>Shrink the window</li><li>Check<ol><li>four rows</li><li>it scrolls</li></ol></li></ol></div>');
  });

  it("keeps counting across blank lines and from the number the list starts at", () => {
    expect(renderToStaticMarkup(<Markdown text={"1. one\n\n2. two\n\n3. three"} />)).toBe('<div class="md select-text chat-markdown"><ol><li>one</li><li>two</li><li>three</li></ol></div>');
    expect(renderToStaticMarkup(<Markdown text={"Then:\n\n4. four\n5. five"} />)).toContain('<ol start="4"><li>four</li><li>five</li></ol>');
  });

  it("does not swallow a fence that follows a list item", () => {
    const blocks = splitBlocks("1. Run it\n\n   ```sh\n   bun test\n   ```\n2. Next");
    expect(blocks.map(block => block.kind)).toEqual(["list", "code", "list"]);
    expect(blocks[2]).toMatchObject({ kind: "list", ordered: true, start: 2 });
  });

  it("renders the blocks inside a quote", () => {
    const html = renderToStaticMarkup(<Markdown text={"> ## v1.2\n>\n> - fixed a crash\n> - faster"} />);
    expect(html).toBe('<div class="md select-text chat-markdown"><blockquote><h2>v1.2</h2><ul><li>fixed a crash</li><li>faster</li></ul></blockquote></div>');
  });

  it("draws a GitHub alert as a labelled note instead of printing [!WARNING]", () => {
    const html = renderToStaticMarkup(<Markdown text={"> [!WARNING]\n> Back up first."} />);
    expect(html).not.toContain("[!WARNING]");
    expect(html).toContain('role="note" aria-label="Warning" data-alert="warning"');
    expect(html).toContain("<p>Back up first.</p>");
    // Only the five GitHub kinds are alerts; anything else is a quote.
    expect(renderToStaticMarkup(<Markdown text={"> [!SHOUT]\n> hi"} />)).toContain("<blockquote>");
  });
});

describe("file links out of prose", () => {
  let container: HTMLDivElement;
  let root: Root;
  const open = vi.fn();
  const links: FileLinks = { has: path => ["src/App.tsx", "src/api.ts"].includes(path), open };

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    open.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const mount = (text: string, value: FileLinks | null = links) => {
    act(() => {
      root.render(<FileLinkContext.Provider value={value}><Markdown text={text} /></FileLinkContext.Provider>);
    });
  };
  const click = (element: Element) => {
    act(() => {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  };

  it("opens a workspace file named in inline code, at its line", () => {
    mount("The guard moved in `src/App.tsx:42` yesterday.");
    const button = container.querySelector('button[aria-label="Open src/App.tsx in Files"]')!;
    expect(button.textContent).toBe("src/App.tsx:42");
    click(button);
    expect(open).toHaveBeenCalledWith("src/App.tsx", 42);
  });

  it("lets a long path wrap inside its column, in a reply and in the person's own message", () => {
    mount("See `src/api.ts` for the boundary.");
    const wraps = () => {
      const button = container.querySelector('button[aria-label="Open src/api.ts in Files"]')!;
      expect(button.classList.contains("max-w-full")).toBe(true);
      expect(button.firstElementChild!.classList.contains("whitespace-normal")).toBe(true);
      expect(button.firstElementChild!.classList.contains("min-w-0")).toBe(true);
    };
    wraps();
    act(() => { root.render(<FileLinkContext.Provider value={links}><MentionText text="see @src/api.ts" /></FileLinkContext.Provider>); });
    wraps();
  });

  it("opens without a line when the code span has no suffix", () => {
    mount("See `src/api.ts` for the boundary.");
    click(container.querySelector('button[aria-label="Open src/api.ts in Files"]')!);
    expect(open).toHaveBeenCalledWith("src/api.ts", undefined);
  });

  it("leaves an unresolvable path as plain code", () => {
    mount("See `src/nope.ts` for nothing.");
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("code")!.textContent).toBe("src/nope.ts");
  });

  it("opens a mention in plain message text", () => {
    mount("please fix @src/App.tsx first");
    const button = container.querySelector('button[aria-label="Open src/App.tsx in Files"]')!;
    expect(button.textContent).toBe("@src/App.tsx");
    click(button);
    expect(open).toHaveBeenCalledWith("src/App.tsx");
  });

  it("renders everything inert without a provider", () => {
    mount("see `src/App.tsx:42` and @src/App.tsx", null);
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("src/App.tsx:42");
    expect(container.textContent).toContain("@src/App.tsx");
  });
});

describe("bare URLs in prose", () => {
  const render = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

  it("links a URL an agent typed as prose", () => {
    const html = render("take a look at https://github.com/o/r/pull/341 when you can");
    expect(html).toContain('href="https://github.com/o/r/pull/341"');
    expect(html).toMatch(/<a [^>]*>https:\/\/github\.com\/o\/r\/pull\/341<\/a>/);
  });

  it("links http as well as https", () => {
    expect(render("see http://example.test/x")).toContain('href="http://example.test/x"');
  });

  it("leaves sentence punctuation outside the link", () => {
    const html = render("shipped in https://example.test/a, then https://example.test/b.");
    expect(html).toContain('href="https://example.test/a"');
    expect(html).toContain('href="https://example.test/b"');
    expect(html).not.toContain('href="https://example.test/a,"');
    expect(html).not.toContain('href="https://example.test/b."');
  });

  it("does not touch a URL inside a code span", () => {
    const html = render("run `curl https://example.test/x` first");
    expect(html).toContain("<code>");
    expect(html).not.toContain("<a ");
  });

  it("does not touch a URL inside a fenced code block", () => {
    const html = render("```\ncurl https://example.test/x\n```");
    expect(html).not.toContain("<a ");
  });

  it("leaves a written-out markdown link as the one link", () => {
    const html = render("see [the PR](https://github.com/o/r/pull/341) please");
    expect(html).toMatch(/<a [^>]*href="https:\/\/github\.com\/o\/r\/pull\/341"[^>]*>the PR<\/a>/);
    // The address must not also appear as its own second anchor.
    expect(html.match(/<a /g)?.length).toBe(1);
  });

  it("does not nest an autolink inside a markdown link whose label is the URL", () => {
    const html = render("[https://example.test/x](https://example.test/x)");
    expect(html.match(/<a /g)?.length).toBe(1);
  });

  it("does not link a scheme it would never open", () => {
    expect(render("javascript:alert(1) and file:///etc/passwd")).not.toContain("<a ");
  });
});

describe("storage agent blocks", () => {
  it("draws a storage-plan fence as a read-only plan outside the Storage page", () => {
    const plan = JSON.stringify({ title: "Caches", items: [{ path: "/Users/demo/.npm", sizeBytes: 2_000_000_000, why: "npm cache", safety: "safe" }] });
    const html = renderToStaticMarkup(<Markdown text={"```storage-plan\n" + plan + "\n```"} />);
    expect(html).toContain("Plan: Caches");
    expect(html).toContain("2.0 GB");
    expect(html).toContain("to act on this plan");
    expect(html).not.toContain("Move 1 to Trash");
  });

  it("shows a plan that is still streaming in as a draft, not raw JSON", () => {
    const html = renderToStaticMarkup(<Markdown text={"```storage-plan\n{\"title\": \"Cach"} />);
    expect(html).toContain("Drafting a cleanup plan");
    expect(html).not.toContain("title");
  });

  it("folds a message's storage snapshot into a chip", () => {
    const html = renderToStaticMarkup(<MentionText text={"hi\n\n```storage-snapshot\nDisk: 1 GB free\n```"} />);
    expect(html.startsWith("hi")).toBe(true);
    expect(html).toContain("Storage page snapshot");
    expect(html).toContain("<details");
    expect(html).not.toContain("```");
  });

  it("shows a key Bridge kept out of the chat as a chip, not a raw placeholder", () => {
    const html = renderToStaticMarkup(<MentionText text={"list my repos with [secret:sec_3f9c2a71d4b84e0f] and [secret:OPENAI_API_KEY] please"} />);
    expect(html.startsWith("list my repos with ")).toBe(true);
    expect(html).toContain('aria-label="API key, kept by Bridge"');
    expect(html).toContain('aria-label="OPENAI_API_KEY, kept by Bridge"');
    expect(html).toContain(" please");
    expect(html.replace(/data-tip="[^"]*"/g, "")).not.toContain("[secret:");
  });

  it("leaves bracketed text that is not a placeholder alone", () => {
    const html = renderToStaticMarkup(<MentionText text={"see [secret: notes] and [secret:a b]"} />);
    expect(html).toBe("see [secret: notes] and [secret:a b]");
  });

  it("folds the Notes page a message carries into a chip", () => {
    const html = renderToStaticMarkup(<MentionText text={withNotesContext("tidy this", "Open page: Launch (id n1, seq 3)\n---\n```js\nx\n```")} />);
    expect(html.startsWith("tidy this")).toBe(true);
    expect(html).toContain("Notes page");
    expect(html).toContain('aria-label="notes-context"');
    expect(html).not.toContain("````");
  });
});

describe("Markdown selection", () => {
  it("lets people select rendered text inside a non-selectable shell", () => {
    const host = document.createElement("div");
    host.className = "select-none";
    host.innerHTML = renderToStaticMarkup(<Markdown text={"The **retry** loop races the timer.\n\n- first item\n\n```ts\nconst a = 1;\n```"} />);
    const selectable = (el: Element) => el.closest(".select-none, .select-text")?.classList.contains("select-text") === true;
    const md = host.querySelector(".md");
    expect(md?.classList.contains("select-text")).toBe(true);
    for (const el of host.querySelectorAll(".md p, .md li, .md pre")) expect(selectable(el), el.outerHTML.slice(0, 60)).toBe(true);
    for (const button of host.querySelectorAll(".md button")) expect(selectable(button), button.outerHTML.slice(0, 60)).toBe(false);
  });
});

describe("a growing reply", () => {
  const DOC = [
    "# Title", "", "Intro with `src/a.ts`", "wrapped", "", "- one", "  - nested", "", "- two", "", "1. first", "", "2) second",
    "", "> [!NOTE]", "> quoted", "", "Cells", "| a | b |", "| --- | --- |", "| 1 | 2 |", "", "```ts", "const x = 1;", "", "- not a list", "```",
    "$$", "x^2", "$$", "---", "Last\r", "\r", "- end",
  ].join("\n");

  it("splits every prefix exactly as splitting it whole does", () => {
    for (const richFences of [true, false]) {
      const splitter = createBlockSplitter(richFences);
      for (let length = 0; length <= DOC.length; length += 1) {
        const text = DOC.slice(0, length);
        expect(splitter.split(text), JSON.stringify(text.slice(-20))).toEqual(splitBlocks(text, { richFences }));
      }
    }
  });

  it("keeps finished blocks as they are and starts over when the text is replaced", () => {
    const splitter = createBlockSplitter();
    const before = splitter.split("One\n\nTwo\n\nThree");
    const after = splitter.split("One\n\nTwo\n\nThree grows");
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toEqual({ kind: "para", text: "Three grows" });
    expect(splitter.split("Uno\n\nTwo\n\nThree")).toEqual(splitBlocks("Uno\n\nTwo\n\nThree"));
  });

  it("redraws only the last block", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // Inline code asks the file list for its path each time it is drawn.
    const has = vi.fn((_path: string) => false);
    const links: FileLinks = { has, open: () => {} };
    const drawn = (path: string) => has.mock.calls.filter(call => call[0] === path).length;
    const host = document.createElement("div");
    const root = createRoot(host);
    const draw = (text: string) => act(async () => { root.render(<FileLinkContext.Provider value={links}><Markdown text={text} /></FileLinkContext.Provider>); });
    const head = "See `src/a.ts`.\n\nThen `src/b.ts`.\n\n";
    await draw(`${head}Now \`src/c.ts\``);
    const first = host.querySelector("p");
    has.mockClear();
    await draw(`${head}Now \`src/c.ts\` too`);
    expect([drawn("src/a.ts"), drawn("src/b.ts")]).toEqual([0, 0]);
    expect(drawn("src/c.ts")).toBeGreaterThan(0);
    expect(host.querySelector("p")).toBe(first);
    expect(host.textContent).toBe("See src/a.ts.Then src/b.ts.Now src/c.ts too");
    await act(async () => root.unmount());
  });
});
