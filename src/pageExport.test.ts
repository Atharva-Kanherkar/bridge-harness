// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { bridgeApi } from "./api";
import { ExportTooLarge } from "./artifactExport";
import { exportPage, PRINT_SETTLE_MS, printHtml, saveExportFile } from "./pageExport";

const saved: { name: string; text: string }[] = [];

beforeEach(() => {
  saved.length = 0;
  invoke.mockReset();
  URL.createObjectURL = vi.fn((blob: Blob) => {
    // jsdom's Blob has no text(); its FileReader reads it.
    const reader = new FileReader();
    reader.onload = () => saved.push({ name: "", text: String(reader.result) });
    reader.readAsText(blob);
    return "blob:test";
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, text: "" });
  });
});

afterEach(() => {
  delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe("saveExportFile", () => {
  it("asks the shell to save on the desktop, sending a name without a path or extension", async () => {
    (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    invoke.mockResolvedValue("/Users/me/Desktop/Plan.md");
    await expect(saveExportFile("Plan.md", "md", "# Plan")).resolves.toEqual({ saved: true, path: "/Users/me/Desktop/Plan.md" });
    expect(invoke).toHaveBeenCalledWith("save_export_file", { name: "Plan", extension: "md", contents: "# Plan" });
  });

  it("answers not saved when the save panel is cancelled", async () => {
    (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    invoke.mockResolvedValue(null);
    await expect(saveExportFile("Plan.html", "html", "<p>x</p>")).resolves.toEqual({ saved: false });
  });

  it("downloads in a browser, never calling the shell", async () => {
    await expect(saveExportFile("Plan.md", "md", "# Plan")).resolves.toEqual({ saved: true, path: null });
    expect(invoke).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(saved.map(file => file.text)).toContain("# Plan"));
    expect(saved.map(file => file.name)).toContain("Plan.md");
  });
});

describe("exportPage", () => {
  it("saves Markdown with the title, tables kept and page links as bridge links when no origin is known", async () => {
    vi.spyOn(bridgeApi, "exportNotePage").mockResolvedValue({
      title: "Launch: plan",
      markdown: "Intro.\n\n| Stage |\n| --- |\n| Ship |\n\n<page url=\"bridge://a/art_0123456789abcdefABCDEFgh\">Spec</page>\n",
      images: [],
    });
    await exportPage("page-1", "markdown", async () => "");
    await vi.waitFor(() => expect(saved.some(file => file.text.startsWith("# Launch: plan"))).toBe(true));
    const text = saved.find(file => file.text)!.text;
    expect(text).toContain("| Ship |");
    expect(text).toContain("[Spec](bridge://a/art_0123456789abcdefABCDEFgh)");
    expect(saved.map(file => file.name)).toContain("Launch plan.md");
  });

  it("carries the page's images inside the Markdown file, leaving code and unknown images alone", async () => {
    vi.spyOn(bridgeApi, "exportNotePage").mockResolvedValue({
      title: "Charts",
      markdown: "![chart](assets/0123456789abcdef.png)\n\n```md\n![chart](assets/0123456789abcdef.png)\n```\n\n![lost](assets/fedcba9876543210.png)",
      images: [{ shortHash: "0123456789abcdef", mime: "image/png", data: "iVBORw0KGgo=" }],
    });
    await exportPage("page-1", "markdown", async () => "");
    await vi.waitFor(() => expect(saved.some(file => file.text.startsWith("# Charts"))).toBe(true));
    const lines = saved.find(file => file.text)!.text.split("\n");
    expect(lines).toContain("![chart](data:image/png;base64,iVBORw0KGgo=)");
    expect(lines).toContain("![chart](assets/0123456789abcdef.png)");
    expect(lines).toContain("![lost](assets/fedcba9876543210.png)");
  });

  it("refuses a Markdown file past the cap before saving anything", async () => {
    vi.spyOn(bridgeApi, "exportNotePage").mockResolvedValue({
      title: "Huge",
      markdown: Array.from({ length: 40 }, () => "![x](assets/0123456789abcdef.png)").join("\n\n"),
      images: [{ shortHash: "0123456789abcdef", mime: "image/png", data: "A".repeat(2 * 1024 * 1024) }],
    });
    await expect(exportPage("page-1", "markdown", async () => "")).rejects.toBeInstanceOf(ExportTooLarge);
    expect(saved).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("saves nothing when building the page fails", async () => {
    vi.spyOn(bridgeApi, "exportNotePage").mockRejectedValue(new Error("This page is too large to export (11 MB; the limit is 10 MB)."));
    await expect(exportPage("page-1", "html", async () => "")).rejects.toThrow("too large to export");
    expect(saved).toEqual([]);
  });
});

describe("printHtml", () => {
  /** A frame whose document has `inside`, loaded. */
  const print = (inside: string) => {
    void printHtml("<p>page</p>");
    const frame = document.body.querySelector("iframe")!;
    const view = { document: new DOMParser().parseFromString(inside, "text/html"), focus: vi.fn(), print: vi.fn(), addEventListener: vi.fn() };
    Object.defineProperty(frame, "contentWindow", { value: view });
    frame.onload!(new Event("load"));
    return { frame, view };
  };
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("prints a page of words at once, from a frame as wide as a page", () => {
    const { frame, view } = print("<p>words</p>");
    expect(view.print).toHaveBeenCalledTimes(1);
    expect(frame.className).toContain("w-[760px]");
  });

  it("lets a page's blocks finish drawing before it prints (A15)", () => {
    const { view } = print("<iframe></iframe>");
    vi.advanceTimersByTime(PRINT_SETTLE_MS - 1);
    expect(view.print).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(view.print).toHaveBeenCalledTimes(1);
  });
});
